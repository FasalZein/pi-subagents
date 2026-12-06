import { rmSync } from "node:fs";
import { getEffectiveAgentDefinitions, loadAgentCatalog } from "../../src/agents/definitions.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	resetSubagentStateForTest,
	writeFileSync,
} from "../support/index.ts";

// The catalog keeps parse results between loads; these cover that a load still
// reflects the files on disk and hands out objects the caller owns.
describe("agent catalog cache", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	function setup() {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		return { agentsDir, projectCwd: join(dir, "project") };
	}

	it("shows an agent file edited, added, broken, fixed or removed after a load on the next load", () => {
		const { agentsDir, projectCwd } = setup();
		const file = join(agentsDir, "alpha.md");
		writeFileSync(file, "---\nname: alpha\ndescription: one\n---\n\nBody.");
		assert.equal(getEffectiveAgentDefinitions(projectCwd)[0]?.description, "one");

		// Same size, written right after the load: only the content differs.
		writeFileSync(file, "---\nname: alpha\ndescription: two\n---\n\nBody.");
		assert.equal(getEffectiveAgentDefinitions(projectCwd)[0]?.description, "two");

		writeFileSync(join(agentsDir, "beta.md"), "---\nname: beta\n---\n\nBody.");
		assert.deepEqual(
			getEffectiveAgentDefinitions(projectCwd).map((agent) => agent.name),
			["alpha", "beta"],
		);

		writeFileSync(file, "---\nname: alpha\ntimeout: soon\n---\n\nBody.");
		const broken = loadAgentCatalog(projectCwd);
		assert.equal(broken.lookup("alpha")?.kind, "malformed");
		assert.deepEqual(
			broken.malformedFiles.map((entry) => entry.name),
			["alpha"],
		);

		writeFileSync(file, "---\nname: alpha\ntimeout: 30\n---\n\nBody.");
		const fixed = loadAgentCatalog(projectCwd);
		assert.equal(fixed.lookup("alpha")?.kind, "agent");
		assert.deepEqual(fixed.malformedFiles, []);

		rmSync(file);
		assert.deepEqual(
			getEffectiveAgentDefinitions(projectCwd).map((agent) => agent.name),
			["beta"],
		);
	});

	it("hands each load its own definition objects", () => {
		const { agentsDir, projectCwd } = setup();
		writeFileSync(join(agentsDir, "alpha.md"), "---\nname: alpha\nvisible-to: root\n---\n\nBody.");
		const [first] = getEffectiveAgentDefinitions(projectCwd);
		first.visibleTo?.push("intruder");
		first.description = "changed by a caller";
		const [second] = getEffectiveAgentDefinitions(projectCwd);
		assert.deepEqual(second.visibleTo, ["root"]);
		assert.equal(second.description, undefined);
	});
});
