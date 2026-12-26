import { Stream } from "openai/streaming";
import { ResponseStreamEvent } from "openai/resources/responses/responses.mjs";
import { AnalysisRunsEntity } from "../db/entities/analysis_runs";
import type { WriteGuard } from "../db/guard";
import { publishEvent } from "../event/event_transport";
import { extractResponseOutputText, parseResponseJson } from "../openai/response";
import { errorText } from "../util/error_text";

export class AnalysisStreamAttemptError extends Error {
	readonly emittedOutput: boolean;

	constructor(message: string, options: { cause: unknown; emittedOutput: boolean }) {
		super(message, { cause: options.cause });
		this.name = "AnalysisStreamAttemptError";
		this.emittedOutput = options.emittedOutput;
	}
}

/**
 * Consumes an OpenAI stream, logs it to stdout, publishes it on the in-process event bus,
 * and persists the final result to the analysis_runs table.
 */
export async function logAndPersistStream(response: Stream<ResponseStreamEvent>, runId: bigint, topics?: (bigint | undefined)[], assertCurrent?: WriteGuard) {
	const emitEvent = (opts: any) =>
		Promise.all(
			(topics || [runId]).map(async (runId) => {
				if (!runId) return;

				const topic = `run:${runId}`;
				await publishEvent(topic, opts);
			})
		);

	let emittedOutput = false;
	try {
		for await (const chunk of response) {
			if (chunk.type === "response.output_text.delta" || chunk.type === "response.output_text.done") {
				emittedOutput = true;
			}

			// Fan out everything to ZeroMQ
			await emitEvent(chunk);

			// Regular logging to stdout
			if (chunk.type === "response.output_text.delta") {
				process.stdout.write(chunk.delta);
			} else if (chunk.type === "response.reasoning_summary_text.delta") {
				process.stdout.write(chunk.delta);
			} else if (chunk.type === "response.failed") {
				const err = chunk.response?.error;
				const detail = err?.message || `Model response failed (status: ${chunk.response?.status ?? "failed"}).`;
				throw Object.assign(new Error(detail), {
					...(err?.code ? { code: err.code } : {}),
					...(err ? { error: err } : {}),
				});
			} else if (chunk.type === "error") {
				const detail = chunk.message || "Model response stream emitted an error event.";
				throw Object.assign(new Error(detail), {
					...(chunk.code ? { code: chunk.code } : {}),
					...(chunk.param ? { param: chunk.param } : {}),
				});
			} else if (chunk.type === "response.incomplete") {
				const err = chunk.response?.error;
				const reason = chunk.response?.incomplete_details?.reason;
				const detail = err?.message || (reason ? `Model response incomplete (${reason}).` : "Model response incomplete.");
				throw Object.assign(new Error(detail), {
					...(err?.code ? { code: err.code } : {}),
					...(err ? { error: err } : {}),
				});
			} else if (chunk.type === "response.completed") {
				// Do not retry a locally failed post-processing step after the
				// provider has delivered generated output.
				emittedOutput = true;
				const output_text = extractResponseOutputText(chunk.response);
				let output_parsed = null;

				if (chunk.response.status !== "completed") {
					throw new Error(`Model response completed with status ${chunk.response.status}.`);
				}

				try {
					output_parsed = parseResponseJson(chunk.response, output_text);
				} catch {
					// For non-JSON expected outputs, this is fine.
				}

				const result = {
					...chunk.response,
					output_text,
					output_parsed,
				};

				// Persist final result to DB
				await AnalysisRunsEntity.complete(runId, result.output, result.usage?.total_tokens, assertCurrent);

				await emitEvent({ type: "run.completed", result });

				return result;
			}
		}

		throw new Error("Stream ended without completion");
	} catch (error) {
		if (error instanceof AnalysisStreamAttemptError) throw error;
		throw new AnalysisStreamAttemptError(`Analysis stream failed: ${errorText(error)}`, {
			cause: error,
			emittedOutput,
		});
	}
}
