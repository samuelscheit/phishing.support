import type { AnalysisClient } from "../../analysis/run";

/** A model response stream for recorded navigation tests. A classifier supplies 'text', a narrative does not. */
export function scriptedModel(answer: (request: { text?: unknown }, call: number) => string): AnalysisClient {
	let calls = 0;
	return {
		responses: {
			create: async (request: { text?: unknown }) => {
				const call = ++calls;
				const text = answer(request, call);
				return (async function* () {
					yield {
						type: "response.completed",
						response: {
							id: `response-${call}`,
							status: "completed",
							output: [{ type: "message", content: [{ type: "output_text", text }] }],
							usage: { total_tokens: 10 },
						},
					};
				})();
			},
		},
	} as unknown as AnalysisClient;
}

/** Recorded classification and narrative for submission 373426928255766528. */
export function phishingModel(): AnalysisClient {
	const verdict = JSON.stringify({ finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign In Email or phone number Password", collectionFieldRefs: ["f1", "f2"], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false });
	return scriptedModel((_, call) => call === 1 ? verdict : "The captured page impersonates Netflix and asks for an email and password.");
}

/** Harmless Wikipedia landing page in submission 376291398434951215. */
export function benignModel(): AnalysisClient {
	const verdict = JSON.stringify({ finding: "benign", phishingBasis: "none", evidenceQuote: "", collectionFieldRefs: [], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false });
	return scriptedModel((request) => request.text ? verdict : "The page is a Wikipedia language and search landing page.");
}
