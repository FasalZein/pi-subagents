import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type HoldSpan, readHoldSidecar, writeHoldSidecar } from "../session/hold-sidecar.ts";
import { parseTimeoutSeconds, PI_SUBAGENT_IDLE_TIMEOUT, PI_SUBAGENT_TIMEOUT } from "./timeout-reminders.ts";

export const HOLD_CHANNEL = "pi-subagents:hold";

const WRITE_RETRY_MS = 1000;

function hasTimeLimit(env: NodeJS.ProcessEnv) {
	return [PI_SUBAGENT_TIMEOUT, PI_SUBAGENT_IDLE_TIMEOUT].some((name) => parseTimeoutSeconds(env[name]) !== null);
}

// WARNING: a /reload runs this again in the same process; the holds before it must stay, those of an earlier run must not.
function holdsOfThisProcess(sessionFile: string) {
	try {
		return readHoldSidecar(sessionFile)
			.filter((span) => span.from >= performance.timeOrigin)
			.map(({ from, to }) => ({ from, to: to ?? Date.now() }));
	} catch {
		// WARNING: a damaged record must not keep the child from starting; the first write replaces it.
		return [];
	}
}

export function installHoldRecord(pi: Pick<ExtensionAPI, "events" | "on">, env: NodeJS.ProcessEnv = process.env) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || !hasTimeLimit(env)) return;
	const spans: HoldSpan[] = holdsOfThisProcess(sessionFile);
	const holders = new Set<string>();
	let retry: ReturnType<typeof setTimeout> | undefined;

	// WARNING: a release that is never written leaves the child without a limit, so a failed write is tried again.
	const save = () => {
		clearTimeout(retry);
		retry = undefined;

		try {
			writeHoldSidecar(sessionFile, spans);
		} catch {
			retry = setTimeout(save, WRITE_RETRY_MS);
			retry.unref();
		}
	};

	save();

	pi.events.on(HOLD_CHANNEL, (event) => {
		if (!(event instanceof Object) || !("held" in event)) return;
		const by = "by" in event ? String(event.by) : "";

		if (event.held === true) holders.add(by);
		else holders.delete(by);
		const last = spans.at(-1);
		const open = last !== undefined && last.to === undefined;

		if (holders.size > 0 === open) return;

		if (last && open) last.to = Date.now();
		else spans.push({ from: Date.now() });
		save();
	});

	pi.on("session_shutdown", () => clearTimeout(retry));
}
