import { existsSync } from "node:fs";
import { contextTokensFromUsage, getEntries } from "./session.ts";
import { isJsonObject, type JsonObject, type JsonValue, readJsonString } from "./session-json.ts";

export const RESUME_CONTEXT_LIMIT = 350_000;

function indexEntriesById(entries: readonly JsonValue[]) {
	const byId = new Map<string, JsonObject>();

	for (const entry of entries) {
		const id = isJsonObject(entry) ? readJsonString(entry.id) : undefined;

		if (isJsonObject(entry) && id) byId.set(id, entry);
	}

	return byId;
}

function* activeBranchNewestFirst(entries: readonly JsonValue[]) {
	const leaf = entries[entries.length - 1];

	if (!isJsonObject(leaf) || readJsonString(leaf.id) === undefined) {
		for (let index = entries.length - 1; index >= 0; index--) yield entries[index];

		return;
	}

	const byId = indexEntriesById(entries);
	const seen = new Set<string>();
	let current: JsonObject | undefined = leaf;

	while (current) {
		yield current;
		const id = readJsonString(current.id);

		if (id) {
			if (seen.has(id)) return;
			seen.add(id);
		}

		const parentId = readJsonString(current.parentId);
		current = parentId ? byId.get(parentId) : undefined;
	}
}

export function latestResumeContextTokens(entries: readonly JsonValue[]) {
	for (const entry of activeBranchNewestFirst(entries)) {
		if (!isJsonObject(entry)) continue;

		if (entry.type === "compaction") return undefined;

		if (entry.type !== "message" || !isJsonObject(entry.message)) continue;
		const message = entry.message;

		if (message.role !== "assistant" || !isJsonObject(message.usage)) continue;
		const tokens = contextTokensFromUsage(message.usage);

		if (Number.isFinite(tokens) && tokens > 0) return tokens;
	}

	return undefined;
}

export function exceedsResumeContextLimit(tokens: number | undefined) {
	return tokens !== undefined && tokens > RESUME_CONTEXT_LIMIT;
}

export function resumeBlockingContextTokens(sessionFile: string | undefined) {
	if (!sessionFile || !existsSync(sessionFile)) return undefined;

	try {
		const tokens = latestResumeContextTokens(getEntries(sessionFile));

		return exceedsResumeContextLimit(tokens) ? tokens : undefined;
	} catch {
		return undefined;
	}
}

export function isResumeBlockedByContext(sessionFile: string | undefined) {
	return resumeBlockingContextTokens(sessionFile) !== undefined;
}

function formatThousands(tokens: number) {
	return `${Math.round(tokens / 1_000)}k`;
}

export function formatContextLimitHandoff(input: { tokens: number; branch?: string; question?: boolean }) {
	const branch = input.branch ? `its branch ${input.branch}` : "its branch, if it worked on one";
	const size = `Its context is at ${formatThousands(input.tokens)} tokens, above the ${formatThousands(RESUME_CONTEXT_LIMIT)} limit for a resume, so it cannot be resumed.`;

	if (input.question) {
		return `${size} Start a new helper with this question, your answer, the report from its last result and ${branch}.`;
	}

	return `${size} Start a new helper with the remaining work, the report from its last result and ${branch}.`;
}
