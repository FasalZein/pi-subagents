import { SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE } from "../session/launch-metadata-type.ts";
import { formatContextLimitHandoff, resumeBlockingContextTokens } from "../session/resume-context-limit.ts";
import { getEntries } from "../session/session.ts";
import { isJsonObject, readJsonObject, readJsonString } from "../session/session-json.ts";

// WARNING: child tools load this module (tree-send); a static typebox import here breaks children without typebox (test/tools/optional-typebox-registration.test.ts).
function worktreeBranchOf(sessionFile: string) {
	try {
		const entry = getEntries(sessionFile).find(
			(candidate) =>
				isJsonObject(candidate) &&
				candidate.type === "custom" &&
				candidate.customType === SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE,
		);

		if (!isJsonObject(entry)) return undefined;

		return readJsonString(readJsonObject(readJsonObject(entry.data).worktree).branch);
	} catch {
		return undefined;
	}
}

export function contextLimitHandoff(sessionFile: string | undefined, options: { question?: boolean } = {}) {
	const tokens = resumeBlockingContextTokens(sessionFile);

	if (tokens === undefined || !sessionFile) return undefined;

	return formatContextLimitHandoff({ tokens, branch: worktreeBranchOf(sessionFile), question: options.question });
}
