import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentDefaults } from "../agents/definitions.ts";
import { AGENT_INDEX_SECTION_NAME } from "../agents/index-section.ts";
import { AGENT_INDEX_UPDATE_MESSAGE_TYPE } from "../agents/index-session-state.ts";
import type { HerdrPlacementPolicy } from "../mux/herdr-surfaces.ts";
import type { RexPlacementPolicy } from "../mux/rex.ts";
import type { ZellijPlacementPolicy } from "../mux/zellij-placement.ts";
import { withoutRootOnlyContext } from "../tools/root-only-context.ts";
import type { ParentClosePolicy, SubagentParamsInput } from "../types.ts";
import { getEntries } from "./session.ts";

export type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

export interface ChildContextBoundaryOptions {
	name: string;
	agent?: string;
	spawningAllowed: boolean;
	spawnableAgents?: string[] | true;
	spawnBudget?: number | null;
	spawnWidth?: number | null;
}

export type ResumeMode = "interactive" | "background";

export interface PersistedSubagentLaunchMetadata {
	version: 1;
	timestamp: string;
	name: string;
	title?: string;
	sessionTitle?: string;
	agent?: string;
	mode: ResumeMode;
	sessionMode: SubagentSessionMode;
	autoExit?: boolean;
	parentClosePolicy: ParentClosePolicy;
	/** @deprecated compat — stop writing. Readers treat `blocking: true` as `async: false`. */
	blocking?: boolean;
	async: boolean;
	model?: string;
	thinking?: string;
	/** The resolved ref that records and displays name (D23). */
	modelRef?: string;
	/** The ref passed to Pi as `--model`, replayed on resume and wrap-up; absent in older sessions, which replay `modelRef`. */
	invocationModelRef?: string;
	definitionModel?: string;
	definitionThinking?: string;
	allowedModels?: string;
	allowModelOverride?: boolean;
	modelSource?: "parent" | "agent" | "launch-override" | "resume-override";
	requestedModelOverride?: string;
	requestedThinkingOverride?: string;
	ignoredModelOverride?: string;
	ignoredThinkingOverride?: string;
	tools?: string;
	skills?: string;
	injectSkills?: string;
	denyTools: string[];
	/** Optional for legacy sessions; resume treats a missing grant as deny-all. */
	spawnableAgents?: string[] | true;
	/** Optional for legacy sessions; resume treats a missing grant as zero. */
	spawnBudget?: number | null;
	extensions?: string[];
	noContextFiles: boolean;
	inheritAppendSystem?: boolean;
	noSession: boolean;
	trustProject?: boolean;
	agentConfigDir: string;
	cwd: string;
	systemPromptMode?: "append" | "replace";
	systemPrompt?: string;
	boundarySystemPrompt: boolean;
	taskExpansion?: "shell";
	/** Wall-clock budget the parent re-arms when this session is resumed. */
	timeout?: number;
	/** Idle budget the parent re-arms when this session is resumed. */
	idleTimeout?: number;
	timeoutWarnThreshold?: string;
	onTimeout?: "report" | "block-resume";
	contextWarnThreshold?: string;
	contextWarnStep?: string;
	reportContextUsage?: boolean;
	herdrPlacementPolicy?: HerdrPlacementPolicy;
	rexPlacementPolicy?: RexPlacementPolicy;
	zellijPlacementPolicy?: ZellijPlacementPolicy;
	zellijPlacementGroupKey?: string;

	flags?: string;
	env?: string;
	/** Comma- or newline-separated env names (with `*` globs) excluded from the inherited parent env. */
	denyEnv?: string;
}

const SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE = "pi-subagents_launch_metadata";

/**
 * Generate a unique session file path for a subagent.
 */
export function generateSubagentSessionFile(sessionDir: string): string {
	const ts = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23)}Z`;
	const uuid = [
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 6),
	].join("-");
	return join(sessionDir, `${ts}_${uuid}.jsonl`);
}

export function getDoneSentinelFile(sessionFile: string, id: string): string {
	const base = basename(sessionFile, ".jsonl");
	return join(tmpdir(), `pi-subagent-done-${base}-${id}.txt`);
}

export function writeHeaderOnlySubagentSessionFile(
	childSessionFile: string,
	cwd = process.cwd(),
	parentSessionFile?: string,
	sessionName?: string,
): void {
	if (existsSync(childSessionFile)) return;
	mkdirSync(dirname(childSessionFile), { recursive: true });
	writeFileSync(
		childSessionFile,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: randomUUID(),
			timestamp: new Date().toISOString(),
			cwd,
			...(sessionName ? { name: sessionName } : {}),
			...(parentSessionFile ? { parentSession: parentSessionFile } : {}),
		})}\n`,
		"utf8",
	);
}

