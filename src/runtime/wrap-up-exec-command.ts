import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { execCommandOptedIn, normalizeToolMode } from "../tools/policy.ts";
import { toolEntryMatches } from "../tools/tool-name-pattern.ts";
import { EXEC_COMMAND_TOOL_NAME, PI_SUBAGENT_EXEC_COMMAND, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";

type ExecCommandLaunch = Pick<StoredSubagentLaunchMetadata, "tools" | "denyTools" | "spawnBudget">;

function deniedEntries(env: Record<string, string | undefined>) {
	return (env.PI_DENY_TOOLS ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

// WARNING: a launch or resume that cannot spawn denies the spawning tools by exact name (childHelperOwnsSessionBash relies on it too); a run that can spawn has exec_command from pi-subagents itself.
export function runHadExecCommand(env: Record<string, string | undefined>) {
	const denied = deniedEntries(env);

	if (denied.some((entry) => toolEntryMatches(entry, EXEC_COMMAND_TOOL_NAME))) return false;

	if (env[PI_SUBAGENT_EXEC_COMMAND] === "1") return true;

	return !denied.includes(SUBAGENT_TOOL_NAME);
}

function launchHadExecCommand(metadata: ExecCommandLaunch) {
	const denied = metadata.denyTools ?? [];

	if (denied.some((entry) => toolEntryMatches(entry, EXEC_COMMAND_TOOL_NAME))) return false;

	const spawned =
		metadata.spawnBudget !== undefined &&
		metadata.spawnBudget !== null &&
		!denied.some((entry) => toolEntryMatches(entry, SUBAGENT_TOOL_NAME));

	return spawned || execCommandOptedIn(metadata.tools, denied);
}

function withExecCommandLast(args: readonly string[]) {
	const at = args.indexOf("--tools");
	const value = at === -1 ? undefined : args[at + 1];

	if (value === undefined) return [...args];

	const names = value.split(",").filter((name) => name !== "");

	if (names.includes(EXEC_COMMAND_TOOL_NAME)) return [...args];

	return args.map((arg, index) => (index === at + 1 ? [...names, EXEC_COMMAND_TOOL_NAME].join(",") : arg));
}

// WARNING: the wrap-up run loads only the child helper; it keeps exec_command registered, last in a tool allowlist as at launch, when the run it replaces had it, because a tool missing from the request rewrites the whole prompt cache. timeout-reminders.ts blocks every call there.
export function wrapUpExecCommandLaunch(
	metadata: ExecCommandLaunch,
	runHad: boolean | undefined,
	parityArgs: readonly string[],
) {
	const had = runHad ?? launchHadExecCommand(metadata);

	if (!had) return { args: [...parityArgs], env: { [PI_SUBAGENT_EXEC_COMMAND]: "" } };

	const env = { [PI_SUBAGENT_EXEC_COMMAND]: "1" };

	if (normalizeToolMode(metadata.tools) !== "list") return { args: [...parityArgs], env };

	return { args: withExecCommandLast(parityArgs), env };
}
