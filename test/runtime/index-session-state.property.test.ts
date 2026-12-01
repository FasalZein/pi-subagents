import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { AGENT_INDEX_UPDATE_MESSAGE_TYPE } from "../../src/agents/index-session-state.ts";
import { seedSubagentSessionFile } from "../../src/session/session-files.ts";
import subagentsExtension from "../../src/subagents.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	mkdirSync,
	resetSubagentStateForTest,
} from "../support/index.ts";

// Contract (README "Agent index", spec D19 as amended 2026-12-01, src/agents/index-session-state.ts):
// the index section is frozen after a branch's first request; a later index change reaches the
// model as one update message, and a fork child gets the parent's context without the index.
// Property list: closure review of b3e313b (~/.pi/artifacts/review/pi-subagents-23629b4.md,
// "no property test"), written by the reviewer from the code and the contract:
// (1) after each prompt start the last index the model sees equals the current index; (2) an update
// is written exactly when those differ; (3) the system prompt never changes after the first request;
// (4) a fork child's context equals the parent's without the index messages. The oracle for (1),
// (2) and (4) is Pi's own context projection (SessionManager.buildSessionContext), not the replay
// under test. Each case is a real Pi session with a faux Anthropic-messages provider; compactions
// go through Pi's compact() with an extension-chosen firstKeptEntryId (any entry after the previous
// compaction, or none: "keep nothing").

const CASES = { testCases: 100 };
const AGENTS = ["alpha", "beta", "gamma"] as const;
type Agent = (typeof AGENTS)[number];
type Op = { kind: "agents"; agents: Agent[] } | { kind: "prompt" } | { kind: "compact"; keep: number | "none" };

const agentSets = gs
	.composite((tc) => AGENTS.filter((_agent, i) => tc.draw(gs.booleans(), `has ${AGENTS[i]}`)))
	.map((agents): Agent[] => agents);
const ops = gs.oneOf(
	agentSets.map((agents): Op => ({ kind: "agents", agents })),
	gs.just<Op>({ kind: "prompt" }),
	gs.composite(
		(tc): Op => ({
			kind: "compact",
			// -1: keep nothing; otherwise an index into the entries after the previous compaction.
			keep: ((n: number) => (n < 0 ? "none" : n))(tc.draw(gs.integers({ minValue: -1, maxValue: 30 }))),
		}),
	),
);

type ContextMessage = { role: string; customType?: string; details?: unknown; sections?: Record<string, unknown> };

/** The index the model sees in Pi's context: the latest update message, else the prompt's section. */
function visibleIndex(messages: readonly unknown[]): string | undefined {
	let known: string | undefined;
	for (const raw of messages) {
		const message = raw as ContextMessage;
		if (message.role === "system" && message.sections && "index" in message.sections) {
			const stored = message.sections.index;
			known = typeof stored === "string" ? stored.replace(/^<index>\n/, "").replace(/\n<\/index>$/, "") : undefined;
		}
		if (message.role === "custom" && message.customType === AGENT_INDEX_UPDATE_MESSAGE_TYPE) {
			const section = (message.details as { section: string | null }).section;
			known = section ?? undefined;
		}
	}
	return known;
}

/**
 * The system prompt a request carries, as Pi replays it: the forced prompt, the sections after every
 * system message (later ones replace by name, null removes) and the declared tools. A compaction
 * re-declares the same prompt in a new system message with its own timestamp; that is not a change.
 */
function promptState(context: { systemPrompt?: string; messages: Array<{ role: string }> }): string {
	const sections: Record<string, unknown> = {};
	const tools = new Map<string, string>();
	for (const raw of context.messages) {
		const message = raw as { role: string; content?: unknown; sections?: Record<string, unknown> } & {
			toolsAdded?: Array<{ name: string }>;
			toolsRemoved?: Array<{ name: string }>;
		};
		if (message.role !== "system") continue;
		if (message.content) sections[""] = message.content;
		for (const [name, text] of Object.entries(message.sections ?? {}))
			if (text === null) delete sections[name];
			else sections[name] = text;
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, JSON.stringify(tool));
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
	}
	return JSON.stringify([context.systemPrompt, Object.entries(sections).sort(), [...tools].sort()]);
}

/** The agents an index lists, by its agent lines. */
function listedAgents(index: string | undefined): string[] {
	return (index ?? "")
		.split("\n")
		.flatMap((line) => /^- ([a-z]+): /.exec(line)?.[1] ?? [])
		.sort();
}

/** What the fork seed leaves out: index update messages and the index section of system messages. */
function withoutIndexMessages(messages: readonly unknown[]): unknown[] {
	return messages.flatMap((raw) => {
		const message = raw as ContextMessage;
		if (message.role === "custom" && message.customType === AGENT_INDEX_UPDATE_MESSAGE_TYPE) return [];
		if (message.role !== "system" || !message.sections || !("index" in message.sections)) return [message];
		const { index: _index, ...sections } = message.sections;
		return [{ ...message, sections }];
	});
}

