import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { getSessionResultsDir } from "../../src/artifact-storage.ts";
import { registerDeliveryQueue } from "../../src/runtime/delivery-queue.ts";
import { ResultStore } from "../../src/runtime/result-files.ts";
import { publishedResultFields, publishRunResult, type WatchedEnd } from "../../src/runtime/run-result.ts";
import { wireSubagentSteerBack } from "../../src/runtime/running-registry.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/tools/subagent-tools.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import {
	assert,
	createTestDir,
	describe,
	getLaunchedSubagentResultForTest,
	it,
	resetSubagentStateForTest,
	setRunningSubagentForTest,
} from "../support/index.ts";
import { sessionHeader, toolCall, toolResult, user } from "../support/result-fixtures.ts";

// Owner decision 2026-11-27: pi-subagents rewrites no provider request. A change to an already-sent
// message fails the prefix check of every later thinking block on current Claude models, so the
// settle fold was removed. A real Pi parent session with a faux Anthropic-messages provider launches
// one async child through the real launch tool; the child is a fake that publishes its record and
// report as its watcher does; delivery is production code. Each request is recorded as the list of
// its message contents (AGENTS.md: details reach only the faux provider).

const BRIEF = "BRIEF-TEXT-OF-CHILD-ONE";
const REPORT = "CHILD-ONE-FULL-REPORT";
const PLAN: Record<string, ReturnType<typeof fauxToolCall>[]> = {
	delegate: [
		fauxToolCall("subagent", { name: "child-one", task: BRIEF, title: "One", agent: "worker-a" }, { id: "launch-1" }),
	],
};

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (block as { text?: string }).text ?? "").join("");
}

interface Parent {
	session: AgentSession;
	/** Each provider request: the content of every message it sent, in order. */
	requests: unknown[][];
	finish(report: string): void;
	runId(): string;
	dispose(): Promise<void>;
}

async function startParent(options: { root?: string; resumeFile?: string } = {}): Promise<Parent> {
	const root = options.root ?? createTestDir();
	const agentDir = join(root, "agent");
	// Anthropic messages: the API whose requests the removed fold rewrote.
	const faux = fauxProvider({ api: "anthropic-messages" });
	const requests: unknown[][] = [];
	const step = (context: { messages: { role: string; content: unknown }[] }): AssistantMessage => {
		requests.push(structuredClone(context.messages.map((message) => message.content)));
		const last = context.messages.at(-1);
		const calls = last?.role === "user" ? PLAN[textOf(last.content)] : undefined;
		return calls ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 20 }, () => step as never));
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(agentDir, "models-store.json"),
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	let store: ResultStore | undefined;
	const sessionStore = () => {
		store ??= new ResultStore(getSessionResultsDir(root, session.sessionManager.getSessionId()), () => {});
		return store;
	};
	let finish: ((result: SubagentResult) => void) | undefined;
	let child: RunningSubagent | undefined;
	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({ spawning: true, async: true, mode: "background" }) as never,
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: async (params) => {
			const reservation = sessionStore().reserve();
			const running = {
				id: reservation.runId,
				name: params.name,
				task: params.task,
				agent: "worker-a",
				mode: "background",
				phase: { kind: "running" },
				parentClosePolicy: "terminate",
				blocking: false,
				async: true,
				startTime: Date.now(),
				sessionFile: join(root, `${params.name}.jsonl`),
				resultTarget: { store: sessionStore(), reservation, parentCwd: root, warnings: [] },
			} as RunningSubagent;
			setRunningSubagentForTest(running as never);
			child = running;
			return running;
		},
		launchSubagent: async () => {
			throw new Error("no pane");
		},
		watchBackgroundSubagent: () =>
			new Promise<SubagentResult>((resolve) => {
				finish = resolve;
			}),
		watchSubagent: async () => new Promise<SubagentResult>(() => {}),
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: (pi, running, promise) => wireSubagentSteerBack(pi as never, running, promise, () => {}),
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: (running, signal) => getLaunchedSubagentResultForTest(running, signal),
		listLaunchableAgents: () => [],
		muxUnavailableResult: () => ({ content: [{ type: "text", text: "mux" }], details: {} }),
	};
	const extension: ExtensionFactory = (pi) => {
		registerDeliveryQueue(pi);
		registerSubagentCoreTools(pi, () => true, runtime);
	};
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		extensionFactories: [extension],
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
		sessionManager: options.resumeFile
			? SessionManager.open(options.resumeFile)
			: SessionManager.create(root, join(root, "sessions")),
	});
	// An interactive parent: a headless one awaits every launch. Pi spreads the UI context, so a
	// method the parent calls (notify) must be an own key.
	const ui = new Proxy({ notify() {} }, { get: () => () => undefined });
	await session.bindExtensions({ uiContext: ui as never });
	return {
		session,
		requests,
		finish: (report) => {
			if (!child) assert.fail("no child");
			const args = { outcome: "done", summary: report };
			const entries = [
				sessionHeader(),
				user("task"),
				toolCall("subagent_done", args, "done-1"),
				toolResult("subagent_done", "done-1", "Result recorded."),
			];
			writeFileSync(child.sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			const end: WatchedEnd = {
				exitCode: 0,
				operatorClosed: false,
				closedByPerson: false,
				stopped: false,
				exitSignal: { reason: "done", exitCode: 0, acceptedCall: { toolCallId: "done-1", args } },
				contextUsage: {},
			};
			const published = publishRunResult(child, end);
			if (!published) assert.fail("the run published no record");
			finish?.({
				name: child.name,
				task: "t",
				summary: published.summary,
				summarySource: published.summarySource,
				sessionFile: child.sessionFile,
				exitCode: 0,
				elapsed: 1,
				...publishedResultFields(published),
			});
		},
		runId: () => child?.id ?? assert.fail("no child"),
		async dispose() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			resetSubagentStateForTest();
		},
	};
}

