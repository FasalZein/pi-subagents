import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { AGENT_INDEX_UPDATE_MESSAGE_TYPE } from "../../src/agents/index-session-state.ts";
import { shouldUseBackgroundLaunch } from "../../src/launch/policy.ts";
import { forgetMuxDetectionForTest } from "../../src/mux/core.ts";
import { seedSubagentSessionFile } from "../../src/session/session-files.ts";
import subagentsExtension from "../../src/subagents.ts";
import {
	afterEach,
	assert,
	beforeEach,
	createTestDir,
	describe,
	it,
	mkdirSync,
	resetSubagentStateForTest,
} from "../support/index.ts";

// Anthropic binds each thinking signature to the exact system prompt it was made on: a prompt
// that changes mid-session drops every earlier thinking block (prefix_binding_mismatch, seen in
// owner sessions 2026-12-01 after an index-only system update). Real Pi sessions with a faux
// Anthropic-messages provider load the real extension: an index change must leave the session
// file with one system message and reach the model as one update message, and the model must
// end up told the current index after a compaction, a resume and in a fork child.

const ENV_KEYS = [
	"PI_CODING_AGENT_DIR",
	"PI_DENY_TOOLS",
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_SURFACE",
	"PI_SUBAGENT_SPAWNABLE",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
	"PI_SUBAGENT_APPEND_SYSTEM_PROMPT",
	"PI_SUBAGENT_SKILL_VISIBILITY",
	"PI_SUBAGENT_MUX",
	"TMUX",
] as const;

interface ProviderRequest {
	systemPrompt: string | undefined;
	messages: Array<{ role: string; content: unknown }>;
}

/** A session file entry; the tests read only fields that Pi's session format defines. */
type Entry = { id?: string; type: string; customType?: string; message?: { role: string } };
/** A subagent-index-update entry: Pi stores the message content and details as sent. */
type UpdateEntry = Entry & { id: string; content: string; details: { section: string | null } };

/** An agent root with its agents folder; PI_CODING_AGENT_DIR points at it. */
function agentRoot() {
	const root = createTestDir();
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return {
		root,
		agentDir,
		writeAgent(name: string, description: string, frontmatter = "mode: background") {
			writeFileSync(
				join(agentDir, "agents", `${name}.md`),
				`---\nname: ${name}\ndescription: ${description}\n${frontmatter}\n---\n\n${name} body.`,
			);
		},
		removeAgent(name: string) {
			rmSync(join(agentDir, "agents", `${name}.md`));
		},
	};
}

