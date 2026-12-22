import * as fc from "fast-check";
import type { RunningSubagent } from "../../types.ts";
import { MIN_SLEEP_MS, parseDarwinAwakeMs, readAwakeMs, recordSleep } from "../awake-time.ts";
import { skipUncountedTime } from "../uncounted-time.ts";
import { checkSubagentTimeout, checkSubagentTimeoutWrapUp, getSubagentNextDeadlineAt } from "../timeout-budget.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const START = 1_000_000;

const LIMIT_SECONDS = 60;

const LIMIT_MS = LIMIT_SECONDS * 1000;

const awakeStep = fc.record({
	kind: fc.constant("awake" as const),
	ms: fc.oneof(fc.nat({ max: 200 }), fc.nat({ max: LIMIT_MS })),
});

const sleepStep = fc.record({
	kind: fc.constant("sleep" as const),
	ms: fc.integer({ min: MIN_SLEEP_MS, max: 9_000_000 }),
});

const napStep = fc.record({ kind: fc.constant("sleep" as const), ms: fc.integer({ min: 1, max: MIN_SLEEP_MS * 2 }) });

const markStep = fc.record({ kind: fc.constantFrom("look" as const, "progress" as const), ms: fc.constant(0) });

type Step = { kind: "awake" | "sleep" | "look" | "progress"; ms: number };

function simulate(steps: readonly Step[], timeoutBudget: RunningSubagent["timeoutBudget"]) {
	const clock = { now: START, awake: 0, steady: 0 };
	const marks = [{ at: START, awake: 0 }];

	const running: RunningSubagent = {
		id: "c",
		name: "c",
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: START,
		sessionFile: "/nonexistent/c.jsonl",
		timeoutBudget,
		sleepRecord: {
			readAwake: () => clock.awake,
			readSteady: () => clock.steady,
			steadyOffsetMs: START,
			wallMs: START,
			awakeMs: 0,
			spans: [],
		},
	};

	for (const { kind, ms } of steps) {
		clock.now += ms;
		clock.steady += ms;

		if (kind === "awake") clock.awake += ms;

		if (kind === "look") recordSleep(running, clock.now);

		if (kind === "progress") {
			marks.push({ at: clock.now, awake: clock.awake });
			running.lastProgressAt = clock.now;
		}
	}

	return { running, clock, marks };
}

