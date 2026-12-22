import type { HoldSpan } from "../session/hold-sidecar.ts";
import type { RunningSubagent } from "../types.ts";
import { recordSleep } from "./awake-time.ts";

// WARNING: while a child is held its deadline moves along with the clock; without this floor a nearly spent limit re-arms its timer every millisecond.
const HELD_LOOK_INTERVAL_MS = 1000;

export function creditHolds(running: RunningSubagent, reported: readonly HoldSpan[], now: number) {
	if (!running.timeoutBudget) return;
	const holds = (running.holds ??= { spans: [], open: false });
	const wasOpen = holds.open;
	const known = holds.spans.length;
	holds.open = false;

	for (const { from, to } of reported) {
		const end = Math.min(to ?? now, now);

		if (from < running.startTime || end < from) continue;
		const seen = holds.spans.find((span) => span.from === from);

		if (seen) seen.to = Math.max(seen.to, end);
		else holds.spans.push({ from, to: end });

		if (to === undefined) holds.open = true;
	}

	// WARNING: a look dates a sleep as late as possible; look when a hold starts or ends, or a sleep inside it is dated after it and counts twice.
	if (holds.open !== wasOpen || holds.spans.length !== known) recordSleep(running, now);
}

export function skipUncountedTime(running: RunningSubagent, at: number) {
	const spans = [...(running.sleepRecord?.spans ?? []), ...(running.holds?.spans ?? [])];
	let uncountedMs = 0;
	let reached = at;

	for (const { from, to } of spans.toSorted((a, b) => a.from - b.from)) {
		if (to <= reached) continue;
		uncountedMs += to - Math.max(from, reached);
		reached = to;
	}

	return at + uncountedMs;
}

export function nextLookWhileHeld(running: RunningSubagent, deadlineAt: number) {
	if (!running.holds?.open) return deadlineAt;

	return Math.max(deadlineAt, (running.holds.spans.at(-1)?.to ?? 0) + HELD_LOOK_INTERVAL_MS);
}
