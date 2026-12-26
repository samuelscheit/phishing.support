import type { AnalysisClient } from "../analysis/run";

/** Answers the free-form analysis with text and the classification with `verdict`. */
export function mailModel(verdict: Record<string, unknown> | string, prompts: string[] = [], beforeAnswer?: (classification: boolean) => void | Promise<void>): AnalysisClient {
	let call = 0;
	return {
		responses: {
			create: async (options: { input: unknown; text?: unknown }) => {
				prompts.push(JSON.stringify(options.input));
				await beforeAnswer?.(!!options.text);
				const text = options.text ? (typeof verdict === "string" ? verdict : JSON.stringify(verdict)) : "Synthetic analysis of the supplied email.";
				call++;
				return (async function* () {
					yield { type: "response.completed", response: { id: `response-${call}`, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { total_tokens: 10 } } };
				})();
			},
		},
	} as unknown as AnalysisClient;
}
