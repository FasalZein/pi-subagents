import { once } from "node:events";
import { join } from "node:path";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { getSubagentsExtensionPath } from "../../src/launch/prep.ts";
import { resumeSubagentSession } from "../../src/runtime/resume-service.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
import type { JsonObject } from "../../src/session/session-json.ts";
import { SPAWNING_TOOL_NAMES } from "../../src/tools/tool-names.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	mkdirSync,
	readFileSync,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

const OPT_IN = "PI_SUBAGENT_EXEC_COMMAND";

interface ChildLaunch {
	argv: string[];
	optIn: string;
}

const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string) {
	if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
	process.env[key] = value;
}

afterEach(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}

	savedEnv.clear();
});

function captureLaunches(dir: string) {
	const captured = join(dir, "launch.json");
	setEnv(
		"PI_SUBAGENT_PI_COMMAND",
		writeExecutable(
			dir,
			"capture-pi.cjs",
			`#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(captured)} + ".tmp", JSON.stringify({ argv: process.argv.slice(2), optIn: process.env.${OPT_IN} ?? "<unset>" }));
fs.renameSync(${JSON.stringify(captured)} + ".tmp", ${JSON.stringify(captured)});
`,
		),
	);

	return () => {
		assert.ok(existsSync(captured), "the stand-in for pi ran");
		const launch: ChildLaunch = JSON.parse(readFileSync(captured, "utf8"));

		return launch;
	};
}

async function exited(child: RunningSubagent["childProcess"]) {
	if (!child) return;
	child.ref();

	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
}

function loadsSubagentsExtension(argv: string[]) {
	return argv.some((arg, index) => arg === getSubagentsExtensionPath() && argv[index - 1] === "-e");
}

async function launchAgentRun(frontmatter: string) {
	const dir = createTestDir();
	const agentRoot = join(dir, "agent-root");
	mkdirSync(join(agentRoot, "agents"), { recursive: true });
	writeFileSync(
		join(agentRoot, "agents", "vt-exec.md"),
		`---\nname: vt-exec\ndescription: Opt-in test agent\n${frontmatter}\n---\n\nBody.`,
	);
	setEnv("PI_CODING_AGENT_DIR", agentRoot);
	setEnv("PI_SUBAGENT_CACHE_DIR", join(dir, "artifacts"));
	const parentSession = join(dir, "parent.jsonl");
	writeFileSync(
		parentSession,
		`${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "", cwd: dir })}\n`,
	);
	const read = captureLaunches(dir);

	const running = await launchBackgroundSubagentWithRuntime(
		{ name: "child", title: "Child", task: "Task", agent: "vt-exec" },
		{
			cwd: dir,
			sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "p", getLeafId: () => null },
		},
		{ getContextWindow: () => undefined },
	);

	await exited(running.childProcess);

	return { launch: read(), running, read };
}

async function launchAgent(frontmatter: string) {
	return (await launchAgentRun(frontmatter)).launch;
}

const NON_SPAWNING = "spawning: false\nextensions: ./some-extension.ts";

