import { hasSubagentExitSidecar } from "../session/exit-sidecar.ts";
import type { RunningSubagent } from "../types.ts";
import { observeHolds, observeRunRecords, observeSessionGrowth } from "./child-progress-observer.ts";
import {
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	type DueTimeoutWrapUp,
	type ExpiredTimeoutBudget,
	getSubagentNextDeadlineAt,
} from "./timeout-budget.ts";

// WARNING: a sleep is dated only by a look near it; looks at the deadline alone would date a sleep into a later pause and stop the child early.
const LOOK_INTERVAL_MS = 1000;

export type CloseInteractiveSurface = (abortOnFailure: boolean) => void;

interface InteractiveDeadlineClock {
	tick: () => void;
	dispose: () => void;
}

function observeSessionProgress(running: RunningSubagent, now: number) {
	if (!running.timeoutBudget?.idleTimeoutSeconds) {
		observeHolds(running, now);

		return;
	}

	observeSessionGrowth(running, now);
	observeRunRecords(running, now);
}

function tickDeadlineClock(
	running: RunningSubagent,
	onExpire: (expired: ExpiredTimeoutBudget) => void,
	onWrapUpDue: (wrapUp: DueTimeoutWrapUp) => void,
	arm: () => void,
) {
	const now = Date.now();
	observeSessionProgress(running, now);

	const expired = checkSubagentTimeout(running, now);

	if (expired) {
		if (hasSubagentExitSidecar(running.sessionFile)) return;

		running.timeoutExpiry = expired;
		onExpire(expired);
		arm();

		return;
	}

	const wrapUp = checkSubagentTimeoutWrapUp(running, now);

	if (wrapUp && !running.timeoutWrapUpMode && !hasSubagentExitSidecar(running.sessionFile)) {
		onWrapUpDue(wrapUp);
	}

	arm();
}

export function createInteractiveDeadlineClock(
	running: RunningSubagent,
	onExpire: (expired: ExpiredTimeoutBudget) => void,
	onWrapUpDue: (wrapUp: DueTimeoutWrapUp) => void,
) {
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;

	const arm = () => {
		if (deadlineTimer) clearTimeout(deadlineTimer);

		if (disposed) {
			deadlineTimer = undefined;

			return;
		}

		const deadlineAt = getSubagentNextDeadlineAt(running);

		if (deadlineAt === undefined) {
			deadlineTimer = undefined;

			return;
		}

		deadlineTimer = setTimeout(
			() => {
				deadlineTimer = undefined;
				tick();
			},
			Math.min(LOOK_INTERVAL_MS, Math.max(1, deadlineAt - Date.now())),
		);
		deadlineTimer.unref?.();
	};

	const tick = () => {
		if (!disposed) tickDeadlineClock(running, onExpire, onWrapUpDue, arm);
	};

	observeSessionProgress(running, Date.now());
	arm();

	return {
		tick,
		dispose: () => {
			disposed = true;

			if (deadlineTimer) clearTimeout(deadlineTimer);
			deadlineTimer = undefined;
		},
	} satisfies InteractiveDeadlineClock;
}
