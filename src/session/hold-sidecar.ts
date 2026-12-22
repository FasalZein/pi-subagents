import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isJsonObject, parseJson, readPositiveJsonNumber } from "./session-json.ts";
import { sessionSidecarPath } from "./session-sidecars.ts";

export interface HoldSpan {
	from: number;
	to?: number;
}

export function writeHoldSidecar(sessionFile: string, spans: readonly HoldSpan[]) {
	const path = sessionSidecarPath(sessionFile, "hold");
	const staging = `${path}.${process.pid}.tmp`;
	writeFileSync(staging, JSON.stringify(spans), "utf8");
	renameSync(staging, path);
}

export function readHoldSidecar(sessionFile: string) {
	let text: string;

	try {
		text = readFileSync(sessionSidecarPath(sessionFile, "hold"), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];

		throw error;
	}

	const parsed = parseJson(text);

	if (!Array.isArray(parsed)) throw new Error(`Reading the holds of ${sessionFile}: expected a JSON list, got ${text}`);
	const spans: HoldSpan[] = [];

	for (const entry of parsed) {
		const from = isJsonObject(entry) ? readPositiveJsonNumber(entry.from) : undefined;

		if (from === undefined || !isJsonObject(entry)) continue;
		const to = readPositiveJsonNumber(entry.to);
		spans.push(to === undefined ? { from } : { from, to });
	}

	return spans;
}

export function clearHoldSidecar(sessionFile: string) {
	rmSync(sessionSidecarPath(sessionFile, "hold"), { force: true });
}
