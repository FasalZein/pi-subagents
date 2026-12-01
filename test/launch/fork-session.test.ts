import { claimRunEnd, runDeliveryState } from "../../src/runtime/wait-holds.ts";
import {
	ASSISTANT_MSG,
	afterEach,
	assert,
	createForkSessionFileForTest,
	createTestDir,
	describe,
	existsSync,
	findLastAssistantMessage,
	getCompletedSubagentResultForTest,
	getEntries,
	getLaunchedSubagentResultForTest,
	getStartedSubagentDetailsForTest,
	getTerminalAssistantSummaryAfterLaunchForTest,
	getTerminalAssistantSummaryForTest,
	isMissingOptionalDependencyForTest,
	it,
	join,
	MODEL_CHANGE,
	markSubagentBatchBlockingForTest,
	renderSubagentWidgetForTest,
	resetSubagentStateForTest,
	routeDetachedSubagentCompletionForTest,
	SESSION_HEADER,
	seedSubagentSessionFileForTest,
	setRunningSubagentForTest,
	USER_MSG,
	waitForSubagentForTest,
	writeFileSync,
} from "../support/index.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { AGENT_INDEX_SECTION_NAME } from "../../src/agents/index-section.ts";
import { AGENT_INDEX_UPDATE_MESSAGE_TYPE } from "../../src/agents/index-session-state.ts";
import {
	type PersistedSubagentLaunchMetadata,
	readSubagentLaunchMetadataEntries,
	writeSubagentLaunchMetadataEntry,
} from "../../src/session/session-files.ts";