void describe("time counted toward a limit", () => {
	void it("never exceeds the time awake, from any instant of the run, however rarely the parent looks", () => {
		fc.assert(
			fc.property(fc.array(fc.oneof(awakeStep, sleepStep, markStep), { maxLength: 20 }), (steps) => {
				const { running, clock, marks } = simulate(steps, { timeoutSeconds: LIMIT_SECONDS });
				recordSleep(running, clock.now);

				for (const mark of marks) {
					const counted = clock.now - skipUncountedTime(running, mark.at);
					const awake = clock.awake - mark.awake;

					assert.ok(counted >= 0 && counted <= awake, `counted ${counted} of ${awake} ms awake`);
				}

				assert.equal(clock.now - skipUncountedTime(running, START), clock.awake, "the run's own count is exact");
			}),
		);
	});

	void it("exceeds the time awake by less than the smallest recorded sleep when naps are shorter than that", () => {
		fc.assert(
			fc.property(fc.array(fc.oneof(awakeStep, napStep, markStep), { maxLength: 20 }), (steps) => {
				const { running, clock } = simulate(steps, { timeoutSeconds: LIMIT_SECONDS });
				recordSleep(running, clock.now);
				const excess = clock.now - skipUncountedTime(running, START) - clock.awake;

				assert.ok(excess >= 0 && excess < MIN_SLEEP_MS, `excess ${excess}`);
			}),
		);
	});

	void it("equals wall time without sleep", () => {
		fc.assert(
			fc.property(fc.array(fc.oneof(awakeStep, markStep), { maxLength: 20 }), (steps) => {
				const { running, clock, marks } = simulate(steps, { timeoutSeconds: LIMIT_SECONDS });

				assert.equal(recordSleep(running, clock.now), false);

				for (const mark of marks) assert.equal(skipUncountedTime(running, mark.at), mark.at);
			}),
		);
	});

	void it("stops a run exactly when its time awake reaches the limit", () => {
		fc.assert(
			fc.property(fc.array(fc.oneof(awakeStep, sleepStep, markStep), { maxLength: 20 }), (steps) => {
				const { running, clock } = simulate(steps, { timeoutSeconds: LIMIT_SECONDS });
				const expired = checkSubagentTimeout(running, clock.now);

				assert.equal(expired !== null, clock.awake >= LIMIT_MS);

				if (!expired) assert.ok((getSubagentNextDeadlineAt(running) ?? 0) > clock.now, "the next look lies ahead");
			}),
		);
	});

	void it("a clock that jumps ahead and is set back does not lengthen the limit", () => {
		fc.assert(
			fc.property(
				fc.array(fc.oneof(awakeStep, sleepStep), { maxLength: 6 }),
				fc.integer({ min: MIN_SLEEP_MS, max: 90_000_000 }),
				fc.array(fc.nat({ max: LIMIT_MS / 2 }), { maxLength: 6 }),
				fc.nat({ max: LIMIT_MS }),
				fc.option(fc.integer({ min: 1, max: 99 }), { nil: undefined }),
				(steps, jump, ahead, later, timeoutWarnThreshold) => {
					const { running, clock } = simulate(steps, { timeoutSeconds: LIMIT_SECONDS });
					running.timeoutWarnThreshold = timeoutWarnThreshold;

					const lookAfter = (ms: number, offset: number) => {
						clock.now += ms;
						clock.steady += ms;
						clock.awake += ms;
						const spent = checkSubagentTimeout(running, clock.now + offset) !== null;
						const due = checkSubagentTimeoutWrapUp(running, clock.now + offset) !== null;

						assert.equal(spent, clock.awake >= LIMIT_MS, "the limit");
						assert.equal(
							due,
							clock.awake >= (LIMIT_MS * (timeoutWarnThreshold ?? Number.POSITIVE_INFINITY)) / 100,
							"the warning",
						);
					};

					for (const ms of [0, ...ahead]) lookAfter(ms, jump);

					for (const ms of [0, later]) lookAfter(ms, 0);
				},
			),
		);
	});

	void it("stops a silent child, not before its idle limit and at most one more idle limit later", () => {
		fc.assert(
			fc.property(fc.array(fc.oneof(awakeStep, sleepStep, markStep), { maxLength: 20 }), (steps) => {
				const { running, clock, marks } = simulate(steps, { idleTimeoutSeconds: LIMIT_SECONDS });
				const awakeAtFirstLook = clock.awake;

				while (!checkSubagentTimeout(running, clock.now)) {
					const wait = (getSubagentNextDeadlineAt(running) ?? 0) - clock.now;
					assert.ok(wait > 0, `next look in ${wait} ms`);
					clock.now += wait;
					clock.steady += wait;
					clock.awake += wait;
				}

				assert.ok(clock.awake - (marks.at(-1)?.awake ?? 0) >= LIMIT_MS, "stopped before its idle limit");
				assert.ok(clock.awake - awakeAtFirstLook <= 2 * LIMIT_MS, "stopped too late");
			}),
		);
	});
});

void describe("the awake clock", () => {
	void it("reads the ticks that stop during sleep, not the microseconds that run on", () => {
		assert.equal(parseDarwinAwakeMs("24000000\n44646593097351 19185131749669\n"), 799_380_489.569_541_7);
		assert.equal(parseDarwinAwakeMs(""), undefined);
		assert.equal(parseDarwinAwakeMs("0\n1 2\n"), undefined);
		assert.equal(parseDarwinAwakeMs("24000000\n19185131749669\n"), undefined);
	});

	void it("runs with the wall clock while this machine is awake", (t) => {
		const before = readAwakeMs();
		const startedAt = performance.now();

		while (performance.now() - startedAt < 20) readAwakeMs();
		const after = readAwakeMs();
		const passed = performance.now() - startedAt;

		assert.ok(before !== undefined && after !== undefined, "this platform has an awake clock");
		t.diagnostic(`${after - before} ms awake in ${passed} ms`);
		assert.ok(after - before >= 20 && after - before < passed + MIN_SLEEP_MS);
	});
});