async function openCase(agentDir: string, root: string) {
	const faux = fauxProvider({ api: "anthropic-messages" });
	const leads: string[] = [];
	const step = (context: { systemPrompt?: string; messages: Array<{ role: string }> }): AssistantMessage => {
		leads.push(promptState(context));
		return fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 40 }, () => step as never));
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(agentDir, "models-store.json"),
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const keep: { next: string | null } = { next: null };
	const compactor: ExtensionFactory = (pi) => {
		pi.on("session_before_compact", () => ({
			compaction: { summary: "summary", firstKeptEntryId: keep.next as string, tokensBefore: 1 },
		}));
	};
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		extensionFactories: [subagentsExtension, compactor],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: root,
		agentDir,
		modelRuntime,
		model: faux.getModel(),
		resourceLoader,
		// keepRecentTokens 1: Pi always finds something to summarize; the hook picks what is kept.
		settingsManager: SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } } as never),
		sessionManager: SessionManager.create(root, join(root, "sessions")),
	});
	await session.bindExtensions({});
	return { session, leads, keep };
}

describe("agent index state over a session (property, real Pi)", () => {
	const saved = process.env.PI_CODING_AGENT_DIR;
	afterEach(() => {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
		resetSubagentStateForTest();
	});

	it("P1-P4: the model sees the current index, updates only on a difference, a frozen prompt, a fork without the index", async () =>
		hegel.testAsync(async (tc) => {
			const steps = tc.draw(gs.arrays(ops, { maxSize: 8 }), "ops");
			const fork = tc.draw(gs.booleans(), "fork");
			const root = createTestDir();
			const agentDir = join(root, "agent");
			mkdirSync(join(agentDir, "agents"), { recursive: true });
			process.env.PI_CODING_AGENT_DIR = agentDir;
			let current: Agent[] = [];
			const setAgents = (agents: readonly Agent[]) => {
				for (const agent of AGENTS) {
					const file = join(agentDir, "agents", `${agent}.md`);
					if (agents.includes(agent))
						writeFileSync(file, `---\nname: ${agent}\ndescription: Agent ${agent}\nmode: background\n---\n\nbody`);
					else rmSync(file, { force: true });
				}
				current = [...agents];
			};
			setAgents(["alpha"]);
			const { session, leads, keep } = await openCase(agentDir, root);
			const manager = session.sessionManager;
			const updateCount = () =>
				manager
					.getBranch()
					.filter((e) => e.type === "custom_message" && e.customType === AGENT_INDEX_UPDATE_MESSAGE_TYPE).length;
			const prompt = async () => {
				const before = visibleIndex(manager.buildSessionContext().messages);
				const updatesBefore = updateCount();
				await session.prompt("go");
				await session.waitForIdle();
				const after = visibleIndex(manager.buildSessionContext().messages);
				// P1: the last index the model sees is the current one.
				assert.deepEqual(listedAgents(after), [...current].sort(), `visible: ${after}`);
				assert.equal(after === undefined, current.length === 0);
				// P2: an update is written exactly when the visible index differed from the current one.
				const written = updateCount() - updatesBefore;
				assert.equal(written, leads.length > 1 && before !== after ? 1 : 0, `before: ${before}\nafter: ${after}`);
				// P3: the system prompt of every request is the first request's.
				assert.equal(leads.at(-1), leads[0]);
			};
			try {
				await prompt();
				for (const step of steps) {
					if (step.kind === "agents") setAgents(step.agents);
					else if (step.kind === "prompt") await prompt();
					else {
						const branch = manager.getBranch();
						const last = branch.findLastIndex((e) => e.type === "compaction");
						const candidates = branch.slice(last + 1).map((e) => e.id);
						keep.next = step.keep === "none" ? null : (candidates[step.keep % candidates.length] ?? null);
						try {
							await session.compact();
						} catch (error) {
							// Pi refuses a compaction right after another or with nothing to summarize.
							if (!/Already compacted|Nothing to compact/.test(String(error))) throw error;
						}
					}
				}
				const file = manager.getSessionFile() ?? assert.fail("no session file");
				const systems = readFileSync(file, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
					.filter((e) => e.type === "message" && e.message.role === "system");
				assert.equal(systems.length, 1, "P3: Pi wrote one system message");
				if (fork) {
					// P4: the child's context is the parent's without the index messages.
					const child = join(root, "child.jsonl");
					seedSubagentSessionFile("fork", file, child, root);
					assert.deepEqual(
						SessionManager.open(child).buildSessionContext().messages,
						withoutIndexMessages(manager.buildSessionContext().messages),
					);
				}
			} finally {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
		}, CASES));
});
