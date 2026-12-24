import { interruptAckText } from "../interrupt-ack.ts";
import { streakAlertText } from "../repeated-call-alert-text.ts";
import type { RunningSubagent } from "../../types.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { childStateFixture } from "../../../test/support/observation-sessions.ts";

const STILL_RUNNING = { resumed: false as const, stillRunning: { name: "bash", startedAt: 800 } };

const CHILD: RunningSubagent = {
	id: "c1",
	name: "scout",
	task: "t",
	mode: "background",
	executionState: "running",
	deliveryState: "detached",
	parentClosePolicy: "terminate",
	startTime: 0,
	sessionFile: "/tmp/child.jsonl",
};

const DETAILS = {
	alertId: "a",
	id: "c1",
	name: "scout",
	sessionFile: "/tmp/child.jsonl",
	generation: "g",
	tool: "bash",
	args: "{}",
	alert: 1,
	alertsPerTask: 3,
	reason: "same-result" as const,
	count: 4,
};

void describe("advice for a child whose context is above the resume limit", () => {
	void it("an interrupt that did not stop the call names a new helper instead of a resume", () => {
		const above = interruptAckText("scout", "m-00000001", STILL_RUNNING, 5000, true);
		const below = interruptAckText("scout", "m-00000001", STILL_RUNNING, 5000, false);

		assert.doesNotMatch(above, /subagent_resume/);
		assert.match(above, /start a new helper with the report and its branch/);
		assert.match(below, /subagent_resume with the message/);
	});

	void it("a repeated-call alert names a new helper instead of a resume", () => {
		const above = streakAlertText(CHILD, childStateFixture({}), DETAILS, true);
		const below = streakAlertText(CHILD, childStateFixture({}), DETAILS, false);

		assert.doesNotMatch(above, /subagent_resume/);
		assert.match(above, /- Stop it with subagent_kill, then start a new helper/);
		assert.match(below, /subagent_resume it with guidance/);
	});
});
