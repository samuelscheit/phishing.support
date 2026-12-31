import { describe, expect, test } from "bun:test";

import { AnalysisRunsEntity } from "../db/entities/analysis_runs";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { llmRateLimitRetryAfterMs } from "../openai/rate_limit";
import { type AnalysisClient, runStreamedAnalysisRun } from "./run";
import { AnalysisStreamAttemptError, logAndPersistStream } from "./stream_artifact";

useTemporaryDatabase();

describe("streamed analysis retry boundary", () => {
	test("retries a provider error delivered after HTTP acceptance", async () => {
		const submissionId = await SubmissionsEntity.create({
			id: 1n,
			kind: "email",
			data: { kind: "email" },
			dedupeKey: "analysis-run-retry",
		});
		let calls = 0;
		const client = {
			responses: {
				create: async () => {
					calls += 1;
					if (calls === 1) {
						return (async function* () {
							yield { type: "response.created" };
							throw new Error("An error occurred while processing your request. request id retry-test");
						})();
					}

					return (async function* () {
						yield {
							type: "response.completed",
							response: {
								id: "response_after_retry",
								status: "completed",
								output: [{ type: "message", content: [{ type: "output_text", text: "analysis recovered" }] }],
								usage: { total_tokens: 11 },
							},
						};
					})();
				},
			},
		} as unknown as AnalysisClient;

		const result = await runStreamedAnalysisRun(
			{
				submissionId,
				analysisKind: "analysis",
				options: { stream: true, model: "gpt-5.5", input: "retry this" },
			},
			{ client },
		);
		expect(calls).toBe(2);
		expect(result.result.output_text).toBe("analysis recovered");
		const persistedRun = (await AnalysisRunsEntity.listForSubmission(submissionId))[0];
		expect(persistedRun).toMatchObject({ status: "completed", tokensUsed: 11, analysisKind: "analysis" });
	});

	test("retries a stream that broke off in the middle of its answer", async () => {
		// Production case 394419486616195964 (rbxtool.to, 2026-12-24): one dropped connection failed the case for good.
		const submissionId = await SubmissionsEntity.create({ id: 1n, kind: "email", data: { kind: "email" }, dedupeKey: "analysis-run-broken-stream" });
		let calls = 0;
		const client = { responses: { create: async () => {
			calls += 1;
			const broken = calls === 1;
			return (async function* () {
				yield { type: "response.output_text.delta", delta: "half an ans" };
				if (broken) throw new Error("Codex websocket closed without response.completed");
				yield { type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "whole answer" }] }], usage: { total_tokens: 3 } } };
			})();
		} } } as unknown as AnalysisClient;
		const { result } = await runStreamedAnalysisRun({ submissionId, analysisKind: "analysis", options: { stream: true, model: "gpt-5.5", input: "x" } }, { client });
		expect(calls).toBe(2);
		expect(result.output_text).toBe("whole answer");
	});

	test("an answer that arrived whole is never asked for again, whatever fails after it", async () => {
		const submissionId = await SubmissionsEntity.create({ id: 1n, kind: "email", data: { kind: "email" }, dedupeKey: "analysis-run-delivered" });
		let calls = 0;
		const client = { responses: { create: async () => {
			calls += 1;
			return (async function* () {
				yield { type: "response.completed", response: { id: "r", status: "server_error", output: [] } };
			})();
		} } } as unknown as AnalysisClient;
		await expect(runStreamedAnalysisRun({ submissionId, analysisKind: "analysis", options: { stream: true, model: "gpt-5.5", input: "x" } }, { client })).rejects.toThrow("server_error");
		expect(calls).toBe(1);
	});

	test("preserves structured response.failed rate-limit errors so llmRateLimitRetryAfterMs extracts the cooldown delay", async () => {
		const submissionId = await SubmissionsEntity.create({
			id: 2n,
			kind: "email",
			data: { kind: "email" },
			dedupeKey: "analysis-run-response-failed",
		});
		const runId = await AnalysisRunsEntity.create(submissionId, "analysis");
		const stream = (async function* () {
			yield { type: "response.created" };
			yield {
				type: "response.failed",
				response: {
					id: "resp_failed_rate_limit",
					status: "failed",
					error: {
						code: "rate_limit_exceeded",
						message: "Rate limit exceeded; retry in 900s",
					},
				},
			};
		})();

		let caught: unknown;
		try {
			await logAndPersistStream(stream as never, runId, [runId, submissionId]);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(AnalysisStreamAttemptError);
		expect((caught as Error).message).toContain("retry in 900s");
		expect((caught as Error).message).not.toContain("Stream ended without completion");
		expect(llmRateLimitRetryAfterMs(caught)).toBe(900_000);
	});
});
