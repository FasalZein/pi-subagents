import { AGENT_INDEX_SECTION_NAME, renderAgentIndexRequestText } from "./index-section.ts";

/**
 * The custom type of the message that tells the model about an index change.
 * Its details hold the new section (null: no agent may be launched now).
 */
export const AGENT_INDEX_UPDATE_MESSAGE_TYPE = "subagent-index-update";

/**
 * What the model of this branch has seen of the index. Anthropic binds each
 * thinking signature to the exact system prompt it was made on, so a prompt
 * that changes mid-session drops every earlier thinking block
 * (prefix_binding_mismatch) and rebuilds the prompt cache. The index section
 * is therefore written once, with the first system prompt of the branch, and
 * a later change goes in as a message.
 */
type IndexBranchState =
	/** No system prompt was sent on this branch: the next request declares it. */
	| { kind: "unsent" }
	| {
			kind: "sent";
			/** The index section of the sent prompt, untagged; undefined when it has none. */
			promptSection: string | undefined;
			/** The index the model knows now: the prompt's, or that of the latest update message. */
			known: string | undefined;
	  };

interface IndexUpdateDetails {
	section: string | null;
}

/** The index section text of a stored section value, which Pi wraps in its tag. */
function untagStoredSection(stored: string): string {
	const open = `<${AGENT_INDEX_SECTION_NAME}>\n`;
	const close = `\n</${AGENT_INDEX_SECTION_NAME}>`;
	if (!stored.startsWith(open) || !stored.endsWith(close))
		throw new Error(
			`Read agent index from session: stored section is not wrapped in <${AGENT_INDEX_SECTION_NAME}>: ${stored.slice(0, 80)}`,
		);
	return stored.slice(open.length, stored.length - close.length);
}

function sectionOf(sections: Record<string, unknown>): string | undefined {
	const stored = sections[AGENT_INDEX_SECTION_NAME];
	return typeof stored === "string" ? untagStoredSection(stored) : undefined;
}

function isUpdateDetails(value: unknown): value is IndexUpdateDetails {
	const section = (value as { section?: unknown } | undefined)?.section;
	return typeof section === "string" || section === null;
}

/**
 * Replay the branch in order: the system messages Pi writes (the first
 * declares the prompt, later ones patch sections by name, null removes one),
 * a compaction's full prompt state, and this extension's update messages.
 */
export function readIndexBranchState(entries: readonly unknown[]): IndexBranchState {
	let state: IndexBranchState = { kind: "unsent" };
	for (const raw of entries) {
		const entry = raw as Record<string, unknown>;
		const message = entry.message as { role?: unknown; sections?: Record<string, unknown> } | undefined;
		if (entry.type === "message" && message?.role === "system") {
			const sections = message.sections ?? {};
			if (state.kind === "unsent" || AGENT_INDEX_SECTION_NAME in sections) {
				const promptSection = sectionOf(sections);
				state = { kind: "sent", promptSection, known: promptSection };
			}
			continue;
		}
		const systemMessage = entry.systemMessage as { sections?: Record<string, unknown> } | undefined;
		if (entry.type === "compaction" && systemMessage) {
			// The compaction holds the whole prompt state; earlier update messages are summarized away.
			const promptSection = sectionOf(systemMessage.sections ?? {});
			state = { kind: "sent", promptSection, known: promptSection };
			continue;
		}
		if (
			state.kind === "sent" &&
			entry.type === "custom_message" &&
			entry.customType === AGENT_INDEX_UPDATE_MESSAGE_TYPE &&
			isUpdateDetails(entry.details)
		)
			state = { ...state, known: entry.details.section ?? undefined };
	}
	return state;
}

interface IndexUpdateMessage {
	customType: typeof AGENT_INDEX_UPDATE_MESSAGE_TYPE;
	content: string;
	display: false;
	details: IndexUpdateDetails;
}

/** The message that tells the model the index it should use from now on. */
function renderIndexUpdateMessage(section: string | undefined): IndexUpdateMessage {
	const content =
		section === undefined
			? `The agent index changed: this session may launch no helper now. Ignore the <${AGENT_INDEX_SECTION_NAME}> section of the system prompt.`
			: `The agent index changed. Use this index instead of the <${AGENT_INDEX_SECTION_NAME}> section of the system prompt:\n${renderAgentIndexRequestText(section)}`;
	return {
		customType: AGENT_INDEX_UPDATE_MESSAGE_TYPE,
		content,
		display: false,
		details: { section: section ?? null },
	};
}

/**
 * The index section to write into this request's prompt, and the message for
 * a change the model has not seen. The first request writes the current
 * index; every later one writes the section the branch's prompt already holds,
 * so Pi finds nothing to patch.
 */
export function planIndexPrompt(
	state: IndexBranchState,
	current: string | undefined,
): { section: string | undefined; update: IndexUpdateMessage | undefined } {
	if (state.kind === "unsent") return { section: current, update: undefined };
	return {
		section: state.promptSection,
		update: current === state.known ? undefined : renderIndexUpdateMessage(current),
	};
}