void describe("exec_command opt-in for a child that cannot spawn (tools: names it, deny-tools wins): launch", () => {
	void it("passes the opt-in to the child helper when tools: names exec_command, without loading pi-subagents itself", async () => {
		const launch = await launchAgent(`${NON_SPAWNING}\ntools: read, bash, codemode, exec_command`);

		assert.equal(launch.optIn, "1");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
		assert.ok(launch.argv.join(" ").includes("exec_command"), "the --tools allowlist keeps exec_command");
	});

	void it("passes the opt-in with the default extensions too, where only the child helper is sure to load", async () => {
		const launch = await launchAgent("spawning: false\ntools: read, bash, exec_command");

		assert.equal(launch.optIn, "1");
	});

	void it("does not opt in on a pattern or a +exec_command that a later -exec_command undoes", async () => {
		for (const tools of ["read, exec_*", "read, *", "+exec_command, -exec_command"]) {
			// oxlint-disable-next-line no-await-in-loop -- one launch after the other: each captures into a fresh dir
			const launch = await launchAgent(`${NON_SPAWNING}\ntools: ${tools}`);

			assert.equal(launch.optIn, "", tools);
		}
	});

	void it("leaves exec_command of a spawning child to pi-subagents itself, as before", async () => {
		const launch = await launchAgent(
			"spawning: true\nextensions: ./some-extension.ts\ntools: read, bash, exec_command",
		);

		assert.equal(launch.optIn, "");
		assert.equal(loadsSubagentsExtension(launch.argv), true, launch.argv.join(" "));
	});

	void it("keeps today's launch when tools: does not name exec_command, also against an inherited opt-in", async () => {
		setEnv(OPT_IN, "1");
		const launch = await launchAgent(`${NON_SPAWNING}\ntools: read, bash, codemode`);

		assert.equal(launch.optIn, "");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
	});

	void it("lets deny-tools: exec_command win over the tools: entry", async () => {
		const launch = await launchAgent(`${NON_SPAWNING}\ntools: read, bash, exec_command\ndeny-tools: exec_command`);

		assert.equal(launch.optIn, "");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
	});
});

function writeResumableSession(dir: string, metadata: JsonObject) {
	const sessionFile = join(dir, "child.jsonl");
	const timestamp = "2026-12-07T00:00:00.000Z";

	const record = {
		version: 1,
		timestamp,
		name: "child",
		mode: "background",
		sessionMode: "lineage-only",
		parentClosePolicy: "terminate",
		async: true,
		spawnBudget: 0,
		spawnableAgents: [],
		denyTools: ["subagent", "subagent_resume", "subagent_kill"],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: dir,
		cwd: dir,
		boundarySystemPrompt: false,
		extensions: ["./some-extension.ts"],
		...metadata,
	};

	writeFileSync(
		sessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id: "h", timestamp, cwd: dir }),
			JSON.stringify({ type: "custom", customType: "pi-subagents_launch_metadata", id: "m0", data: record }),
			"",
		].join("\n"),
	);

	return sessionFile;
}

const RESUME_RUNTIME = {
	isMuxAvailable: () => true,
	isHerdrAppSetup: () => true,
	getShellReadyDelayMs: () => 0,
	watchBackgroundSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
	watchSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
	getWatcherSignal: (_running: RunningSubagent, controller: AbortController) => controller.signal,
	startWidgetRefresh: () => {},
	getContextWindow: () => undefined,
	runningSubagents: new Map<string, RunningSubagent>(),
};

