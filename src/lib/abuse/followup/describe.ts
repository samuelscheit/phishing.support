import { asRecord as record, text } from "../../util/values";

/**
 * What a provider-decision follow-up did, as the case page tells it: whether
 * the agent answered and why, from the event `followup/decision.ts` recorded.
 */
export type DecisionFollowUpSummary = {
	outcome: "replied" | "not_replied" | "failed";
	/** The provider's decision: a short code such as `no_abuse_found`, or its state such as `supplement required`. */
	decision: string;
	/** In the agent's own words: why it answered and what it asked for, why it sent nothing, or that automatic follow-up failed. */
	explanation: string;
	occurredAt: Date;
};

/** A short decision code names the decision; a long remark (Eranet's) is told by the explanation, so its state names it. */
const MAX_DECISION_LABEL = 40;

export function describeDecisionFollowUp(event: { eventType: string; data: unknown; createdAt: Date }): DecisionFollowUpSummary | undefined {
	const data = record(event.data) ?? {};
	const detail = text(data.detail);
	const decision = detail && detail.length <= MAX_DECISION_LABEL ? detail : text(data.state) ?? "decision";
	if (event.eventType === "provider_decision.followed_up") {
		const to = text(data.to) ?? "the provider";
		return { outcome: "replied", decision, explanation: `${text(data.summary) ?? "An answer was sent."} Sent to ${to}.`, occurredAt: event.createdAt };
	}
	if (event.eventType === "provider_decision.not_answered") {
		return { outcome: "not_replied", decision, explanation: text(data.reason) ?? "No answer was sent.", occurredAt: event.createdAt };
	}
	if (event.eventType === "provider_decision.failed") {
		return { outcome: "failed", decision, explanation: "Automatic follow-up failed and requires manual review.", occurredAt: event.createdAt };
	}
	return undefined;
}