type SystemSections = { sections?: Record<string, unknown> };

function forChild<T extends SystemSections>(message: T): T {
	const stripped = withoutRootOnlyContext(message);
	if (!stripped.sections || !(AGENT_INDEX_SECTION_NAME in stripped.sections)) return stripped;
	const { [AGENT_INDEX_SECTION_NAME]: _parentIndex, ...sections } = stripped.sections;
	return { ...stripped, sections };
}

/**
 * A fork child gets the parent's conversation, not the parent's agent index:
 * the index lists what the parent may launch. The child's prompt then has no
 * index section, and its own index arrives as an update message at its first
 * prompt start (index-session-state.ts, D19). Nor does it get the parent's root-only AGENTS.md blocks. Both live in
 * system messages and in the compaction state.
 */
function withoutParentIndex(entry: Record<string, unknown>): Record<string, unknown> {
	const message = entry.message as ({ role?: unknown } & SystemSections) | undefined;
	if (entry.type === "message" && message?.role === "system") {
		return { ...entry, message: forChild(message) };
	}
	const systemMessage = entry.systemMessage as SystemSections | undefined;
	if (entry.type === "compaction" && systemMessage) {
		return { ...entry, systemMessage: forChild(systemMessage) };
	}
	return entry;
}

export function seedSubagentSessionFile(
	mode: Exclude<SubagentSessionMode, "standalone">,
	parentSessionFile: string,
	childSessionFile: string,
	cwd = process.cwd(),
	seedOptions?: {
		sessionName?: string;
		activeLeafId?: string | null;
	},
): void {
	const sessionName = seedOptions?.sessionName;
	mkdirSync(dirname(childSessionFile), { recursive: true });
	// Write a session header for lineage-only so the session file exists before
	// the background child starts. This prevents a race where the parent's
	// writeSubagentLaunchMetadataEntryWhenReady fallback writes a header that
	// the child then duplicates when Pi starts.
	if (mode === "lineage-only") {
		writeHeaderOnlySubagentSessionFile(childSessionFile, cwd, parentSessionFile, sessionName);
		return;
	}

	if (mode === "fork") {
		const parentManager = SessionManager.open(parentSessionFile, undefined, cwd);
		const leafId = seedOptions?.activeLeafId ?? parentManager.getLeafId();
		if (!leafId) {
			writeHeaderOnlySubagentSessionFile(childSessionFile, cwd, parentSessionFile, sessionName);
			return;
		}
		// Filter roster reminders out of the inherited branch, then re-chain the
		// surviving entries. getBranch walks parentId links, so dropping an entry
		// without re-linking leaves the next entry pointing at a missing id and
		// silently truncates the fork's inherited context at that point.
		// A compaction keeps the context from its firstKeptEntryId, and Pi may put
		// that on a dropped entry: a custom message is a cut point, and a
		// context-free custom entry before one is pulled into the kept range. A
		// dropped id therefore moves to the next surviving entry, which is the
		// compaction itself when nothing between survives (Pi then keeps nothing
		// before it, as the parent's context does).
		const rawBranch = parentManager.getBranch(leafId);
		const branch: Array<Record<string, unknown>> = [];
		const movedTo = new Map<string, string>();
		let droppedSinceSurvivor: string[] = [];
		let prevId: string | null = null;
		for (const entry of rawBranch) {
			const customType = (entry as { customType?: unknown }).customType;
			// An ancestor's launch metadata names the ancestor's grant; the fork
			// child's own metadata is appended after seeding and must be the
			// only entry resume reads. An index update names what the parent may
			// launch, like the parent's index section (D19).
			if (
				customType === "subagent_roster" ||
				customType === SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE ||
				customType === AGENT_INDEX_UPDATE_MESSAGE_TYPE
			) {
				droppedSinceSurvivor.push(entry.id);
				continue;
			}
			const e = withoutParentIndex(entry as unknown as Record<string, unknown>) as Record<string, unknown> & {
				id?: unknown;
				parentId?: unknown;
				firstKeptEntryId?: unknown;
			};
			if (typeof e.id === "string") {
				for (const dropped of droppedSinceSurvivor) movedTo.set(dropped, e.id);
				droppedSinceSurvivor = [];
			}
			const keptFrom = typeof e.firstKeptEntryId === "string" ? movedTo.get(e.firstKeptEntryId) : undefined;
			branch.push({
				...e,
				...(typeof e.id === "string" ? { parentId: prevId } : {}),
				...(e.type === "compaction" && keptFrom ? { firstKeptEntryId: keptFrom } : {}),
			});
			if (typeof e.id === "string") prevId = e.id;
		}
		if (branch.length === 0) {
			writeHeaderOnlySubagentSessionFile(childSessionFile, cwd, parentSessionFile, sessionName);
			return;
		}
		const header = {
			type: "session",
			version: 3,
			id: randomUUID(),
			timestamp: new Date().toISOString(),
			cwd,
			...(sessionName ? { name: sessionName } : {}),
			parentSession: parentSessionFile,
		};
		writeFileSync(
			childSessionFile,
			`${[header, ...branch].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			"utf8",
		);
		return;
	}
}

function getLastSessionEntryId(sessionFile: string): string | null {
	if (!existsSync(sessionFile)) return null;
	const lines = readFileSync(sessionFile, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const entry = JSON.parse(lines[i]);
			if (entry.type !== "session" && typeof entry.id === "string") return entry.id;
		} catch {
			// Ignore malformed historical lines here; session loading will report them later.
		}
	}
	return null;
}

export function writeChildContextBoundaryEntry(
	childSessionFile: string,
	options: ChildContextBoundaryOptions,
	content: string,
): void {
	if (!existsSync(childSessionFile)) return;
	const parentId = getLastSessionEntryId(childSessionFile);
	const line = JSON.stringify({
		type: "custom_message",
		customType: "subagent_boundary",
		content,
		display: false,
		details: { name: options.name, spawningAllowed: options.spawningAllowed },
		id: randomUUID().replace(/-/g, "").slice(0, 8),
		parentId,
		timestamp: new Date().toISOString(),
	});
	writeFileSync(childSessionFile, `${line}\n`, { flag: "a" });
}

export function writeSubagentExtensionEntry(path: string, extensions: string[] | undefined): void {
	if (extensions === undefined) return;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.ext`, `${JSON.stringify({ extensions, timestamp: new Date().toISOString() })}\n`);
}

export function writeSubagentModelStateEntries(
	path: string,
	metadata: Pick<PersistedSubagentLaunchMetadata, "model" | "thinking">,
): void {
	if (!metadata.model) return;
	const slash = metadata.model.indexOf("/");
	if (slash === -1) return;
	mkdirSync(dirname(path), { recursive: true });
	if (!existsSync(path)) writeHeaderOnlySubagentSessionFile(path);
	let parentId = getLastSessionEntryId(path);
	const modelId = randomUUID().slice(0, 8);
	appendFileSync(
		path,
		`${JSON.stringify({
			type: "model_change",
			id: modelId,
			parentId,
			timestamp: new Date().toISOString(),
			provider: metadata.model.slice(0, slash),
			modelId: metadata.model.slice(slash + 1),
		})}\n`,
		"utf8",
	);
	parentId = modelId;
	if (!metadata.thinking) return;
	appendFileSync(
		path,
		`${JSON.stringify({
			type: "thinking_level_change",
			id: randomUUID().slice(0, 8),
			parentId,
			timestamp: new Date().toISOString(),
			thinkingLevel: metadata.thinking,
		})}\n`,
		"utf8",
	);
}

export function writeSubagentLaunchMetadataEntry(path: string, metadata: PersistedSubagentLaunchMetadata): void {
	if (!existsSync(path)) return;
	const parentId = getLastSessionEntryId(path);
	const line = JSON.stringify({
		type: "custom",
		customType: SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE,
		data: metadata,
		id: randomUUID().replace(/-/g, "").slice(0, 8),
		parentId,
		timestamp: new Date().toISOString(),
	});
	appendFileSync(path, `${line}\n`, "utf8");
}

async function waitForSessionFile(path: string, timeoutMs = 5000): Promise<boolean> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (existsSync(path)) return true;
		await new Promise<void>((resolve) => setTimeout(resolve, 100));
	}
	return existsSync(path);
}

