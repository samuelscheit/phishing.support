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
	test("marks dead CDP/browser sessions as failed when the last non-terminal browser action failed with session death", () => {
		// Agent gave up via `fail` after CDP connection closed.
		expect(interpretTaskResult({
			status: "failed",
			summary: "Could not interact with the page.",
			steps: [step([{ tool: "click", ok: false, output: "error: CDP connection is closed" }]), step([{ tool: "fail", ok: true, output: "accepted" }])],
		})).toEqual({ state: "failed", reason: "error: CDP connection is closed" });

		// Agent called `fail` right after Session closed.
		expect(interpretTaskResult({
			status: "failed",
			summary: "Could not proceed with the page.",
			steps: [
				step([{ tool: "click", ok: false, output: "error: Session closed" }]),
				step([{ tool: "fail", ok: true, output: "accepted" }]),
			],
		})).toEqual({ state: "failed", reason: "error: Session closed" });

		// Agent called `needs_input` right after WebSocket died on a browser action.
		expect(interpretTaskResult({
			status: "needs_input",
			summary: "needs input",
			question: "Please reload.",
			steps: [
				step([{ tool: "observe", ok: false, output: "WebSocket is not open: readyState 3" }]),
				step([{ tool: "needs_input", ok: true, output: "accepted" }]),
			],
		})).toEqual({ state: "failed", reason: "WebSocket is not open: readyState 3" });
	});

	test("never overrides a successful done result, ignores page text in summaries, and excludes recoverable document-replacement errors", () => {
		// Successful `done` result is never overridden even if prose mentions session/target text.
		expect(interpretTaskResult({
			status: "done",
			summary: "The page says Session not found and Target closed.",
			result: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "The page says Session not found." },
			steps: [step([{ tool: "done", ok: true, output: "accepted" }])],
		})).toEqual({
			state: "completed",
			output: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "The page says Session not found." },
		});

		// Agent gave up because site text said "Session not found" while browser actions succeeded.
		expect(interpretTaskResult({
			status: "failed",
			summary: "The page says Session not found.",
			steps: [
				step([{ tool: "click", ok: true, output: "clicked button" }]),
				step([{ tool: "fail", ok: true, output: "accepted" }]),
			],
		})).toEqual({
			state: "completed",
			output: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "The page says Session not found." },
		});

		// Recoverable document-replacement errors (`Cannot find context`, `Navigating frame was detached`) are not session death.
		expect(interpretTaskResult({
			status: "failed",
			summary: "Page navigated away.",
			steps: [
				step([{ tool: "click", ok: false, output: "Protocol error (Runtime.evaluate): Cannot find context with specified id" }]),
				step([{ tool: "fail", ok: true, output: "accepted" }]),
			],
		})).toEqual({
			state: "completed",
			output: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "Page navigated away." },
		});

		expect(interpretTaskResult({
			status: "failed",
			summary: "The form rejected the synthetic password three times.",
			steps: [step([{ tool: "fail", ok: true, output: "accepted" }])],
		})).toEqual({
			state: "completed",
			output: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "The form rejected the synthetic password three times." },
		});
	});
});
