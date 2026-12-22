import { describe, expect, test } from "bun:test";

import type { StepLog } from "../browser/task/agent";
import { interpretTaskResult } from "./agent";

const step = (actions: Array<{ tool: string; ok: boolean; output: string }>): StepLog => ({
	step: 1,
	url: "https://example.test/",
	title: "Example",
	thought: "",
	actions: actions.map((a) => ({ ...a, args: {} })),
	usage: { inputTokens: 0, outputTokens: 0 },
	durationMs: 10,
});

describe("interpretTaskResult", () => {
	test("marks dead CDP/browser sessions as failed even when the agent ended via fail, done, or needs_input", () => {
		// Agent gave up via `fail` after CDP connection closed.
		expect(interpretTaskResult({
			status: "failed",
			summary: "CDP connection is closed; cannot interact with the page.",
			steps: [step([{ tool: "click", ok: false, output: "error: CDP connection is closed" }]), step([{ tool: "fail", ok: true, output: "accepted" }])],
		})).toEqual({ state: "failed", reason: "CDP connection is closed; cannot interact with the page." });

		// Agent called `done` with a target-closed reason.
		expect(interpretTaskResult({
			status: "done",
			summary: "Finished",
			result: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "Browser stopped: Target closed" },
			steps: [step([{ tool: "done", ok: true, output: "accepted" }])],
		})).toEqual({ state: "failed", reason: "Browser stopped: Target closed" });

		// Agent called `fail` with a generic summary right after an unrecovered detached-frame / closed-session action.
		expect(interpretTaskResult({
			status: "failed",
			summary: "Could not proceed with the page.",
			steps: [
				step([{ tool: "click", ok: false, output: "error: Session closed" }]),
				step([{ tool: "fail", ok: true, output: "accepted" }]),
			],
		})).toEqual({ state: "failed", reason: "error: Session closed" });

		// Agent called `needs_input` after WebSocket died.
		expect(interpretTaskResult({
			status: "needs_input",
			summary: "needs input",
			question: "Cannot continue because WebSocket is not open.",
			steps: [step([{ tool: "needs_input", ok: true, output: "accepted" }])],
		})).toEqual({ state: "failed", reason: "Cannot continue because WebSocket is not open." });
	});

	test("keeps normal agent completion, give-up, and recovered transient frame detaches as completed", () => {
		expect(interpretTaskResult({
			status: "failed",
			summary: "The form rejected the synthetic password three times.",
			steps: [step([{ tool: "fail", ok: true, output: "accepted" }])],
		})).toEqual({
			state: "completed",
			output: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "The form rejected the synthetic password three times." },
		});

		// A mid-walk detached frame that recovered with a later successful action is a valid completed walk.
		expect(interpretTaskResult({
			status: "done",
			summary: "Reached login page.",
			result: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "Reached login page." },
			steps: [
				step([{ tool: "click", ok: false, output: "error: Navigating frame was detached" }]),
				step([{ tool: "click", ok: true, output: "clicked button" }]),
				step([{ tool: "done", ok: true, output: "accepted" }]),
			],
		})).toEqual({
			state: "completed",
			output: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "Reached login page." },
		});
	});
});
