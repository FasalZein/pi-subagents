import { buildChildLaunchPlan } from "../../launch/child-launch-plan.ts";
import { getEffectiveAgentDefinitions } from "../definitions.ts";
import { checkRoutingWithoutTypebox, parseModelRouting, routeAgentDefinition } from "../model-routing.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { resetSubagentStateForTest } from "../../../test/support/project.ts";

const NOW = new Date(2026, 11, 25, 12, 0);

const REGISTRY = {
	getAvailable: () => [
		{ provider: "cpa", id: "opus-55", thinkingLevelMap: { medium: "medium" } },
		{ provider: "cpa", id: "opus-56", thinkingLevelMap: { medium: "medium" } },
	],
};

function untilText(until: string) {
	return JSON.stringify({ until, account: "anthropic" });
}

function agentRoot(routing: string | undefined) {
	const dir = createTestDir();
	const configDir = join(dir, "agent-root");

	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(
		join(configDir, "agents", "worker.md"),
		"---\nname: worker\ndescription: Worker\nmodel: cpa/opus-55\nthinking: medium\nallowed-models: anthropic/opus-55:medium, cpa/astra:medium\n---\n\nBody.",
	);
	writeFileSync(
		join(configDir, "agents", "checker.md"),
		"---\nname: checker\ndescription: Checker\nmodel: cpa/opus-55\nthinking: medium\n---\n\nBody.",
	);

	if (routing !== undefined) writeFileSync(join(configDir, "model-routing.json"), routing);
	process.env.PI_CODING_AGENT_DIR = configDir;

	return join(dir, "project");
}

function load(routing: string | undefined) {
	const cwd = agentRoot(routing);

	return Object.fromEntries(getEffectiveAgentDefinitions(cwd, { trustedProjectCwd: null }).map((d) => [d.name, d]));
}

