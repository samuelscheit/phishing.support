import type { ResponseCreateParamsStreaming, ResponseInputItem } from "openai/resources/responses/responses.mjs";
import type OpenAI from "openai";

import { analysisRetryDelayMs, describeAnalysisError, isRetryableAnalysisError } from "./retry";
import { AnalysisStreamAttemptError, logAndPersistStream } from "./stream_artifact";
import { AnalysisRunsEntity } from "../db/entities/analysis_runs";
import { getDb, type DbExecutor } from "../db";
import type { WriteGuard } from "../db/guard";
import type { AnalysisRunKind } from "../db/schema";
import { sleep } from "../util/sleep";
import { getOpenAIClient } from "../openai/client";
import { publishEvent } from "../event/event_transport";

const MAX_ANALYSIS_ATTEMPTS = Math.max(1, Number.parseInt(process.env.OPENAI_ANALYSIS_MAX_ATTEMPTS ?? "3", 10) || 3);

export type AnalysisClient = Pick<OpenAI, "responses">;

function retryDiagnostic(error: unknown, attempts: number, emittedOutput: boolean) {
	return {
		attempts,
		emittedOutput,
		lastError: describeAnalysisError(error),
		failedAt: new Date().toISOString(),
	};
}

export async function runStreamedAnalysisRun(
	params: { submissionId: bigint; options: ResponseCreateParamsStreaming; analysisKind: AnalysisRunKind },
	dependencies: { client?: AnalysisClient; signal?: AbortSignal; assertCurrent?: WriteGuard; onCreated?: (tx: DbExecutor, runId: bigint) => void } = {},
) {
	if (params.options.stream !== true) {
		throw new Error("runStreamedAnalysisRun requires options.stream === true");
	}

	const inputForDb: Array<ResponseInputItem> | undefined = Array.isArray(params.options.input)
		? (params.options.input as Array<ResponseInputItem>)
		: undefined;

	const { signal, assertCurrent } = dependencies;
	const runId = await AnalysisRunsEntity.create(params.submissionId, params.analysisKind, inputForDb, dependencies);

	const topics = [runId, params.submissionId];
	const emit = (event: Record<string, unknown>) =>
		Promise.all(topics.map((topic) => publishEvent(`run:${topic}`, event)));

	await emit({ type: "run.created", runId });
	await emit({ type: "run.started", runId });

	for (let attempt = 1; attempt <= MAX_ANALYSIS_ATTEMPTS; attempt += 1) {
		let emittedOutput = false;
		try {
			params.options.stream = true;
			signal?.throwIfAborted();
			assertCurrent?.(await getDb());
			const stream = await (dependencies.client ?? getOpenAIClient()).responses.create(params.options, { signal });
			assertCurrent?.(await getDb());
			const result = await logAndPersistStream(stream, runId, topics, assertCurrent);
			return { runId, result };
		} catch (error) {
			assertCurrent?.(await getDb());
			if (error instanceof AnalysisStreamAttemptError) emittedOutput = error.emittedOutput;
			const retryable = !emittedOutput && isRetryableAnalysisError(error);
			const exhausted = attempt === MAX_ANALYSIS_ATTEMPTS;

			if (!retryable || exhausted) {
				const diagnostic = retryDiagnostic(error, attempt, emittedOutput);
				console.error("Analysis stream failed permanently", diagnostic, error);
				await AnalysisRunsEntity.fail(runId, diagnostic, assertCurrent);
				await emit({ type: "run.failed", runId, error: diagnostic.lastError, diagnostic });
				throw error;
			}

			const delayMs = analysisRetryDelayMs(attempt);
			const diagnostic = retryDiagnostic(error, attempt, emittedOutput);
			console.warn("Retrying transient analysis stream failure", { ...diagnostic, delayMs });
			await AnalysisRunsEntity.update(runId, { data: { retry: { ...diagnostic, nextAttempt: attempt + 1, delayMs } } }, assertCurrent);
			await emit({ type: "run.retrying", runId, attempt: attempt + 1, maxAttempts: MAX_ANALYSIS_ATTEMPTS, delayMs, error: diagnostic.lastError });
			await sleep(delayMs);
		}
	}

	throw new Error("Analysis retry loop ended unexpectedly.");
}
