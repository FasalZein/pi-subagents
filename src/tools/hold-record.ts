import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type HoldSpan, readHoldSidecar, writeHoldSidecar } from "../session/hold-sidecar.ts";
import { parseTimeoutSeconds, PI_SUBAGENT_IDLE_TIMEOUT, PI_SUBAGENT_TIMEOUT } from "./timeout-reminders.ts";

export const HOLD_CHANNEL = "pi-subagents:hold";

function hasTimeLimit(env: NodeJS.ProcessEnv) {
	return [PI_SUBAGENT_TIMEOUT, PI_SUBAGENT_IDLE_TIMEOUT].some((name) => parseTimeoutSeconds(env[name]) !== null);
}

// WARNING: a /reload runs this again in the same process; the holds before it must stay, those of an earlier run must not.
function holdsOfThisProcess(sessionFile: string) {
	return readHoldSidecar(sessionFile)
		.filter((span) => span.from >= performance.timeOrigin)
		.map(({ from, to }) => ({ from, to: to ?? Date.now() }));
}

export function installHoldRecord(pi: Pick<ExtensionAPI, "events">, env: NodeJS.ProcessEnv = process.env) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || !hasTimeLimit(env)) return;
	const spans: HoldSpan[] = holdsOfThisProcess(sessionFile);
	writeHoldSidecar(sessionFile, spans);

	pi.events.on(HOLD_CHANNEL, (event) => {
		const held = event instanceof Object && "held" in event && event.held === true;
		const last = spans.at(-1);
		const open = last !== undefined && last.to === undefined;

		if (held === open) return;

		if (held) spans.push({ from: Date.now() });
		else if (last) last.to = Date.now();
		writeHoldSidecar(sessionFile, spans);
	});
}
