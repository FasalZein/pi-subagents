import { readSubagentLaunchMetadata } from "../session/launch-metadata-reader.ts";
import { formatContextLimitHandoff, resumeBlockingContextTokens } from "../session/resume-context-limit.ts";

function worktreeBranchOf(sessionFile: string) {
	try {
		return readSubagentLaunchMetadata(sessionFile)?.worktree?.branch;
	} catch {
		return undefined;
	}
}

export function contextLimitHandoff(sessionFile: string | undefined, options: { question?: boolean } = {}) {
	const tokens = resumeBlockingContextTokens(sessionFile);

	if (tokens === undefined || !sessionFile) return undefined;

	return formatContextLimitHandoff({ tokens, branch: worktreeBranchOf(sessionFile), question: options.question });
}
