import { describe, it } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import {
	exceedsResumeContextLimit,
	formatContextLimitHandoff,
	latestResumeContextTokens,
	RESUME_CONTEXT_LIMIT,
} from "../resume-context-limit.ts";
import type { JsonObject } from "../session-json.ts";
import { assert } from "../../../test/support/index.ts";

const RUNS = { testCases: 300 };

type Step =
	| { kind: "reply"; tokens: number; split: boolean }
	| { kind: "zero" }
	| { kind: "compaction" }
	| { kind: "other" };

const tokenCounts = gs.oneOf(
	gs.integers({ minValue: 1, maxValue: 2_000_000 }),
	gs.integers({ minValue: RESUME_CONTEXT_LIMIT - 3, maxValue: RESUME_CONTEXT_LIMIT + 3 }),
);

function reply(tc: hegel.TestCase) {
	const step: Step = { kind: "reply", tokens: tc.draw(tokenCounts), split: tc.draw(gs.booleans()) };

	return step;
}

function drawSteps(tc: hegel.TestCase, maxSize = 12) {
	const kinds = tc.draw(gs.arrays(gs.sampledFrom(["reply", "zero", "compaction", "other"] as const), { maxSize }));

	return kinds.map((kind) => (kind === "reply" ? reply(tc) : ({ kind } satisfies Step)));
}

function usageOf(tokens: number, split: boolean) {
	if (!split) return { totalTokens: tokens };
	const input = Math.floor(tokens / 2);

	return { input, output: tokens - input, cacheRead: 0, cacheWrite: 0 };
}

function entriesOf(steps: readonly Step[]) {
	const entries: JsonObject[] = [{ type: "session", version: 3, id: "s" }];

	steps.forEach((step, index) => {
		const base = { id: `e${index}`, parentId: index === 0 ? null : `e${index - 1}` };

		if (step.kind === "reply") {
			entries.push({
				...base,
				type: "message",
				message: { role: "assistant", usage: usageOf(step.tokens, step.split) },
			});
		} else if (step.kind === "zero") {
			entries.push({
				...base,
				type: "message",
				message: { role: "assistant", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } },
			});
		} else if (step.kind === "compaction") {
			entries.push({ ...base, type: "compaction", summary: "s" });
		} else {
			entries.push({ ...base, type: "message", message: { role: "user", content: "u" } });
		}
	});

	return entries;
}

function expected(steps: readonly Step[]) {
	const lastCompaction = steps.map((step) => step.kind).lastIndexOf("compaction");
	const replies = steps.slice(lastCompaction + 1).filter((step) => step.kind === "reply");

	return replies.at(-1)?.tokens;
}

void describe("resume context limit", () => {
	void it("reads the last non-zero reply after the last compaction, in any session", () =>
		hegel.test((tc) => {
			const steps = drawSteps(tc);

			assert.equal(latestResumeContextTokens(entriesOf(steps)), expected(steps));
		}, RUNS));

	void it("refuses exactly the sizes above 350,000: 350,000 resumes, 350,001 does not", () =>
		hegel.test((tc) => {
			const tokens = tc.draw(tokenCounts);
			const read = latestResumeContextTokens(entriesOf([{ kind: "reply", tokens, split: tc.draw(gs.booleans()) }]));

			assert.equal(read, tokens);
			assert.equal(exceedsResumeContextLimit(read), tokens > 350_000);
			assert.equal(exceedsResumeContextLimit(350_000), false);
			assert.equal(exceedsResumeContextLimit(350_001), true);
		}, RUNS));

	void it("lets no trailing zero-usage reply hide a large context", () =>
		hegel.test((tc) => {
			const steps = drawSteps(tc);
			const zeros = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }));
			const tail: Step[] = Array.from({ length: zeros }, () => ({ kind: "zero" }));

			assert.equal(
				latestResumeContextTokens(entriesOf([...steps, ...tail])),
				latestResumeContextTokens(entriesOf(steps)),
			);
		}, RUNS));

	void it("forgets every size before a compaction", () =>
		hegel.test((tc) => {
			const before = drawSteps(tc);
			const after = drawSteps(tc).filter((step) => step.kind !== "compaction");
			const read = latestResumeContextTokens(entriesOf([...before, { kind: "compaction" }, ...after]));

			assert.equal(read, latestResumeContextTokens(entriesOf([{ kind: "compaction" }, ...after])));
		}, RUNS));

	void it("reads the active branch only: a reply on an abandoned branch does not count", () =>
		hegel.test((tc) => {
			const abandoned = tc.draw(tokenCounts);
			const kept = tc.draw(tokenCounts);

			const entries: JsonObject[] = [
				{ type: "session", version: 3, id: "s" },
				{ id: "a", parentId: null, type: "message", message: { role: "user", content: "u" } },
				{ id: "b", parentId: "a", type: "message", message: { role: "assistant", usage: { totalTokens: kept } } },
				{ id: "c", parentId: "a", type: "message", message: { role: "assistant", usage: { totalTokens: abandoned } } },
				{ id: "d", parentId: "b", type: "message", message: { role: "user", content: "again" } },
			];

			assert.equal(latestResumeContextTokens(entries), kept);
		}, RUNS));

	void it("lets no compaction on an abandoned branch hide a large current context", () =>
		hegel.test((tc) => {
			const current = tc.draw(tokenCounts);
			const abandonedAfter = drawSteps(tc, 6);

			const entries: JsonObject[] = [
				{ type: "session", version: 3, id: "s" },
				{ id: "root", parentId: null, type: "message", message: { role: "user", content: "u" } },
				{
					id: "kept",
					parentId: "root",
					type: "message",
					message: { role: "assistant", usage: { totalTokens: current } },
				},
				{ id: "gone-compaction", parentId: "root", type: "compaction", summary: "s" },
				...entriesOf(abandonedAfter)
					.slice(1)
					.map((entry, index) =>
						Object.assign(entry, {
							id: `gone-${index}`,
							parentId: index === 0 ? "gone-compaction" : `gone-${index - 1}`,
						}),
					),
				{ id: "leaf", parentId: "kept", type: "message", message: { role: "user", content: "again" } },
			];

			assert.equal(latestResumeContextTokens(entries), current);
		}, RUNS));

	void it("reads entries without ids in file order, with the same answer as the id chain", () =>
		hegel.test((tc) => {
			const steps = drawSteps(tc);
			const withoutIds = entriesOf(steps).map(({ id: _id, parentId: _parentId, ...rest }) => rest);

			assert.equal(latestResumeContextTokens(withoutIds), expected(steps));
		}, RUNS));

	void it("names a new helper, the report and the branch, with its own text for a question", () =>
		hegel.test((tc) => {
			const tokens = tc.draw(gs.integers({ minValue: RESUME_CONTEXT_LIMIT + 1, maxValue: 2_000_000 }));
			const branch = tc.draw(gs.sampledFrom(["w2-resume-limit", "pi-subagents/worker/abc"]));
			const question = tc.draw(gs.booleans());
			const text = formatContextLimitHandoff({ tokens, branch, question });

			assert.match(text, /cannot be resumed/);
			assert.ok(text.includes(`its branch ${branch}`));
			assert.ok(text.includes("the report from its last result"));
			assert.equal(text.includes("this question, your answer"), question);
			assert.doesNotMatch(text, /subagent_resume/);
		}, RUNS));
});
