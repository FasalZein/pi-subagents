import { EventEmitter } from "node:events";
import type { TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fc from "fast-check";
import { clearHoldSidecar, readHoldSidecar, writeHoldSidecar } from "../../session/hold-sidecar.ts";
import { HOLD_CHANNEL, installHoldRecord } from "../../tools/hold-record.ts";
import type { RunningSubagent } from "../../types.ts";
import { MIN_SLEEP_MS, recordSleep } from "../awake-time.ts";
import { observeHolds } from "../child-progress-observer.ts";
import { createInteractiveDeadlineClock } from "../interactive-deadline-clock.ts";
import { checkSubagentTimeout, getSubagentNextDeadlineAt } from "../timeout-budget.ts";
import { creditHolds, skipUncountedTime } from "../uncounted-time.ts";
import { assert, createTestDir, describe, it, mkdirSync, rmSync, writeFileSync } from "../../../test/support/index.ts";

type BusEvent = Parameters<ExtensionAPI["events"]["emit"]>[1];

const START = 4_000_000_000_000;

const LIMIT_SECONDS = 60;

const LIMIT_MS = LIMIT_SECONDS * 1000;

const step = fc.oneof(
	fc.record({ kind: fc.constant("work" as const), ms: fc.nat({ max: LIMIT_MS }) }),
	fc.record({ kind: fc.constant("sleep" as const), ms: fc.integer({ min: MIN_SLEEP_MS, max: 9_000_000 }) }),
	fc.record({ kind: fc.constantFrom("hold" as const, "release" as const), ms: fc.constant(0) }),
);

type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

function eventBus() {
	const emitter = new EventEmitter();

	return {
		emit: (channel: string, data: BusEvent) => void emitter.emit(channel, data),
		on(channel: string, handler: (data: BusEvent) => void) {
			emitter.on(channel, handler);

			return () => void emitter.off(channel, handler);
		},
	};
}

function unwatchedChild() {
	const running: RunningSubagent = {
		id: "c",
		name: "c",
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: START,
		sessionFile: `${createTestDir()}/child.jsonl`,
		timeoutBudget: { timeoutSeconds: LIMIT_SECONDS },
	};

	return running;
}

function run(t: TestContext, steps: readonly Step[], lookDelayMs = 0) {
	t.mock.timers.setTime(START);
	const sessionFile = `${createTestDir()}/child.jsonl`;
	const events = eventBus();
	installHoldRecord(
		{ events, on: () => () => {} },
		{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_TIMEOUT: String(LIMIT_SECONDS) },
	);
	let asleepMs = 0;
	let activeMs = 0;
	let held = false;

	const running: RunningSubagent = {
		...unwatchedChild(),
		sessionFile,
		sleepRecord: {
			readAwake: () => Date.now() - asleepMs,
			readSteady: () => Date.now(),
			steadyOffsetMs: 0,
			wallMs: START,
			awakeMs: START,
			spans: [],
		},
	};

	for (const { kind, ms } of steps) {
		if (kind === "hold" || kind === "release") {
			held = kind === "hold";
			events.emit(HOLD_CHANNEL, { held });
		}

		t.mock.timers.setTime(Date.now() + ms);

		if (kind === "sleep") asleepMs += ms;

		if (kind === "work" && !held) activeMs += ms;

		t.mock.timers.setTime(Date.now() + lookDelayMs);

		if (!held) activeMs += lookDelayMs;
		observeHolds(running, Date.now());
	}

	observeHolds(running, Date.now());
	const expired = checkSubagentTimeout(running, Date.now());

	return { running, activeMs, expired };
}

void describe("time an agent is held", () => {
	void it("a watched child is stopped exactly when its time awake and not held reaches the limit", (t) => {
		t.mock.timers.enable({ apis: ["Date"] });
		fc.assert(
			fc.property(fc.array(step, { maxLength: 14 }), (steps) => {
				const { running, activeMs, expired } = run(t, steps);

				assert.equal(expired !== null, activeMs >= LIMIT_MS, `${activeMs} ms active`);

				if (!expired) assert.ok((getSubagentNextDeadlineAt(running) ?? 0) > Date.now(), "the next look lies ahead");
			}),
		);
	});

	void it("a look that comes late miscounts by at most its delay per step", (t) => {
		t.mock.timers.enable({ apis: ["Date"] });
		fc.assert(
			fc.property(fc.array(step, { maxLength: 14 }), fc.integer({ min: 1, max: 1000 }), (steps, delay) => {
				const { running, activeMs } = run(t, steps, delay);
				recordSleep(running, Date.now());
				const countedMs = Date.now() - skipUncountedTime(running, START);

				assert.ok(Math.abs(countedMs - activeMs) <= delay * steps.length, `${countedMs} of ${activeMs} ms`);
			}),
		);
	});

	void it("looks again no sooner than a second later while held with almost no limit left", (t) => {
		t.mock.timers.enable({ apis: ["Date"] });

		const { running, expired } = run(t, [
			{ kind: "work", ms: LIMIT_MS - 1 },
			{ kind: "hold", ms: 0 },
			{ kind: "work", ms: LIMIT_MS },
		]);

		assert.equal(expired, null);
		assert.equal(getSubagentNextDeadlineAt(running), Date.now() + 1000);
	});

	void it("a pane child that slept shortly before a pause keeps its whole limit", (t) => {
		t.mock.timers.enable({ apis: ["Date"] });
		const { running } = run(t, []);
		t.mock.timers.reset();
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: START });
		let asleepMs = 0;

		if (running.sleepRecord) running.sleepRecord.readAwake = () => Date.now() - asleepMs;
		const events: string[] = [];

		const clock = createInteractiveDeadlineClock(
			running,
			() => events.push("stop"),
			() => events.push("warn"),
		);

		const pass = (ms: number) => {
			for (let passed = 0; passed < ms; passed += 100) t.mock.timers.tick(100);
		};

		pass(5000);
		asleepMs = LIMIT_MS / 2;
		t.mock.timers.setTime(Date.now() + asleepMs);
		pass(5000);
		const pausedAt = Date.now();
		writeHoldSidecar(running.sessionFile, [{ from: pausedAt }]);
		pass(LIMIT_MS * 3);
		assert.deepEqual(events, [], "paused for three limits");
		writeHoldSidecar(running.sessionFile, [{ from: pausedAt, to: Date.now() }]);
		pass(LIMIT_MS - 13_000);
		assert.deepEqual(events, []);
		pass(6000);
		assert.deepEqual(events, ["stop"]);
		clock.dispose();
	});

	void it("a clock set back during a hold neither lengthens nor loses the time held", () => {
		const HOUR = 3_600_000;

		for (const jumpBeforeHold of [true, false]) {
			const running = unwatchedChild();
			const from = START + 1000 + (jumpBeforeHold ? HOUR : 0);
			creditHolds(running, [{ from }], from);
			creditHolds(running, [{ from }], START + HOUR + 11_000);
			creditHolds(running, [{ from }], START + 11_000);
			creditHolds(running, [{ from }], START + 21_000);

			assert.equal(skipUncountedTime(running, START) - START, 20_000, `jump before the hold: ${jumpBeforeHold}`);
		}
	});

	void it("a hold that ended while the clock was ahead does not count the work after it", () => {
		const running = unwatchedChild();
		const from = START + 1000;
		const to = START + 3_600_000;
		creditHolds(running, [{ from }], from);
		creditHolds(running, [{ from, to }], to);
		creditHolds(running, [{ from, to }], START + 5000);
		const credited = skipUncountedTime(running, START);
		creditHolds(running, [{ from, to }], START + LIMIT_MS);

		assert.equal(skipUncountedTime(running, START), credited);
	});

	void it("a read that fails while held does not end the hold", () => {
		const running = unwatchedChild();
		writeHoldSidecar(running.sessionFile, [{ from: START + 1000 }]);
		observeHolds(running, START + 2000);
		clearHoldSidecar(running.sessionFile);
		mkdirSync(`${running.sessionFile}.hold`);
		observeHolds(running, START + LIMIT_MS * 2);
		assert.equal(checkSubagentTimeout(running, START + LIMIT_MS * 2), null);
	});

	void it("a release whose write fails is written a second later", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: START });
		const { sessionFile } = unwatchedChild();
		const events = eventBus();
		installHoldRecord({ events, on: () => () => {} }, { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_TIMEOUT: "60" });
		events.emit(HOLD_CHANNEL, { by: "a", held: true });
		const blocked = `${sessionFile}.hold.${process.pid}.tmp`;
		mkdirSync(blocked);
		events.emit(HOLD_CHANNEL, { by: "a", held: false });
		assert.deepEqual(readHoldSidecar(sessionFile), [{ from: START }]);
		rmSync(blocked, { recursive: true });
		t.mock.timers.tick(1000);
		assert.deepEqual(readHoldSidecar(sessionFile), [{ from: START, to: START }]);
	});

	void it("stays held until every extension that holds it lets go, and starts on a damaged record", () => {
		const { sessionFile } = unwatchedChild();
		writeFileSync(`${sessionFile}.hold`, "");
		const events = eventBus();
		installHoldRecord(
			{ events, on: () => () => {} },
			{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_IDLE_TIMEOUT: "60" },
		);
		events.emit(HOLD_CHANNEL, { by: "a", held: true });
		events.emit(HOLD_CHANNEL, { by: "b", held: true });
		events.emit(HOLD_CHANNEL, { by: "a", held: false });
		assert.equal(readHoldSidecar(sessionFile)[0]?.to, undefined);
		events.emit(HOLD_CHANNEL, { by: "b", held: false });
		assert.equal(readHoldSidecar(sessionFile).length, 1);
		assert.notEqual(readHoldSidecar(sessionFile)[0]?.to, undefined);
	});

	void it("ignores the holds of an earlier run of the same session, also one a killed child left open", () => {
		const sessionFile = `${createTestDir()}/child.jsonl`;
		writeHoldSidecar(sessionFile, [{ from: 1000, to: 2000 }, { from: 3000 }]);
		installHoldRecord(
			{ events: eventBus(), on: () => () => {} },
			{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_TIMEOUT: "60" },
		);
		assert.deepEqual(readHoldSidecar(sessionFile), []);
		clearHoldSidecar(sessionFile);
	});
});
