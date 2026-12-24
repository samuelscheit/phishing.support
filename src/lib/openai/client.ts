/** The OpenAI client and the model every analysis uses. */
import OpenAI from "openai";

import { fitRequestImages } from "./image_input";

export const defaultResponseModel = process.env.OPENAI_MODEL || "gpt-5.5";
export const defaultReasoning = {
	effort: "xhigh",
	summary: "detailed",
} as const;

/**
 * Builds the Responses client only when an analysis actually starts.
 *
 * Route modules are evaluated during `next build`; constructing the OpenAI
 * client there makes the image build depend on a runtime-only API key. Keeping
 * this boundary lazy also produces a clear operational error when a deployed
 * worker receives an analysis request without credentials.
 */
export function getOpenAIClient(): OpenAI {
	const client = buildClient();
	if (!client) throw new Error("OPENAI_API_KEY is required to run AI analysis.");
	return client;
}

/**
 * Output limit of the short optional calls (summaries, classifications, form
 * facts). Reasoning counts toward it, so it bounds a runaway answer and leaves
 * room to think; the answer's own length is set by each prompt and schema.
 */
export const SHORT_ANSWER_MAX_OUTPUT_TOKENS = 4_000;

/** Bound on each optional call (report drafting, reply classification). */
const OPTIONAL_CALL_TIMEOUT_MS = 45_000;

/**
 * A bounded client for report drafting and reply classification. Unlike the
 * analyser, these calls are optional: a missing key yields no client and a
 * failing model falls back to deterministic text instead of blocking a report.
 */
export function optionalOpenAIClient(): OpenAI | undefined {
	return buildClient(OPTIONAL_CALL_TIMEOUT_MS);
}

/** The client of every model call: no request it sends carries a picture the models refuse (`fitRequestImages`). */
class FittingOpenAI extends OpenAI {
	protected override async prepareOptions(options: Parameters<OpenAI["buildRequest"]>[0]): Promise<void> {
		await super.prepareOptions(options);
		options.body = await fitRequestImages(options.body);
	}
}

function buildClient(timeout?: number): OpenAI | undefined {
	const apiKey = process.env.OPENAI_API_KEY?.trim();
	if (!apiKey) return undefined;
	return new FittingOpenAI({ apiKey, baseURL: process.env.OPENAI_API_BASE_URL?.trim() || "https://api.openai.com/v1", ...(timeout ? { timeout } : {}) });
}
