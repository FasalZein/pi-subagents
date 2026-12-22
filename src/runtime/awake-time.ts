import { spawnSync } from "node:child_process";
import type { RunningSubagent } from "../types.ts";

// WARNING: below this a difference is clock drift or the read's own delay; recording it re-arms a due limit forever in tiny steps.
export const MIN_SLEEP_MS = 1000;

const AWAKE_CLOCK_READ_LIMIT_MS = 5000;

const NS_PER_MS = 1_000_000;

const MS_PER_SECOND = 1000;

// WARNING: of kern.monotonicclock_usecs only the second number (mach_absolute_time ticks) stops during sleep; the microseconds before it run on.
export function parseDarwinAwakeMs(output: string) {
	const match = /^(\d+)\s+\d+ (\d+)\s*$/.exec(output);

	if (!match) return undefined;
	const awakeMs = (Number(match[2]) / Number(match[1])) * MS_PER_SECOND;

	return Number.isFinite(awakeMs) ? awakeMs : undefined;
}

// WARNING: process.hrtime() and performance.now() stop during sleep on Linux but run on in macOS, where libuv reads mach_continuous_time.
export function readAwakeMs() {
	if (process.platform !== "darwin") return Number(process.hrtime.bigint()) / NS_PER_MS;

	const { stdout } = spawnSync("/usr/sbin/sysctl", ["-n", "hw.tbfrequency", "kern.monotonicclock_usecs"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: AWAKE_CLOCK_READ_LIMIT_MS,
	});

	return parseDarwinAwakeMs(stdout ?? "");
}

// WARNING: never used to measure sleep; no setting of the wall clock moves it, so a wall clock that falls behind it was set back.
function readSteadyMs() {
	return Number(process.hrtime.bigint()) / NS_PER_MS;
}

export function startSleepRecord(running: RunningSubagent) {
	if (!running.timeoutBudget || running.sleepRecord) return;
	const wallMs = Date.now();
	const awakeMs = readAwakeMs();

	if (awakeMs === undefined) return;
	running.sleepRecord = {
		readAwake: readAwakeMs,
		readSteady: readSteadyMs,
		steadyOffsetMs: wallMs - readSteadyMs(),
		wallMs,
		awakeMs,
		spans: [],
	};
}

// WARNING: a look knows how long the machine slept, not when; date the sleep as late as possible, or a stretch that began before it counts it.
export function recordSleep(running: RunningSubagent, now: number) {
	const record = running.sleepRecord;
	const awakeMs = record?.readAwake();

	if (!record || awakeMs === undefined) return false;
	let sleptMs = now - record.wallMs - (awakeMs - record.awakeMs);

	for (const span of record.spans) sleptMs -= span.to - span.from;

	if (sleptMs < MIN_SLEEP_MS) return false;
	const from = Math.max(now - sleptMs, record.spans.at(-1)?.to ?? record.wallMs);

	if (from >= now) return false;
	record.spans.push({ from, to: now });

	return true;
}

// WARNING: a wall clock that jumps ahead reads as sleep; once it is set back, that credit would keep a child alive for the length of the jump.
export function dropTakenBackSleep(running: RunningSubagent, now: number) {
	const record = running.sleepRecord;

	if (!record) return;
	const offsetMs = now - record.readSteady();

	if (offsetMs <= record.steadyOffsetMs - MIN_SLEEP_MS) record.spans = [];
	record.steadyOffsetMs = offsetMs;
}

export function skipSleep(running: RunningSubagent, at: number) {
	let start = at;

	for (const { from, to } of running.sleepRecord?.spans ?? []) start += Math.max(0, to - Math.max(from, at));

	return start;
}