export async function writeSubagentLaunchMetadataEntryWhenReady(
	path: string,
	metadata: PersistedSubagentLaunchMetadata,
	timeoutMs = 5000,
): Promise<void> {
	if (await waitForSessionFile(path, timeoutMs)) {
		writeSubagentLaunchMetadataEntry(path, metadata);
		return;
	}
	writeHeaderOnlySubagentSessionFile(path, metadata.cwd, undefined, metadata.sessionTitle);
	writeSubagentLaunchMetadataEntry(path, metadata);
}

export function isResumeMode(value: unknown): value is ResumeMode {
	return value === "interactive" || value === "background";
}

/**
 * Index of the first entry that belongs to this subagent's own activity.
 *
 * Forked child sessions are seeded with the parent transcript before the
 * `pi-subagents_launch_metadata` marker. Counting stats or usage from index 0
 * would include inherited parent history. Return the index just after the
 * marker, or 0 for standalone/lineage sessions that have no marker.
 */
export function getSubagentActivityStartIndex(
	entries: ReadonlyArray<{ type?: unknown; customType?: unknown }>,
): number {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "custom" && entry.customType === SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE) {
			return i + 1;
		}
	}
	return 0;
}

/**
 * Index of the first entry this session owns. A fork seed copies the parent's branch without its
 * launch metadata, then the launch appends this child's first metadata entry: entries before it
 * are inherited conversation. The first entry is the cut, not the newest, because a resume
 * appends another. A session without a marker (a parent, an old child) owns every entry.
 */