async function until(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!condition()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** Launch, end the child, let the idle parent take the result in a new turn and settle; the result request. */
async function finishedRun(parent: Parent): Promise<unknown[]> {
	await parent.session.prompt("delegate");
	await parent.session.waitForIdle();
	const before = parent.requests.length;
	parent.finish(REPORT);
	await until(() => parent.requests.length > before, "the result turn");
	await parent.session.waitForIdle();
	const resultRequest = parent.requests.at(-1) ?? assert.fail("no result request");
	const sent = JSON.stringify(resultRequest);
	assert.ok(sent.includes(BRIEF), "the result request holds the launch brief");
	assert.ok(sent.includes(REPORT), "the result request holds the result");
	return resultRequest;
}

/** A later request starts with every message of the earlier one, each with the same content. */
function assertSentUnchanged(earlier: unknown[], later: unknown[], form: string): void {
	assert.ok(later.length > earlier.length, `${form}: the later request adds messages`);
	assert.deepEqual(later.slice(0, earlier.length), earlier, `${form}: the earlier messages are sent unchanged`);
}

describe("no provider request rewrite (owner decision 2026-11-27, settle fold removed)", () => {
	it("after a finished run and a settle, the launch call and the result message are sent unchanged", async () => {
		const parent = await startParent();
		try {
			const resultRequest = await finishedRun(parent);
			await parent.session.prompt("next");
			await parent.session.waitForIdle();
			assertSentUnchanged(resultRequest, parent.requests.at(-1) ?? [], "next prompt");
		} finally {
			await parent.dispose();
		}
	});

	it("an old session that holds subagent_context_fold entries loads and sends its history unchanged", async () => {
		const parent = await startParent();
		let file = "";
		let root = "";
		let resultRequest: unknown[] = [];
		try {
			resultRequest = await finishedRun(parent);
			const runId = parent.runId();
			const manager = parent.session.sessionManager;
			file = manager.getSessionFile() ?? assert.fail("no session file");
			root = manager.getCwd();
			// The three entry kinds the fold wrote until 2026-11-27, as it wrote them.
			manager.appendCustomEntry("subagent_context_fold_launch", {
				callId: "script-1",
				nestedId: "n-1",
				runIds: [runId],
			});
			manager.appendCustomEntry("subagent_context_fold_nested", {
				callId: "script-1",
				nestedId: "n-1",
				runIds: [runId],
			});
			manager.appendCustomEntry("subagent_context_fold", {
				runs: [{ id: runId, name: "child-one", outcome: "done", report: join(root, "report-1.md"), foldedAt: 1 }],
				scripts: [],
			});
		} finally {
			await parent.dispose();
		}
		const reopened = await startParent({ root, resumeFile: file });
		try {
			await reopened.session.prompt("again");
			await reopened.session.waitForIdle();
			assertSentUnchanged(resultRequest, reopened.requests.at(-1) ?? [], "reopened session");
		} finally {
			await reopened.dispose();
		}
	});
});
