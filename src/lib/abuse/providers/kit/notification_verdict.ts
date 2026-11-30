import type { AbuseMailClassification } from "../../schema";
import type { ProviderDecision, ProviderDecisionSource } from "../submission_contracts";

/**
 * A notification's verdict in the reply classifier's terms, from the decision
 * the provider's own rules read in it: an action is its acknowledgement, a
 * finding of no threat or a refusal its rejection. A notification without a
 * decision is a receipt, which `ProviderInboundMail.verdictOf` leaves open.
 */
export function notificationVerdict(decide: (source: ProviderDecisionSource) => ProviderDecision | undefined): (text: string) => AbuseMailClassification | undefined {
	return (text) => {
		const outcome = decide({ text })?.outcome;
		return outcome === "action_taken" ? "acknowledged" : outcome === "no_threat" || outcome === "declined" ? "rejected" : undefined;
	};
}
