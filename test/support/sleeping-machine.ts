import type { MockTimers } from "node:test";
import type { SleepRecord } from "../../src/types.ts";

export function alwaysAwake() {
	return {
		readAwake: () => Date.now(),
		readSteady: () => Date.now(),
		steadyOffsetMs: 0,
		wallMs: 0,
		awakeMs: 0,
		spans: [],
	} satisfies SleepRecord;
}

export function sleepingMachine(timers: MockTimers) {
	const startedAt = Date.now();
	let asleepMs = 0;
	let reads = 0;

	const readAwake = () => {
		reads += 1;

		return Date.now() - asleepMs;
	};

	return {
		sleepRecord: {
			readAwake,
			readSteady: () => Date.now(),
			steadyOffsetMs: 0,
			wallMs: startedAt,
			awakeMs: startedAt,
			spans: [],
		} satisfies SleepRecord,
		awake(ms: number) {
			for (let elapsed = 0; elapsed < ms; elapsed += 100) timers.tick(100);
		},
		sleep(ms: number) {
			asleepMs += ms;
			timers.setTime(Date.now() + ms);
		},
		clockReads: () => reads,
	};
}