async function resumeWith(metadata: JsonObject) {
	const dir = createTestDir();
	const read = captureLaunches(dir);
	const sessionFile = writeResumableSession(dir, metadata);

	const running = await resumeSubagentSession(
		{ hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
		RESUME_RUNTIME,
	);

	await exited(running.childProcess);

	return read();
}

void describe("exec_command opt-in for a child that cannot spawn: resume", () => {
	void it("passes the opt-in again when the stored tools: names exec_command, without loading pi-subagents itself", async () => {
		const launch = await resumeWith({ tools: "read, bash, exec_command" });

		assert.equal(launch.optIn, "1");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
	});

	void it("keeps today's resume without the entry, and with exec_command denied", async () => {
		setEnv(OPT_IN, "1");

		for (const metadata of [
			{ tools: "read, bash" },
			{ tools: "read, exec_command", denyTools: ["subagent", "subagent_resume", "subagent_kill", "exec_command"] },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one resume after the other: both capture into fresh dirs
			const launch = await resumeWith(metadata);

			assert.equal(launch.optIn, "", JSON.stringify(metadata));
			assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
		}
	});
});

async function wrapUpOf(running: RunningSubagent, read: () => ChildLaunch) {
	if (!existsSync(running.sessionFile)) {
		writeFileSync(
			running.sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: "", cwd: process.cwd() })}\n`,
		);
	}

	running.timeoutBudget = { timeoutSeconds: 10 };
	running.timeoutWrapUp = { kind: "timeout", seconds: 10, threshold: 80 };
	await restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 });
	await exited(running.childProcess);

	return read();
}

function toolsArg(argv: readonly string[]) {
	const at = argv.indexOf("--tools");

	return at === -1 ? [] : (argv[at + 1] ?? "").split(",").filter((name) => name !== "");
}

const WRAP_UP_DENIED: ReadonlySet<string> = new Set([...SPAWNING_TOOL_NAMES, "subagent_status"]);

function registeredToolNames(launch: ChildLaunch) {
	const names = toolsArg(launch.argv);
	const hasExecCommand = launch.optIn === "1" || names.includes("subagent");
	const registered = hasExecCommand ? names : names.filter((name) => name !== "exec_command");

	return registered.filter((name) => !WRAP_UP_DENIED.has(name));
}

void describe("timeout wrap-up keeps the tool list of the run it replaces, in order", () => {
	void it("keeps exec_command for a child that opted in, without loading pi-subagents itself", async () => {
		setEnv(OPT_IN, "");
		const { launch, running, read } = await launchAgentRun(`${NON_SPAWNING}\ntools: read, exec_command, bash`);
		const wrapUp = await wrapUpOf(running, read);

		assert.equal(wrapUp.optIn, "1");
		assert.ok(registeredToolNames(wrapUp).includes("exec_command"));
		assert.deepEqual(registeredToolNames(wrapUp), registeredToolNames(launch));
		assert.equal(loadsSubagentsExtension(wrapUp.argv), false, wrapUp.argv.join(" "));
	});

	void it("keeps exec_command, last, for a child that could spawn, which had it from pi-subagents", async () => {
		setEnv(OPT_IN, "");
		const { launch, running, read } = await launchAgentRun("spawning: true\ntools: read, bash");
		const wrapUp = await wrapUpOf(running, read);

		assert.equal(wrapUp.optIn, "1");
		assert.equal(registeredToolNames(wrapUp).at(-1), "exec_command");
		assert.deepEqual(registeredToolNames(wrapUp), registeredToolNames(launch));
	});

	void it("gives no exec_command to a wrap-up whose child never had it, also with an inherited opt-in", async () => {
		for (const frontmatter of [
			`${NON_SPAWNING}\ntools: read, bash`,
			`${NON_SPAWNING}\ntools: read, exec_command\ndeny-tools: exec_command`,
			"spawning: true\ntools: read, bash\ndeny-tools: exec_command",
		]) {
			setEnv(OPT_IN, "");
			// oxlint-disable-next-line no-await-in-loop -- one launch after the other: each captures into a fresh dir
			const { launch, running, read } = await launchAgentRun(frontmatter);
			setEnv(OPT_IN, "1");
			// oxlint-disable-next-line no-await-in-loop -- the wrap-up follows its own launch
			const wrapUp = await wrapUpOf(running, read);

			assert.equal(wrapUp.optIn, "", frontmatter);
			assert.deepEqual(registeredToolNames(wrapUp), registeredToolNames(launch), frontmatter);
		}
	});

	void it("follows the run it replaces: a resume that lost spawning had no exec_command, nor does its wrap-up", async () => {
		const dir = createTestDir();
		const read = captureLaunches(dir);
		setEnv("PI_SUBAGENT_SPAWN_BUDGET", "1");

		const sessionFile = writeResumableSession(dir, {
			tools: "read, bash",
			spawnBudget: 2,
			spawnableAgents: true,
			denyTools: [],
		});

		const running = await resumeSubagentSession(
			{ hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
			RESUME_RUNTIME,
		);

		await exited(running.childProcess);
		const resumed = read();
		const wrapUp = await wrapUpOf(running, read);

		assert.equal(resumed.optIn, "");
		assert.equal(loadsSubagentsExtension(resumed.argv) && toolsArg(resumed.argv).includes("subagent"), false);
		assert.equal(wrapUp.optIn, "", "the resumed run had no exec_command, so its wrap-up adds none");
		assert.equal(toolsArg(wrapUp.argv).includes("exec_command"), false, wrapUp.argv.join(" "));
	});
});
