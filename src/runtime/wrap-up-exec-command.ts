import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { execCommandOptedIn, normalizeToolMode, parseToolNames } from "../tools/policy.ts";
import { toolEntryMatches } from "../tools/tool-name-pattern.ts";
import { EXEC_COMMAND_TOOL_NAME, PI_SUBAGENT_EXEC_COMMAND, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";

type ExecCommandLaunch = Pick<StoredSubagentLaunchMetadata, "tools" | "denyTools" | "spawnBudget">;

function launchHadExecCommand(metadata: ExecCommandLaunch) {
	const denied = metadata.denyTools ?? [];

	if (denied.some((entry) => toolEntryMatches(entry, EXEC_COMMAND_TOOL_NAME))) return false;

	const spawned =
		metadata.spawnBudget !== undefined &&
		metadata.spawnBudget !== null &&
		!denied.some((entry) => toolEntryMatches(entry, SUBAGENT_TOOL_NAME));

	return spawned || execCommandOptedIn(metadata.tools, denied);
}

// WARNING: the wrap-up run loads only the child helper; it keeps exec_command registered when the helper had it, because a tool missing from the request rewrites the whole prompt cache. timeout-reminders.ts blocks every call there.
export function wrapUpExecCommandLaunch<T extends ExecCommandLaunch>(metadata: T) {
	if (!launchHadExecCommand(metadata)) return { metadata, env: { [PI_SUBAGENT_EXEC_COMMAND]: "" } };

	const env = { [PI_SUBAGENT_EXEC_COMMAND]: "1" };

	if (normalizeToolMode(metadata.tools) !== "list" || !metadata.tools) return { metadata, env };

	if (parseToolNames(metadata.tools).includes(EXEC_COMMAND_TOOL_NAME)) return { metadata, env };

	return { metadata: { ...metadata, tools: `${metadata.tools},${EXEC_COMMAND_TOOL_NAME}` }, env };
}
