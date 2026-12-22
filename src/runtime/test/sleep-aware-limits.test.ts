import { ChildProcess } from "node:child_process";
import type { TestContext } from "node:test";
import { existsSync } from "node:fs";
import { writeHoldSidecar } from "../../session/hold-sidecar.ts";
import { watchBackgroundSubagentWithRuntime } from "../background-watch.ts";
import { createInteractiveDeadlineClock } from "../interactive-deadline-clock.ts";
import { startTimeoutWrapUpWithinDeadline } from "../timeout-restart.ts";
import type { RunningSubagent } from "../../types.ts";
import { assert, createSessionFile, createTestDir, describe, it } from "../../../test/support/index.ts";
import { sleepingMachine } from "../../../test/support/sleeping-machine.ts";

const MINUTE = 60_000;

const LID_CLOSED = 90 * MINUTE;

function watchedRun(t: TestContext, overrides: Partial<RunningSubagent> = {}) {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_800_000_000_000 });
	const machine = sleepingMachine(t.mock.timers);
	const child = new ChildProcess();
	const restarts: number[] = [];
	const startTime = Date.now();

	const running: RunningSubagent = {
		id: "c",
		name: "c",
		task: "Work through a closed lid",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime,
		sessionFile: createSessionFile(createTestDir(), [{ type: "session", id: "sess", version: 3 }]),
		timeoutBudget: { timeoutSeconds: 600 },
		timeoutWarnThreshold: 80,
		childProcess: child,
		sleepRecord: machine.sleepRecord,
		...overrides,
	};

	const signals: NodeJS.Signals[] = [];

	const watch = () =>
		watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(current, signal) {
					signals.push(signal);
					current.childProcess?.emit("exit", 1);
				},
				async restartForTimeoutWrapUp(current) {
					restarts.push(Date.now());
					current.childProcess = new ChildProcess();
				},
			},
			new AbortController().signal,
		);

	return { machine, running, signals, restarts, watch };
}

function settleRestart() {
	return new Promise<void>((resolve) => setImmediate(resolve));
}

