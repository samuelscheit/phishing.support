import { cleanMailText, type CleanMailText } from "../mail/clean_text";
import { providerApiCorrelationKey } from "../mail/correlation";
import type { AbuseMailClassification, AbuseMailMessage, AbuseProviderRoute } from "../schema";
import { getProviderSubmissionProvider } from "./submission_registry_default";
import type { ProviderDecision } from "./submission_contracts";

export type ReadMessage = {
	/** A review state the provider's API reported ("accepted", "denied" with its reason), recorded by our poll: no message of the provider's own. */
	providerState: { state: string; detail: string | null } | null;
	/** The body as clean text; null for a review-state record or an empty body. */
	text: CleanMailText | null;
	/** What the provider decided, as this inbound message or state says it, read by the provider's own rules. */
	decision: ProviderDecision | undefined;
};

/** A stored message as its provider means it: a review-state record told apart from a message, its text cleaned, and the decision it states. */
export function readProviderMessage(
	route: Pick<AbuseProviderRoute, "providerRegistryKey">,
	message: Pick<AbuseMailMessage, "direction" | "correlationKey" | "subject" | "textBody">,
): ReadMessage {
	const provider = getProviderSubmissionProvider(route.providerRegistryKey);
	const providerState = message.correlationKey?.startsWith(providerApiCorrelationKey(route.providerRegistryKey, "status:"))
		? { state: (message.subject ?? "").replace(/^Report status:\s*/, ""), detail: message.textBody || null }
		: null;
	const text = !providerState && message.textBody?.trim() ? cleanMailText(message.textBody) : null;
	const decision = message.direction !== "inbound" || !provider?.decisionOf ? undefined
		: providerState ? provider.decisionOf({ state: providerState.state, ...(providerState.detail ? { detail: providerState.detail } : {}) })
		: text ? provider.decisionOf({ text: text.main }) : undefined;
	return { providerState, text, decision };
}

/** A decision in the terms answers are stored in: an action, a refusal or "no threat", or a receipt. */
export function verdictOfDecision(decision: ProviderDecision | undefined): AbuseMailClassification | undefined {
	switch (decision?.outcome) {
		case "action_taken": return "action_taken";
		case "no_threat":
		case "declined": return "rejected";
		case "received": return "acknowledged";
		default: return undefined;
	}
}

/**
 * The classification a provider's own rules give an inbound message or
 * review-state record: the decision `decisionOf` reads in it, else the
 * provider's `reviewVerdicts` entry for a review state. Undefined when they
 * read none, so a notification goes to the reply classifier instead of
 * passing for a receipt.
 */
export function providerVerdict(
	route: Pick<AbuseProviderRoute, "providerRegistryKey">,
	message: Pick<AbuseMailMessage, "direction" | "correlationKey" | "subject" | "textBody">,
): AbuseMailClassification | undefined {
	const { providerState, decision } = readProviderMessage(route, message);
	return verdictOfDecision(decision) ?? (providerState ? getProviderSubmissionProvider(route.providerRegistryKey)?.reviewVerdicts?.[providerState.state] : undefined);
}