describe("fork session launch behavior", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	it("forks only the active parent branch", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		const header = {
			...SESSION_HEADER,
			cwd: dir,
			timestamp: "2026-05-08T00:00:00.000Z",
		};
		const root = {
			type: "message",
			id: "root-user",
			parentId: null,
			timestamp: "2026-05-08T00:00:01.000Z",
			message: { role: "user", content: [{ type: "text", text: "root" }] },
		};
		const main = {
			type: "message",
			id: "main-assistant",
			parentId: "root-user",
			timestamp: "2026-05-08T00:00:02.000Z",
			message: { role: "assistant", content: [{ type: "text", text: "main" }] },
		};
		const abandoned = {
			type: "message",
			id: "abandoned-assistant",
			parentId: "root-user",
			timestamp: "2026-05-08T00:00:03.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "abandoned" }],
			},
		};
		writeFileSync(parent, `${[header, root, main, abandoned].map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedSubagentSessionFileForTest("fork", parent, child, dir, {
			activeLeafId: "main-assistant",
		});

		assert.equal(existsSync(child), true);
		const entries = getEntries(child) as any[];
		assert.deepEqual(
			entries.filter((entry) => entry.type === "message").map((entry) => entry.id),
			["root-user", "main-assistant"],
		);
		assert.equal(JSON.stringify(entries).includes("abandoned"), false);
	});

	it("does not treat fork seed assistant messages as child completion output", () => {
		const oldSummary = "old Discord announcement";
		const newSummary = "new research answer";
		const seededEntries = [
			{ type: "session" },
			{
				type: "message",
				message: {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: oldSummary }],
				},
			},
			{
				type: "message",
				message: {
					role: "user",
					content: [{ type: "text", text: "actual delegated child task" }],
				},
			},
			{
				type: "message",
				message: {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: newSummary }],
				},
			},
		] as any[];

		assert.equal(getTerminalAssistantSummaryAfterLaunchForTest(seededEntries, 2), newSummary);
		assert.equal(findLastAssistantMessage(seededEntries.slice(2)), newSummary);
		assert.equal(getTerminalAssistantSummaryAfterLaunchForTest(seededEntries, seededEntries.length), null);
		assert.equal(getTerminalAssistantSummaryForTest(seededEntries.slice(0, 2)), oldSummary);
	});

	it("keeps the inherited fork branch fully walkable when entries are dropped", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		const header = {
			...SESSION_HEADER,
			cwd: dir,
			timestamp: "2026-08-07T20:00:00.000Z",
		};
		const entries = [
			header,
			{
				type: "message",
				id: "user-001",
				parentId: null,
				timestamp: "2026-08-07T20:00:01.000Z",
				message: { role: "user", content: [{ type: "text", text: "root" }] },
			},
			{
				type: "message",
				id: "asst-001",
				parentId: "user-001",
				timestamp: "2026-08-07T20:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "subagent_131", name: "subagent", arguments: { agent: "x" } }],
				},
			},
			{
				type: "message",
				id: "asst-002",
				parentId: "asst-001",
				timestamp: "2026-08-07T20:00:03.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "subagent_kill_70", name: "subagent_kill", arguments: { id: "x" } }],
				},
			},
			{
				type: "message",
				id: "tool-001",
				parentId: "asst-002",
				timestamp: "2026-08-07T20:00:04.000Z",
				message: { role: "toolResult", toolCallId: "subagent_kill_70", content: [{ type: "text", text: "ok" }] },
			},
			{
				type: "message",
				id: "asst-003",
				parentId: "tool-001",
				timestamp: "2026-08-07T20:00:05.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "spawning the reviewer now" }],
				},
			},
			{
				type: "message",
				id: "asst-004",
				parentId: "asst-003",
				timestamp: "2026-08-07T20:00:06.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "final answer" },
						{ type: "toolCall", id: "subagent_137", name: "subagent", arguments: { agent: "reviewer" } },
					],
				},
			},
			{
				type: "message",
				id: "asst-005",
				parentId: "asst-004",
				timestamp: "2026-08-07T20:00:07.000Z",
				message: {
					role: "user",
					content: [{ type: "text", text: "delegated child task" }],
				},
			},
			{
				type: "custom_message",
				id: "roster-001",
				parentId: "asst-005",
				timestamp: "2026-08-07T20:00:08.000Z",
				customType: "subagent_roster",
				content: "Sub-agents: bob, alice",
			},
			{
				type: "message",
				id: "asst-006",
				parentId: "roster-001",
				timestamp: "2026-08-07T20:00:09.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "spawning opus" }] },
			},
		];
		writeFileSync(parent, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedSubagentSessionFileForTest("fork", parent, child, dir, {
			activeLeafId: "asst-006",
		});

		const seeded = getEntries(child) as any[];
		const messages = seeded.filter((entry) => entry.type === "message");
		assert.deepEqual(
			messages.map((entry) => entry.id),
			["user-001", "asst-001", "asst-002", "tool-001", "asst-003", "asst-004", "asst-005", "asst-006"],
		);
		// Roster entries are dropped from the inherited context, and orphaned
		// tool calls are preserved verbatim: pi-ai's transformMessages synthesizes
		// a "No result provided" toolResult for them at the provider boundary.
		assert.equal(JSON.stringify(seeded).includes("subagent_131"), true);
		assert.equal(JSON.stringify(seeded).includes("subagent_137"), true);
		assert.equal(JSON.stringify(seeded).includes("subagent_kill_70"), true);
		assert.equal(JSON.stringify(seeded).includes("roster-001"), false);

		// The full parentId chain must be walkable from the last seeded entry:
		// dropping an entry must re-link its successor, or the child's inherited
		// context silently truncates at the stale link.
		const byId = new Map(messages.map((entry: any) => [entry.id, entry]));
		const visited: string[] = [];
		let cursor: any = messages[messages.length - 1];
		while (cursor) {
			visited.push(cursor.id);
			cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
		}
		assert.deepEqual(
			visited,
			["asst-006", "asst-005", "asst-004", "asst-003", "tool-001", "asst-002", "asst-001", "user-001"],
		);
	});

	it("drops the parent's agent index from inherited system messages, compaction state and index update messages", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		const header = { ...SESSION_HEADER, cwd: dir, timestamp: "2026-08-07T20:00:00.000Z" };
		const parentIndex = `<${AGENT_INDEX_SECTION_NAME}>\nParent index\n</${AGENT_INDEX_SECTION_NAME}>`;
		const entries = [
			header,
			{
				type: "message",
				id: "sys-001",
				parentId: null,
				timestamp: "2026-08-07T20:00:01.000Z",
				message: { role: "system", content: "", sections: { preamble: "Base", [AGENT_INDEX_SECTION_NAME]: parentIndex } },
			},
			{
				type: "message",
				id: "user-001",
				parentId: "sys-001",
				timestamp: "2026-08-07T20:00:02.000Z",
				message: { role: "user", content: [{ type: "text", text: "root" }] },
			},
			{
				type: "compaction",
				id: "cmp-001",
				parentId: "user-001",
				timestamp: "2026-08-07T20:00:03.000Z",
				summary: "summary",
				firstKeptEntryId: "user-001",
				tokensBefore: 10,
				systemMessage: { role: "system", content: "", sections: { preamble: "Base", [AGENT_INDEX_SECTION_NAME]: parentIndex } },
			},
			{
				type: "message",
				id: "asst-001",
				parentId: "cmp-001",
				timestamp: "2026-08-07T20:00:04.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "done" }] },
			},
			{
				type: "custom_message",
				id: "idx-001",
				parentId: "asst-001",
				timestamp: "2026-08-07T20:00:05.000Z",
				customType: AGENT_INDEX_UPDATE_MESSAGE_TYPE,
				content: "The agent index changed. Parent index update",
				display: false,
				details: { section: "Parent index update" },
			},
			{
				type: "message",
				id: "asst-002",
				parentId: "idx-001",
				timestamp: "2026-08-07T20:00:06.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "again" }] },
			},
		];
		writeFileSync(parent, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedSubagentSessionFileForTest("fork", parent, child, dir, { activeLeafId: "asst-002" });

		const seeded = getEntries(child) as any[];
		assert.equal(JSON.stringify(seeded).includes("Parent index"), false);
		assert.equal(seeded.find((entry) => entry.id === "asst-002")?.parentId, "asst-001");
		assert.deepEqual(seeded.find((entry) => entry.id === "sys-001")?.message.sections, { preamble: "Base" });
		assert.deepEqual(seeded.find((entry) => entry.id === "cmp-001")?.systemMessage.sections, { preamble: "Base" });
	});

	// Requirement (closure review P1 of b3e313b): Pi's compactor may start the kept range on a custom
	// message (isCutPointMessage accepts role custom) or on a context-free custom entry before it
	// (findCutPoint's backward scan). The seed drops all three kinds; the child must keep what the
	// parent keeps, as Pi's own buildSessionContext reads both files.
	const droppedKinds = [
		{ type: "custom_message", customType: AGENT_INDEX_UPDATE_MESSAGE_TYPE, content: "idx", display: false, details: { section: null } },
		{ type: "custom_message", customType: "subagent_roster", content: "Sub-agents: bob", display: false },
		{ type: "custom", customType: "pi-subagents_launch_metadata", data: { agent: "ancestor" } },
	];
	for (const dropped of droppedKinds)
		for (const survivorBefore of [true, false])
			it(`keeps the parent's kept range when a compaction keeps from a dropped ${dropped.customType} entry (${survivorBefore ? "a kept reply follows" : "nothing else kept"})`, () => {
				const dir = createTestDir();
				const parent = join(dir, "parent.jsonl");
				const child = join(dir, "child.jsonl");
				const at = (second: number) => `2026-08-07T20:00:${String(second).padStart(2, "0")}.000Z`;
				const message = (id: string, parentId: string, second: number, role: string, text: string) => ({
					type: "message",
					id,
					parentId,
					timestamp: at(second),
					message: { role, content: [{ type: "text", text }], timestamp: second },
				});
				const system = { role: "system", content: "", sections: { preamble: "Base" }, timestamp: 1 };
				const entries = [
					{ ...SESSION_HEADER, cwd: dir, timestamp: at(0) },
					{ type: "message", id: "sys-001", parentId: null, timestamp: at(1), message: system },
					message("user-001", "sys-001", 2, "user", "old work"),
					message("asst-001", "user-001", 3, "assistant", "old reply"),
					{ ...dropped, id: "drop-001", parentId: "asst-001", timestamp: at(4) },
					...(survivorBefore
						? [message("user-002", "drop-001", 5, "user", "recent work"), message("asst-002", "user-002", 6, "assistant", "KEPT REPLY")]
						: []),
					{
						type: "compaction",
						id: "cmp-001",
						parentId: survivorBefore ? "asst-002" : "drop-001",
						timestamp: at(7),
						summary: "summary",
						firstKeptEntryId: "drop-001",
						tokensBefore: 10,
						systemMessage: system,
					},
					message("user-003", "cmp-001", 8, "user", "after"),
				];
				writeFileSync(parent, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

				seedSubagentSessionFileForTest("fork", parent, child, dir, { activeLeafId: "user-003" });

				const droppedTypes = new Set(droppedKinds.map((kind) => kind.customType));
				const expected = SessionManager.open(parent)
					.buildSessionContext()
					.messages.filter((m) => !(m.role === "custom" && droppedTypes.has(m.customType)));
				const actual = SessionManager.open(child).buildSessionContext().messages;
				assert.equal(JSON.stringify(actual).includes("KEPT REPLY"), survivorBefore);
				assert.deepEqual(actual, expected);
			});

	// Requirement (review P1, 2026-11-24): a fork child never inherits the parent's root-only AGENTS.md blocks.
	it("drops the parent's root-only blocks from inherited system messages and compaction state", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		const open = "<!-- pi-subagents:root-only -->";
		const close = "<!-- /pi-subagents:root-only -->";
		// Shaped like Pi's renderProjectContext inside the project_context section tag.
		const section = (global: string, project: string) =>
			`<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/g/AGENTS.md">\n${global}\n</project_instructions>\n\n<project_instructions path="/r/AGENTS.md">\n${project}\n</project_instructions>\n</project_context>`;
		const malformed = `kept\n${open}\nunclosed\n`;
		const parentSection = section(`shared A\n${open}\nROOT ONLY\n${close}\nshared B\n`, malformed);
		const childSection = section("shared A\nshared B\n", malformed);
		const system = { role: "system", content: "", sections: { preamble: "Base", project_context: parentSection } };
		const entries = [
			{ ...SESSION_HEADER, cwd: dir, timestamp: "2026-08-07T20:00:00.000Z" },
			{ type: "message", id: "sys-001", parentId: null, timestamp: "2026-08-07T20:00:01.000Z", message: system },
			{
				type: "compaction",
				id: "cmp-001",
				parentId: "sys-001",
				timestamp: "2026-08-07T20:00:03.000Z",
				summary: "summary",
				firstKeptEntryId: "sys-001",
				tokensBefore: 10,
				systemMessage: system,
			},
			{
				type: "message",
				id: "asst-001",
				parentId: "cmp-001",
				timestamp: "2026-08-07T20:00:04.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "done" }] },
			},
		];
		writeFileSync(parent, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedSubagentSessionFileForTest("fork", parent, child, dir, { activeLeafId: "asst-001" });

		const seeded = getEntries(child) as Array<{ id?: string; message?: unknown; systemMessage?: unknown }>;
		assert.equal(JSON.stringify(seeded).includes("ROOT ONLY"), false);
		const sections = (value: unknown) => (value as { sections?: unknown } | undefined)?.sections;
		const expected = { preamble: "Base", project_context: childSection };
		assert.deepEqual(sections(seeded.find((entry) => entry.id === "sys-001")?.message), expected);
		assert.deepEqual(sections(seeded.find((entry) => entry.id === "cmp-001")?.systemMessage), expected);
	});

	it("does not copy an ancestor's launch metadata into a fork, so resume reads the child's own grant", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		const metadata = (agent: string) =>
			({ version: 1, agent, mode: "background", sessionMode: "fork", cwd: dir }) as unknown as PersistedSubagentLaunchMetadata;
		writeFileSync(
			parent,
			`${[
				{ ...SESSION_HEADER, cwd: dir },
				{ type: "message", id: "user-001", parentId: null, timestamp: "2026-08-07T20:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "go" }] } },
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		// The parent is itself a spawning coordinator child: its own launch metadata is in its file.
		writeSubagentLaunchMetadataEntry(parent, metadata("coordinator"));
		const leaf = (getEntries(parent) as any[]).at(-1).id;

		seedSubagentSessionFileForTest("fork", parent, child, dir, { activeLeafId: leaf });
		writeSubagentLaunchMetadataEntry(child, metadata("reviewer"));

		assert.deepEqual(
			readSubagentLaunchMetadataEntries(child).map((entry) => entry.agent),
			["reviewer"],
		);
	});

	it("creates forked child session files directly", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		const triggerUser = {
			type: "message",
			id: "user-trigger",
			parentId: "asst-001",
			message: {
				role: "user",
				content: [{ type: "text", text: "Use subagent to fork this session" }],
			},
		};
		writeFileSync(
			parent,
			`${[SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG, triggerUser]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);

		createForkSessionFileForTest(parent, child);
		const entries = getEntries(child) as any[];

		assert.equal(entries[0].type, "session");
		assert.equal(entries[0].parentSession, parent);
		assert.equal(entries.at(-1)?.id, "asst-001");
		assert.ok(!JSON.stringify(entries).includes("Use subagent to fork this session"));
	});

	it("returns detached launch metadata and defers same-batch completion once", async () => {
		const sent: Array<{ message: any; options: any }> = [];
		const running = {
			id: "child-123",
			name: "Detached child",
			task: "Do the work",
			mode: "background" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			blocking: false,
			startTime: Date.now(),
			sessionFile: "/tmp/child-session.jsonl",
		};

		const launched = (await getLaunchedSubagentResultForTest(running)) as any;
		assert.match(launched.content[0].text, /child-123/);
		assert.match(launched.content[0].text, /resume or stop/);

		const started = getStartedSubagentDetailsForTest(running);
		assert.equal(started.status, "started");
		assert.equal(started.mode, "background");
		assert.equal(started.deliveryState, "detached");
		assert.equal(started.parentClosePolicy, "terminate");

		const cached = routeDetachedSubagentCompletionForTest(
			{
				sendMessage(message: any, options: any) {
					sent.push({ message, options });
				},
			},
			running,
			{
				name: running.name,
				task: running.task,
				summary: "Detached completion summary",
				sessionFile: running.sessionFile,
				exitCode: 0,
				elapsed: 1,
			},
		);

		assert.equal(sent.length, 1);
		// D15: no delivery waits for the next prompt; Pi's steer queue carries it to the next turn boundary.
		assert.equal(sent[0].options.deliverAs, "steer");
		assert.equal((sent[0].message.details as any).id, running.id);
		assert.equal((sent[0].message.details as any).deliveryState, "detached");
		assert.equal((sent[0].message.details as any).parentClosePolicy, "terminate");
		assert.equal((sent[0].message.details as any).status, "completed");

		assert.equal(cached.deliveredTo, "steer");
		assert.equal(cached.deliveryState, "detached");
		assert.equal(cached.parentClosePolicy, "terminate");
		assert.equal(cached.status, "completed");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "steer");
	});

	it("recognizes optional dependency resolution failures from node and bun-style errors", () => {
		assert.equal(
			isMissingOptionalDependencyForTest(
				Object.assign(new Error("Cannot find module '@earendil-works/pi-tui' from '/tmp/ext.ts'"), {
					code: "MODULE_NOT_FOUND",
				}),
				"@earendil-works/pi-tui",
			),
			true,
		);
		assert.equal(
			isMissingOptionalDependencyForTest(
				{
					message: "Cannot find module '@earendil-works/pi-tui' from '/tmp/ext.ts'",
				},
				"@earendil-works/pi-tui",
			),
			true,
		);
		assert.equal(
			isMissingOptionalDependencyForTest(
				{ message: "Cannot find package 'typebox' imported from /tmp/ext.ts" },
				"typebox",
			),
			true,
		);
	});

	it("returns an awaited result immediately when launched as blocking", async () => {
		const sent: Array<{ message: any; options: any }> = [];
		let resolveCompletion!: (result: any) => void;
		const completionPromise = new Promise<any>((resolve) => {
			resolveCompletion = resolve;
		});
		const running = {
			id: "child-blocking-1",
			name: "Blocking child",
			task: "Finish before returning",
			mode: "interactive" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			blocking: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-blocking-1.jsonl",
			completionPromise,
		};

		setRunningSubagentForTest(running);
		completionPromise.then((result) => {
			routeDetachedSubagentCompletionForTest(
				{
					sendMessage(message: any, options: any) {
						sent.push({ message, options });
					},
				},
				running,
				result,
			);
		});

		const launchedPromise = getLaunchedSubagentResultForTest(running);
		resolveCompletion({
			name: running.name,
			task: running.task,
			summary: "Blocking completion summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 2,
		});

		const launched = await launchedPromise;
		assert.equal((launched.details as any).status, "completed");
		assert.equal((launched.details as any).deliveryState, "awaited");
		assert.equal((launched.details as any).summary, "Blocking completion summary");
		assert.match(launched.content[0].text, /Blocking completion summary/);
		assert.equal(sent.length, 0);
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "wait");
	});

	it("awaits async siblings when a blocking child gates the batch", async () => {
		let resolveAsyncA!: (result: any) => void;
		let resolveAsyncB!: (result: any) => void;
		let resolveBlocking!: (result: any) => void;
		const asyncAPromise = new Promise<any>((resolve) => {
			resolveAsyncA = resolve;
		});
		const asyncBPromise = new Promise<any>((resolve) => {
			resolveAsyncB = resolve;
		});
		const blockingPromise = new Promise<any>((resolve) => {
			resolveBlocking = resolve;
		});

		const asyncA = {
			id: "child-mix-async-a",
			name: "Async A",
			task: "Keep running",
			mode: "interactive" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mix-async-a.jsonl",
			completionPromise: asyncAPromise,
		};
		const asyncB = {
			id: "child-mix-async-b",
			name: "Async B",
			task: "Keep running",
			mode: "interactive" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mix-async-b.jsonl",
			completionPromise: asyncBPromise,
		};
		const blocking = {
			id: "child-mix-blocking",
			name: "Blocking gate",
			task: "Gate the parent",
			mode: "interactive" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			blocking: true,
			async: false,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mix-blocking.jsonl",
			completionPromise: blockingPromise,
		};

		markSubagentBatchBlockingForTest();
		for (const running of [asyncA, asyncB, blocking]) {
			setRunningSubagentForTest(running);
		}
		const launchedPromises = [asyncA, blocking, asyncB].map((running) => getLaunchedSubagentResultForTest(running));

		resolveAsyncA({
			name: asyncA.name,
			task: asyncA.task,
			summary: "Async A summary",
			sessionFile: asyncA.sessionFile,
			exitCode: 0,
			elapsed: 2,
		});
		resolveBlocking({
			name: blocking.name,
			task: blocking.task,
			summary: "Blocking gate summary",
			sessionFile: blocking.sessionFile,
			exitCode: 0,
			elapsed: 3,
		});
		resolveAsyncB({
			name: asyncB.name,
			task: asyncB.task,
			summary: "Async B summary",
			sessionFile: asyncB.sessionFile,
			exitCode: 0,
			elapsed: 5,
		});

		const launched = await Promise.all(launchedPromises);
		assert.deepEqual(
			launched.map((result) => (result.details as any).name),
			["Async A", "Blocking gate", "Async B"],
		);
		for (const result of launched) {
			assert.equal((result.details as any).status, "completed");
			assert.equal((result.details as any).deliveryState, "awaited");
			assert.equal((result as any).terminate, undefined);
		}
		assert.equal((launched[0].details as any).async, true);
		assert.equal((launched[2].details as any).async, true);
		for (const running of [asyncA, asyncB, blocking]) {
			assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "wait");
		}
	});

	it("renders agent badges while preserving detached and awaited styling slots", () => {
		const base = {
			mode: "background" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/widget-child.jsonl",
			activity: "Working",
		};

		setRunningSubagentForTest({
			...base,
			id: "child-widget-1",
			name: "Detached child",
			agent: "scout",
			task: "Keep running",
		});
		const awaitedChild = {
			...base,
			id: "child-widget-2",
			name: "Awaited child",
			agent: "researcher",
			task: "Wait here",
		};
		setRunningSubagentForTest(awaitedChild);
		claimRunEnd(awaitedChild);
		const widget = renderSubagentWidgetForTest().join("\n");
		assert.match(widget, /Detached child \[scout\]/);
		assert.match(widget, /Awaited child \[researcher\]/);
		assert.doesNotMatch(widget, /\[detached\]|\[awaited\]/);
	});

	it("waits for one running subagent and suppresses steer delivery", async () => {
		const sent: Array<{ message: any; options: any }> = [];
		let resolveCompletion!: (result: any) => void;
		const completionPromise = new Promise<any>((resolve) => {
			resolveCompletion = resolve;
		});
		const running = {
			id: "child-wait-1",
			name: "Awaited child",
			task: "Wait for me",
			mode: "background" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-1.jsonl",
			completionPromise,
		};

		setRunningSubagentForTest(running);
		completionPromise.then((result) => {
			routeDetachedSubagentCompletionForTest(
				{
					sendMessage(message: any, options: any) {
						sent.push({ message, options });
					},
				},
				running,
				result,
			);
		});

		const waitPromise = waitForSubagentForTest({ id: running.name });
		assert.equal(runDeliveryState(running), "awaited");

		resolveCompletion({
			name: running.name,
			task: running.task,
			summary: "Waited completion summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 2,
		});

		const waited = await waitPromise;
		assert.equal((waited.details as any).id, running.id);
		assert.equal((waited.details as any).status, "completed");
		assert.equal((waited.details as any).deliveryState, "awaited");
		assert.equal((waited.details as any).exitCode, 0);
		assert.equal(sent.length, 0);
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "wait");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveryState, "awaited");
	});

	it("returns a ping result instead of completion when an awaited child asks for help", async () => {
		const running = {
			id: "child-wait-ping",
			name: "Ping child",
			task: "Need help",
			mode: "interactive" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-ping.jsonl",
			completionPromise: Promise.resolve({
				name: "Ping child",
				task: "Need help",
				summary: "Need parent help",
				sessionFile: "/tmp/child-wait-ping.jsonl",
				exitCode: 0,
				elapsed: 1,
				ping: { name: "Ping child", message: "Please answer" },
			}),
		};

		setRunningSubagentForTest(running);
		const waited = await waitForSubagentForTest({ id: running.id });
		assert.equal((waited.details as any).id, running.id);
		assert.equal((waited.details as any).status, "pinged");
		assert.equal((waited.details as any).deliveryState, "awaited");
		assert.equal((waited.details as any).sessionFile, running.sessionFile);
		assert.equal((waited.details as any).message, "Please answer");
		assert.equal(getCompletedSubagentResultForTest(running.id), undefined);
	});

	it("returns cached result when a wait is repeated", async () => {
		const running = {
			id: "child-wait-repeat",
			name: "Repeated wait child",
			task: "Wait twice",
			mode: "background" as const,
			phase: { kind: "running" } as const,
			parentClosePolicy: "terminate" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-repeat.jsonl",
			completionPromise: Promise.resolve({
				name: "Repeated wait child",
				task: "Wait twice",
				summary: "Done",
				sessionFile: "/tmp/child-wait-repeat.jsonl",
				exitCode: 0,
				elapsed: 1,
			}),
		};

		setRunningSubagentForTest(running);
		const first = await waitForSubagentForTest({ id: running.name });
		const second = await waitForSubagentForTest({ id: running.name });
		assert.equal((first.details as any).status, "completed");
		assert.equal((second.details as any).status, "completed");
		assert.equal((second.details as any).id, running.id);
	});
});
