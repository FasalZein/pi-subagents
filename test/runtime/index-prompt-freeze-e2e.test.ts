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
// owner sessions 2026-12-01 after an index-only system update). A real Pi session with a faux
// Anthropic-messages provider loads the real extension; an index change between two prompts must
// leave the session file with one system message and reach the model as one update message.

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
] as const;

function writeAgent(agentDir: string, name: string, description: string) {
	writeFileSync(
		join(agentDir, "agents", `${name}.md`),
		`---\nname: ${name}\ndescription: ${description}\nmode: background\n---\n\n${name} body.`,
	);
}

interface ProviderRequest {
	systemPrompt: string | undefined;
	messages: Array<{ role: string; content: unknown }>;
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
	});

	it("writes no second system message and sends the same system prompt after the index changes", async () => {
		const root = createTestDir();
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		writeAgent(agentDir, "worker-a", "Do the work");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const faux = fauxProvider({ api: "anthropic-messages" });
		const requests: ProviderRequest[] = [];
		const step = (context: ProviderRequest): AssistantMessage => {
			requests.push(structuredClone({ systemPrompt: context.systemPrompt, messages: context.messages }));
			return fauxAssistantMessage("ok");
		};
		faux.setResponses(Array.from({ length: 10 }, () => step as never));
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(agentDir, "models-store.json"),
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			extensionFactories: [subagentsExtension],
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
			settingsManager: SettingsManager.inMemory({}),
			sessionManager: SessionManager.create(root, join(root, "sessions")),
		});
		await session.bindExtensions({});
		try {
			await session.prompt("first");
			await session.waitForIdle();
			// The index changes between the two prompts: an agent file is added and one removed.
			writeAgent(agentDir, "worker-b", "Review the work");
			await session.prompt("second");
			await session.waitForIdle();
			rmSync(join(agentDir, "agents", "worker-b.md"));
			await session.prompt("third");
			await session.waitForIdle();

			assert.equal(requests.length, 3);
			const lead = (request: ProviderRequest) =>
				JSON.stringify([request.systemPrompt, request.messages.filter((m) => m.role === "system")]);
			assert.match(lead(requests[0]), /worker-a: Do the work/);
			for (const request of requests.slice(1)) assert.equal(lead(request), lead(requests[0]));

			const sessionFile = session.sessionManager.getSessionFile();
			assert.ok(sessionFile);
			const entries = readFileSync(sessionFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const systems = entries.filter((entry) => entry.type === "message" && entry.message.role === "system");
			assert.equal(systems.length, 1, "Pi wrote one system message: the first request's prompt");
			const updates = entries.filter(
				(entry) => entry.type === "custom_message" && entry.customType === AGENT_INDEX_UPDATE_MESSAGE_TYPE,
			);
			assert.equal(updates.length, 2, "each change reached the session once");
			assert.match(updates[0].content, /- worker-b: Review the work/);
			assert.doesNotMatch(updates[1].content, /worker-b/);
			// The model received the first update in the second request, before the prompt.
			const second = JSON.stringify(requests[1].messages);
			assert.ok(second.includes("worker-b: Review the work"), second);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	});
});