void describe("model routing file", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("no file leaves every agent file as it is", () => {
		const agents = load(undefined);

		assert.equal(agents.worker?.model, "cpa/opus-55");
		assert.equal(agents.worker?.modelRouted, undefined);
	});

	void it("an agents line replaces model and level, and the old default stays allowed", () => {
		const agents = load('{"agents":{"worker":"cpa/opus-56:high"}}');

		assert.equal(agents.worker?.model, "cpa/opus-56");
		assert.equal(agents.worker?.thinking, "high");
		assert.equal(agents.worker?.modelRouted, true);
		assert.equal(agents.worker?.allowedModels, "anthropic/opus-55:medium, cpa/astra:medium, cpa/opus-55:medium");
		assert.equal(agents.checker?.model, "cpa/opus-55");
	});

	void it("a ref without a level keeps the agent file's level", () => {
		assert.equal(load('{"agents":{"worker":"cpa/opus-56"}}').worker?.thinking, "medium");
	});

	void it("account swaps only to a model the agent file lists under that account", () => {
		const agents = load('{"account":"anthropic"}');

		assert.equal(agents.worker?.model, "anthropic/opus-55");
		assert.equal(agents.checker?.model, "cpa/opus-55");
	});

	void it("an agents line wins over account", () => {
		assert.equal(load('{"account":"anthropic","agents":{"worker":"cpa/astra"}}').worker?.model, "cpa/astra");
	});

	void it("allow-model-override: false keeps the agent file's model", () => {
		const route = routeAgentDefinition(
			{ name: "fixed", model: "cpa/opus-55", allowModelOverride: false },
			{ path: "x", agents: new Map([["fixed", "cpa/opus-56"]]) },
		);

		assert.equal(route.model, "cpa/opus-55");
	});

	for (const [label, routing, message] of [
		["broken JSON", "{", /not valid JSON.*model-routing\.json/],
		["an unknown key", '{"agent":{}}', /model routing is malformed.*model-routing\.json/],
		["an unknown agent", '{"agents":{"builder":"cpa/x"}}', /unknown agent 'builder'.*model-routing\.json/],
		["a ref without provider", '{"agents":{"worker":"opus-56"}}', /malformed \(\/agents\/worker/],
		["a bad until", '{"until":"28.12.2026"}', /malformed \(\/until/],
		["an impossible date", '{"until":"2026-02-30"}', /not a real local date/],
		["an account no agent file names", '{"account":"antropic"}', /account 'antropic'.*model-routing\.json/],
	] as const) {
		void it(`${label} fails the agent load and names the file`, () => {
			assert.throws(() => load(routing), message);
		});
	}

	void it("a routing path that cannot be read as a file fails the agent load and names the file", () => {
		const cwd = agentRoot(undefined);

		mkdirSync(join(process.env.PI_CODING_AGENT_DIR ?? "", "model-routing.json"));
		assert.throws(
			() => getEffectiveAgentDefinitions(cwd, { trustedProjectCwd: null }),
			/model routing could not be read.*model-routing\.json/,
		);
	});

	void it("until counts through the named day, local time, then the agent files count again", () => {
		assert.notEqual(parseModelRouting(untilText("2026-12-25"), "f", NOW), null);
		assert.equal(parseModelRouting(untilText("2026-12-24"), "f", NOW), null);
		assert.notEqual(parseModelRouting(untilText("2026-12-25T12:01"), "f", NOW), null);
		assert.equal(parseModelRouting(untilText("2026-12-25T12:00"), "f", NOW), null);
	});

	void it("a routed model missing from the registry is refused at launch; an explicit launch model still wins", async () => {
		const cwd = agentRoot('{"agents":{"checker":"anthropic/opus-9"}}');
		const checker = getEffectiveAgentDefinitions(cwd, { trustedProjectCwd: null }).find((d) => d.name === "checker");
		const base = { name: "c", task: "t", title: "C", agent: "checker" };
		const agentDefs = { ...checker, cwdBase: cwd };
		const sessions = join(cwd, "sessions");

		await assert.rejects(
			buildChildLaunchPlan({
				params: base,
				agentDefs,
				parentCwd: cwd,
				parentSessionDir: sessions,
				modelRegistry: REGISTRY,
			}),
			/Unknown model override 'anthropic\/opus-9'/,
		);

		const explicit = await buildChildLaunchPlan({
			params: { ...base, model: "cpa/opus-56" },
			agentDefs,
			parentCwd: cwd,
			parentSessionDir: sessions,
			modelRegistry: REGISTRY,
		});

		assert.equal(explicit.effectiveModel, "cpa/opus-56");
	});
});

void describe("model routing without typebox", () => {
	const inputs = [
		{},
		{ until: "2026-12-31", account: "anthropic", agents: { worker: "cpa/opus-56:medium" }, note: "n" },
		{ until: "2026-12-31T09:30" },
		{ until: "28.12.2026" },
		{ until: 5 },
		{ account: "-bad" },
		{ account: "ok.acct_1" },
		{ account: ["anthropic"] },
		{ agents: { worker: "opus-56" } },
		{ agents: { worker: "cpa/opus 56" } },
		{ agents: { worker: 3 } },
		{ agents: [] },
		{ agents: "cpa/opus-56" },
		{ note: 1 },
		{ agent: {} },
		[],
		null,
		"text",
		7,
	];

	void it("accepts and rejects the same files as the typebox schema, and reads the same routing", () => {
		for (const input of inputs) {
			const text = JSON.stringify(input);
			let typeboxResult: string;

			try {
				const routing = parseModelRouting(text, "/r/model-routing.json", new Date(2026, 0, 1));

				typeboxResult = JSON.stringify(routing && { account: routing.account, agents: [...routing.agents] });
			} catch (error) {
				typeboxResult = "rejected";
				assert.match(String(error), /model routing is malformed/, text);
			}

			const manual = checkRoutingWithoutTypebox(JSON.parse(text));

			const manualResult =
				"problem" in manual
					? "rejected"
					: JSON.stringify({ account: manual.file.account, agents: Object.entries(manual.file.agents ?? {}) });

			assert.equal(manualResult, typeboxResult, text);
		}
	});
});