void describe("a run whose machine sleeps", () => {
	void it("keeps its whole limit when the sleep falls in the middle, and is then stopped at it", async (t) => {
		const { machine, signals, watch } = watchedRun(t, { timeoutWarnThreshold: undefined });
		const watching = watch();

		machine.awake(3 * MINUTE);
		machine.sleep(LID_CLOSED);
		machine.awake(6.9 * MINUTE);
		assert.deepEqual(signals, [], "9.9 of 10 minutes awake");

		machine.awake(0.2 * MINUTE);
		assert.deepEqual(signals, ["SIGTERM"]);
		const result = await watching;
		assert.equal(result.timedOut, "timeout");
	});

	void it("keeps its whole limit through a pause, and its hold record goes with the run", async (t) => {
		const { machine, running, signals, watch } = watchedRun(t, { timeoutWarnThreshold: undefined });
		const watching = watch();
		machine.awake(3 * MINUTE);
		const from = Date.now();
		writeHoldSidecar(running.sessionFile, [{ from }]);
		machine.awake(30 * MINUTE);
		writeHoldSidecar(running.sessionFile, [{ from, to: Date.now() }]);
		machine.awake(6.9 * MINUTE);
		assert.deepEqual(signals, [], "9.9 of 10 minutes not paused");

		machine.awake(0.2 * MINUTE);
		assert.deepEqual(signals, ["SIGTERM"]);
		await watching;
		assert.equal(existsSync(`${running.sessionFile}.hold`), false);
	});

	void it("gets its warning at the threshold of its time awake when it sleeps right before it", async (t) => {
		const { machine, running, signals, watch } = watchedRun(t);
		void watch();

		machine.awake(7.9 * MINUTE);
		machine.sleep(LID_CLOSED);
		machine.awake(1000);
		assert.deepEqual(signals, [], "the first look after the wake must not warn");

		machine.awake(0.2 * MINUTE);
		assert.deepEqual(signals, ["SIGTERM"]);
		assert.equal(running.timeoutWrapUp?.kind, "timeout");
		assert.equal(running.timeoutExpiry, undefined, "a warning, not the hard stop");
	});

	for (const [kind, timeoutBudget] of [
		["timeout", { timeoutSeconds: 600 }],
		["idle-timeout", { idleTimeoutSeconds: 600 }],
	] as const) {
		void it(`keeps the time reserved for the report when it sleeps during the ${kind} wrap-up`, async (t) => {
			const { machine, running, signals, restarts, watch } = watchedRun(t, { timeoutBudget });
			const watching = watch();

			machine.awake(8.1 * MINUTE);
			await settleRestart();
			assert.equal(restarts.length, 1);
			assert.equal(running.timeoutWrapUpMode, true);

			machine.sleep(LID_CLOSED);
			machine.awake(1.8 * MINUTE);
			assert.deepEqual(signals, ["SIGTERM"], "only the warning's stop so far");

			machine.awake(0.2 * MINUTE);
			assert.deepEqual(signals, ["SIGTERM", "SIGTERM"], "the wrap-up still ends at the limit");
			const result = await watching;
			assert.equal(result.timedOut, kind);
		});
	}

	void it("counts only the awake time of several short wakes", (t) => {
		const { machine, signals, watch } = watchedRun(t, { timeoutBudget: { idleTimeoutSeconds: 600 } });
		void watch();

		for (let wake = 0; wake < 7; wake += 1) {
			machine.sleep(15 * MINUTE);
			machine.awake(MINUTE);
		}

		assert.deepEqual(signals, [], "7 of 8 minutes awake before the warning");
		machine.sleep(15 * MINUTE);
		machine.awake(1.1 * MINUTE);
		assert.deepEqual(signals, ["SIGTERM"]);
	});

	void it("holds the limits of a pane child, which has no poll, across a sleep", (t) => {
		const { machine, running } = watchedRun(t, { mode: "interactive" });
		const events: string[] = [];

		const clock = createInteractiveDeadlineClock(
			running,
			(expired) => events.push(`stop:${expired.kind}`),
			(due) => {
				running.timeoutWrapUp = due;
				events.push(`warn:${due.kind}`);
			},
		);

		machine.awake(5 * MINUTE);
		machine.sleep(LID_CLOSED);
		machine.awake(2.9 * MINUTE);
		assert.deepEqual(events, []);
		machine.awake(0.2 * MINUTE);
		assert.deepEqual(events, ["warn:timeout"]);
		machine.sleep(LID_CLOSED);
		machine.awake(1.8 * MINUTE);
		assert.deepEqual(events, ["warn:timeout"]);
		machine.awake(0.2 * MINUTE);
		assert.deepEqual(events, ["warn:timeout", "stop:timeout"]);
		clock.dispose();
	});

	void it("does not give up a wrap-up restart that slept, and does at the deadline", async (t) => {
		const { machine, running } = watchedRun(t);
		machine.awake(8 * MINUTE);
		let aborted = false;

		const restarting = startTimeoutWrapUpWithinDeadline(running, new AbortController().signal, {
			restart: (_running, signal) =>
				new Promise<void>((resolve) => {
					signal.addEventListener("abort", () => {
						aborted = true;
						resolve();
					});
				}),
			stopStarted: async () => {},
		});

		await settleRestart();
		machine.sleep(LID_CLOSED);
		machine.awake(1.9 * MINUTE);
		assert.equal(aborted, false);
		machine.awake(0.2 * MINUTE);
		assert.equal(aborted, true);
		assert.deepEqual(await restarting, { kind: "timedOut", expiry: { kind: "timeout", seconds: 600 } });
	});

	void it("reads the awake clock only when a limit looks spent", (t) => {
		const { machine, watch } = watchedRun(t);
		void watch();

		machine.awake(7.9 * MINUTE);
		assert.equal(machine.clockReads(), 0);
		machine.awake(0.2 * MINUTE);
		assert.equal(machine.clockReads(), 1);
	});

	void it("does not take a stalled parent for a sleep", (t) => {
		const { machine, signals, watch } = watchedRun(t);
		void watch();

		machine.awake(MINUTE);
		t.mock.timers.setTime(Date.now() + LID_CLOSED);
		machine.awake(1000);
		assert.deepEqual(signals, ["SIGTERM"], "the machine was awake, so the limit is spent");
	});
});