/** A real Pi session on the faux provider; requests made by a compaction are not recorded. */
async function openSession(
	home: ReturnType<typeof agentRoot>,
	options: { sessionFile?: string; ui?: boolean; keepRecentTokens?: number } = {},
) {
	const faux = fauxProvider({ api: "anthropic-messages" });
	const requests: ProviderRequest[] = [];
	let compacting = false;
	const step = (context: ProviderRequest): AssistantMessage => {
		if (!compacting) requests.push(structuredClone({ systemPrompt: context.systemPrompt, messages: context.messages }));
		return fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 20 }, () => step as never));
	const modelRuntime = await ModelRuntime.create({
		authPath: join(home.agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(home.agentDir, "models-store.json"),
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const resourceLoader = new DefaultResourceLoader({
		cwd: home.root,
		agentDir: home.agentDir,
		extensionFactories: [subagentsExtension],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: home.root,
		agentDir: home.agentDir,
		modelRuntime,
		model: faux.getModel(),
		resourceLoader,
		settingsManager: SettingsManager.inMemory(
			options.keepRecentTokens === undefined
				? {}
				: ({ compaction: { keepRecentTokens: options.keepRecentTokens } } as never),
		),
		sessionManager: options.sessionFile
			? SessionManager.open(options.sessionFile)
			: SessionManager.create(home.root, join(home.root, "sessions")),
	});
	// Pi spreads the UI context, so a method the extension calls (notify) must be an own key.
	const ui = new Proxy({ notify() {} }, { get: () => () => undefined });
	await session.bindExtensions(options.ui ? { uiContext: ui as never } : {});
	const file = () => session.sessionManager.getSessionFile() ?? assert.fail("no session file");
	return {
		session,
		requests,
		file,
		async prompt(text: string) {
			await session.prompt(text);
			await session.waitForIdle();
		},
		async compact() {
			compacting = true;
			try {
				return await session.compact();
			} finally {
				compacting = false;
			}
		},
		entries(): Entry[] {
			return readFileSync(file(), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
		},
		async dispose() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		},
	};
}

type OpenSession = Awaited<ReturnType<typeof openSession>>;

/** The system prompt and system messages of one request: what Anthropic binds thinking to. */
function lead(request: ProviderRequest): string {
	return JSON.stringify([request.systemPrompt, request.messages.filter((m) => m.role === "system")]);
}

function systemMessages(open: OpenSession): Entry[] {
	return open.entries().filter((entry) => entry.type === "message" && entry.message?.role === "system");
}

function updates(open: OpenSession): UpdateEntry[] {
	return open
		.entries()
		.filter(
			(entry): entry is UpdateEntry =>
				entry.type === "custom_message" && entry.customType === AGENT_INDEX_UPDATE_MESSAGE_TYPE,
		);
}

/**
 * A context without what the fork seed leaves out: index update messages and the index section
 * of system messages (session-files.ts withoutParentIndex).
 */
function withoutIndexMessages(messages: readonly unknown[]): unknown[] {
	return messages.flatMap((raw) => {
		const message = raw as { role: string; customType?: string; sections?: Record<string, unknown> };
		if (message.role === "custom" && message.customType === AGENT_INDEX_UPDATE_MESSAGE_TYPE) return [];
		if (message.role !== "system" || !message.sections || !("index" in message.sections)) return [message];
		const { index: _index, ...sections } = message.sections;
		return [{ ...message, sections }];
	});
}

describe("agent index across a session (real Pi session)", () => {
	const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
	beforeEach(() => {
		for (const key of ENV_KEYS) delete process.env[key];
	});
	afterEach(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		resetSubagentStateForTest();
		forgetMuxDetectionForTest();
	});

	it("writes no second system message and sends the same system prompt after agent files change", async () => {
		const home = agentRoot();
		home.writeAgent("worker-a", "Do the work");
		const open = await openSession(home);
		try {
			await open.prompt("first");
			home.writeAgent("worker-b", "Review the work");
			await open.prompt("second");
			// No agent may be launched any more: the prompt still stays, and the model is told.
			home.removeAgent("worker-a");
			home.removeAgent("worker-b");
			await open.prompt("third");
			home.writeAgent("worker-a", "Do the work");
			await open.prompt("fourth");

			assert.equal(open.requests.length, 4);
			assert.match(lead(open.requests[0]), /worker-a: Do the work/);
			for (const request of open.requests.slice(1)) assert.equal(lead(request), lead(open.requests[0]));
			assert.equal(systemMessages(open).length, 1, "Pi wrote one system message: the first request's prompt");
			const sent = updates(open);
			assert.equal(sent.length, 3, "each change reached the session once");
			assert.match(sent[0].content, /- worker-b: Review the work/);
			assert.equal(sent[1].details.section, null);
			assert.doesNotMatch(sent[2].content, /worker-b/);
			// The model received the first update in the second request.
			assert.ok(JSON.stringify(open.requests[1].messages).includes("worker-b: Review the work"));
		} finally {
			await open.dispose();
		}
	});

	it("keeps the prompt when the launch policy changes, tells the model once, and repeats nothing after a resume", async () => {
		// The forced backend is unavailable without TMUX (src/mux/tmux.ts): the first launch detects no multiplexer.
		process.env.PI_SUBAGENT_MUX = "tmux";
		const home = agentRoot();
		home.writeAgent("design", "Design the change", "mode: interactive\nauto-exit: false");
		const open = await openSession(home, { ui: true });
		let file: string;
		try {
			await open.prompt("first");
			assert.match(lead(open.requests[0]), /design: Design the change \[pane\] \[manual\]/);
			assert.match(lead(open.requests[0]), /\[pane\] and \[manual\] need a multiplexer/);
			shouldUseBackgroundLaunch({ agent: "design" } as never, { mode: "interactive" } as never, true);
			await open.prompt("second");
			await open.prompt("third");
			assert.equal(lead(open.requests[1]), lead(open.requests[0]));
			assert.equal(lead(open.requests[2]), lead(open.requests[0]));
			const sent = updates(open);
			assert.equal(sent.length, 1, "the change reaches the model as one message");
			assert.match(sent[0].content, /\n- design: Design the change\n/);
			assert.doesNotMatch(sent[0].content, /\[pane\]|\[manual\]/);
			file = open.file();
		} finally {
			await open.dispose();
		}
		// A new extension instance on the same session file reads the state from the branch.
		const resumed = await openSession(home, { sessionFile: file, ui: true });
		try {
			await resumed.prompt("fourth");
			assert.equal(systemMessages(resumed).length, 1);
			assert.equal(updates(resumed).length, 1, "the resume sent no update again");
			assert.equal(lead(resumed.requests[0]), lead(open.requests[0]));
		} finally {
			await resumed.dispose();
		}
	});

	// Pi keeps the entries from firstKeptEntryId in the context after a compaction, so a kept
	// update message is still what the model knows (review P1 of 23629b4).
	// keepRecentTokens: small enough that the compaction summarizes the first turn, large enough
	// that it keeps the latest update message (the "no helper" update is shorter), or, for
	// "summarized", too small to keep it. Asserted below.
	const compactionCases = [
		["duplicate", 50],
		["stale", 50],
		["silent", 20],
		["summarized", 1],
	] as const;
	for (const [scenario, keepRecentTokens] of compactionCases)
		it(`tells the model the current index after a compaction around an update message (${scenario})`, async () => {
			const home = agentRoot();
			home.writeAgent("worker-a", "Do the work");
			const open = await openSession(home, { keepRecentTokens });
			try {
				await open.prompt("first");
				if (scenario === "silent") home.removeAgent("worker-a");
				else home.writeAgent("worker-b", "Review the work");
				await open.prompt("second");
				const [kept] = updates(open);
				assert.ok(kept, "the change reached the model");
				const compaction = await open.compact();
				const ids = open.entries().map((entry) => entry.id);
				assert.equal(
					ids.indexOf(compaction.firstKeptEntryId) <= ids.indexOf(kept.id),
					scenario !== "summarized",
					"the compaction kept the update message unless the case summarizes it",
				);
				if (scenario === "stale") home.removeAgent("worker-b");
				if (scenario === "silent") home.writeAgent("worker-a", "Do the work");
				await open.prompt("third");
				const after = updates(open).slice(1);
				const last = JSON.stringify(open.requests.at(-1)?.messages);
				assert.equal(systemMessages(open).length, 1);
				if (scenario === "summarized") {
					// Only the summary remains of the update: the compacted prompt is the baseline again.
					assert.equal(after.length, 1, "the summarized update is sent again");
					assert.match(after[0].content, /- worker-b: Review the work/);
				} else if (scenario === "duplicate") {
					assert.equal(after.length, 0, "the kept update is not sent again");
					assert.ok(last.includes("worker-b: Review the work"), "the kept update still reaches the model");
				} else {
					assert.equal(after.length, 1, "the model is told the index changed back");
					assert.match(after[0].content, /- worker-a: Do the work/);
					assert.doesNotMatch(after[0].content, /worker-b/);
					assert.ok(last.includes(JSON.stringify(after[0].content).slice(1, -1)), "the update reaches the model");
				}
			} finally {
				await open.dispose();
			}
		});

	// A compaction may keep from an update message (Pi's cut point accepts a custom message), and
	// the fork seed drops update messages: the child must still keep the parent's kept range
	// (closure review P1 of b3e313b).
	it("keeps the parent's kept range in a fork child when the compaction keeps from an update message", async () => {
		const home = agentRoot();
		home.writeAgent("worker-a", "Do the work");
		const parent = await openSession(home, { keepRecentTokens: 50 });
		let parentFile: string;
		let parentContext: unknown[];
		try {
			await parent.prompt("first");
			home.writeAgent("worker-b", "Review the work");
			await parent.prompt("second");
			const [update] = updates(parent);
			assert.ok(update);
			const compaction = await parent.compact();
			assert.equal(compaction.firstKeptEntryId, update.id, "the kept range starts on the update message");
			parentContext = parent.session.sessionManager.buildSessionContext().messages;
			parentFile = parent.file();
		} finally {
			await parent.dispose();
		}
		const childFile = join(home.root, "child.jsonl");
		seedSubagentSessionFile("fork", parentFile, childFile, home.root);
		const childContext = SessionManager.open(childFile).buildSessionContext().messages;
		const keptReply = parentContext.find((message) => (message as { role: string }).role === "assistant");
		assert.ok(keptReply, "the parent keeps an assistant reply");
		assert.ok(
			childContext.some((message) => JSON.stringify(message) === JSON.stringify(keptReply)),
			"the child keeps the parent's kept assistant reply",
		);
		assert.deepEqual(childContext, withoutIndexMessages(parentContext));
	});

	it("gives a fork child its own index as a message that holds without an index section in its prompt", async () => {
		const home = agentRoot();
		home.writeAgent("worker-a", "Do the work");
		const parent = await openSession(home);
		let parentFile: string;
		try {
			await parent.prompt("first");
			parentFile = parent.file();
		} finally {
			await parent.dispose();
		}
		resetSubagentStateForTest();
		const childFile = join(home.root, "child.jsonl");
		seedSubagentSessionFile("fork", parentFile, childFile, home.root);
		process.env.PI_SUBAGENT_AGENT = "coordinator";
		process.env.PI_SUBAGENT_SPAWNABLE = "true";
		const child = await openSession(home, { sessionFile: childFile });
		try {
			await child.prompt("child task");
			const [request] = child.requests;
			assert.doesNotMatch(lead(request), /<index>/, "the child's prompt has no index section");
			assert.equal(systemMessages(child).length, 1, "the child's first prompt writes no system update");
			const sent = updates(child);
			assert.equal(sent.length, 1);
			assert.match(sent[0].content, /- worker-a: Do the work/);
			// The wording must hold for a prompt that has no index section.
			assert.doesNotMatch(sent[0].content, /section of the system prompt/);
			assert.ok(JSON.stringify(request.messages).includes("worker-a: Do the work"));
		} finally {
			await child.dispose();
		}
	});
});