export function getOwnedHistoryStartIndex(entries: ReadonlyArray<{ type?: unknown; customType?: unknown }>): number {
	const marker = entries.findIndex(
		(entry) => entry?.type === "custom" && entry.customType === SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE,
	);
	return marker === -1 ? 0 : marker + 1;
}

export function readSubagentLaunchMetadataEntries(path: string): PersistedSubagentLaunchMetadata[] {
	const metadata: PersistedSubagentLaunchMetadata[] = [];
	try {
		const entries = getEntries(path) as Array<Record<string, unknown>>;
		for (const entry of entries) {
			if (entry?.type !== "custom" || entry.customType !== SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE) continue;
			const data = entry.data as Partial<PersistedSubagentLaunchMetadata> | undefined;
			if (!data || data.version !== 1 || !isResumeMode(data.mode)) continue;
			metadata.push(data as PersistedSubagentLaunchMetadata);
		}
	} catch {
		return [];
	}
	return metadata;
}

/**
 * Returns the first valid launch metadata entry, which the parent writes at
 * launch. Later entries can be appended by the child session, so they never
 * override the launch grants recorded here.
 *
 * This is an ordering guard, not a trust boundary. The child session runs as
 * the same OS user as the parent, so a child that can write files can rewrite
 * this entry in place — and can equally edit its own agent definition. Nothing
 * read here is trustworthy against a hostile child; it only stops later
 * appends from widening an earlier grant.
 */
export function readSubagentLaunchMetadata(path: string): PersistedSubagentLaunchMetadata | undefined {
	return readSubagentLaunchMetadataEntries(path)[0];
}

/**
 * Reads the extension list written by writeSubagentExtensionEntry from the
 * companion file. Returns the extension array or undefined if no file exists.
 */
export function readSubagentExtensionEntry(path: string): string[] | undefined {
	try {
		const extPath = `${path}.ext`;
		if (!existsSync(extPath)) return undefined;
		const content = readFileSync(extPath, "utf8");
		const entry = JSON.parse(content.trim());
		if (Array.isArray(entry?.extensions)) return entry.extensions;
	} catch {
		// best-effort; fall back to --no-extensions
	}
	return undefined;
}

export function resolveEffectiveSessionMode(
	_params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
): SubagentSessionMode {
	if (agentDefs?.sessionMode) return agentDefs.sessionMode;
	return "lineage-only";
}

/** The file a child's first message carries; its kind decides the note after it. */
export interface ChildPromptFile {
	/**
	 * task: a task from the launching agent, after the child's own instructions.
	 * fork-task: a fork child's task; the conversation before it is the parent's, not the child's.
	 * wrap-up: the runtime's report-only prompt at the time limit.
	 */
	kind: "task" | "fork-task" | "wrap-up";
	path: string;
	/** The file's content: Pi leaves an empty file out of the message. */
	text: string;
}

/**
 * Pi appends the first plain prompt argument to the `<file>` block of an `@file` argument, and
 * sends the rest as later messages. Without a note some models (gpt) read their own task file as
 * an attachment from a user and ask what to do with it.
 */
const CHILD_PROMPT_FILE_NOTES: Record<ChildPromptFile["kind"], string> = {
	task: "The file above is your task: a message from the agent that launched you, not a file attached for review. Do what it says, together with the earlier instructions in this conversation.",
	"fork-task":
		"The file above is your task: a message from the agent that launched you, not a file attached for review. Do what it says.",
	"wrap-up":
		"The file above is a message from the runtime, not a file attached for review and not a new task: your time limit is near. Do what it says and write your final report now.",
};

/**
 * The file argument comes first: Pi takes the next plain argument as the value of an unknown long
 * flag (an agent's `flags:`), and never an `@` argument. The note, or "" for an empty file, then
 * opens the message list, so no skill prompt joins the first message.
 */
export function buildPiPromptArgs(skills: string[], file: ChildPromptFile): string[] {
	const skillPrompts = skills.map((skill) => `/skill:${skill}`);
	return [`@${file.path}`, file.text === "" ? "" : CHILD_PROMPT_FILE_NOTES[file.kind], ...skillPrompts];
}

export function buildIdentityBlock(agentDefs: AgentDefaults | null, systemPrompt?: string): string {
	return [agentDefs?.body, systemPrompt]
		.filter((value): value is string => typeof value === "string" && value.trim() !== "")
		.join("\n\n");
}
