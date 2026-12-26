import { cleanMailText } from "../mail/clean_text";
import { canonicalSubject, decisionFollowUpKey, questionReplyKey } from "../mail/correlation";
import type { AbuseEvent, AbuseMailMessage, Job } from "../schema";

export const ANSWER_APPROVED = "operator.answer_approved";
export const PROVIDER_TASK_REVIEWED = "operator.task_reviewed";
export const questionTaskKey = (id: bigint) => `question:${id}`;

type Question = Pick<AbuseMailMessage, "routeId" | "id" | "direction" | "classification" | "messageId" | "subject" | "textBody" | "occurredAt">;
type Correspondence = Question & Pick<AbuseMailMessage, "correlationKey" | "inReplyTo" | "status">;

/** A provider can repeat the same question by API and email and quote the
 * original report differently. Preserve the earliest stored identity so
 * receiving a copy out of order cannot reopen a settled task. */
export function distinctProviderQuestions<T extends Question>(messages: readonly T[]): T[] {
	const seen = new Set<string>();
	const questions = messages
		.filter((message) => message.direction === "inbound" && message.classification === "needs_more_information")
		.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	return questions.filter((message) => {
		const main = cleanMailText(message.textBody ?? "").main.replace(/\s+/g, " ").trim();
		const content = main || canonicalSubject(message.subject);
		const keys = [
			...(message.messageId ? [`${message.routeId}:id:${message.messageId}`] : []),
			...(content ? [`${message.routeId}:text:${content}`] : []),
		];
		if (keys.some((key) => seen.has(key))) return false;
		for (const key of keys) seen.add(key);
		return true;
	});
}

/** One automated decision can only answer the question that triggered it.
 * A later, distinct request needs an operator, who answers it by message ID. */
export function questionsForReview(
	messages: readonly Correspondence[],
	followUp: { status: Job["status"]; messageId: string | null } | undefined,
	confirmedByLiveness: boolean,
) {
	const questions = distinctProviderQuestions(messages);
	if (!questions.length) return [];
	const first = questions[0]!;
	const sent = messages.filter((message) => message.direction === "outbound" && message.status !== "failed");
	const failedOutbound = messages.filter((message) => message.direction === "outbound" && message.status === "failed");
	const automated = sent.findLast((answer) => answer.correlationKey === decisionFollowUpKey(first.routeId, "needs_more_information"));
	const trigger = questions.find((question) => question.messageId && question.messageId === automated?.inReplyTo)
		?? questions.find((question) => String(question.id) === followUp?.messageId) ?? first;
	const claimed = followUp?.status === "queued" || followUp?.status === "running";
	const action = messages.findLast((message) => message.direction === "inbound" && message.classification === "action_taken");
	return questions.flatMap((question) => {
		if (action && action.occurredAt >= question.occurredAt) return [];
		const replyKey = questionReplyKey(question.routeId, question.id);
		const hasFailedOperatorAnswer = failedOutbound.some((message) => message.correlationKey === replyKey);
		if (question === trigger && !hasFailedOperatorAnswer && (claimed || confirmedByLiveness)) return [];
		const answer = sent.findLast((message) => message.correlationKey === replyKey
			|| (question.messageId && message.inReplyTo === question.messageId)) ?? (question === trigger ? automated : undefined);
		if (answer?.status === "sent") return [];
		const previous = sent.findLast((message) => message.status === "sent"
			&& (message === automated || message.correlationKey?.startsWith("follow-up:")));
		return [{
			question,
			pending: Boolean(answer) || (!hasFailedOperatorAnswer && question === trigger && followUp?.status === "unknown_external_state"),
			previousAnswer: previous?.textBody ? cleanMailText(previous.textBody).main : undefined,
		}];
	});
}

/** A follow-up job can be backfilled after a deployment. Once the operator
 * has taken responsibility for its question, leave that answer to them. */
export function questionReviewedByOperator(routeId: bigint, messageId: bigint | undefined, messages: readonly Question[], events: readonly AbuseEvent[]): boolean {
	const questions = distinctProviderQuestions(messages.filter((message) => message.routeId === routeId));
	const original = questions.find((question) => question.id === messageId) ?? questions[0];
	if (!original) return false;
	const key = questionTaskKey(original.id);
	return events.some((event) => event.routeId === routeId && event.data.key === key
		&& (event.eventType === PROVIDER_TASK_REVIEWED || event.eventType === ANSWER_APPROVED));
}
