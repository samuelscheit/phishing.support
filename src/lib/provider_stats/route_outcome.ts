import type { AbuseMailClassification, AbuseRouteStatus, AbuseRouteType } from "../abuse/schema";
import { RETRACTION_KEY_PREFIX } from "../abuse/retraction/events";
import { asRecord } from "../util/values";

/**
 * How a provider answered one report, as far as the record shows:
 *
 * - `action_taken`: it said it acted: suspended the domain, blocklisted or
 *   restricted the site. Whether the site went down is the takedown record's.
 * - `acknowledged`: it confirmed receipt or is investigating, and said no
 *   action.
 * - `rejected`: it declined to act.
 * - `not_monitored`: its abuse mailbox answered that nobody reads it.
 * - `needs_more_information`: it asked for more before deciding.
 * - `no_decision`: it answered, but neither acknowledged nor declined.
 * - `no_reply`: the report was delivered and nothing came back.
 * - `bounced`: the report never reached anyone.
 * - `not_delivered`: it was never filed: our side failed, or the provider's
 *   form refused the submission itself (a duplicate, a failed captcha, a
 *   missing field) before anyone looked at the abuse. The provider is not
 *   measured on it.
 * - `pending`: delivery is still in progress.
 */
export const routeVerdicts = ["action_taken", "acknowledged", "rejected", "not_monitored", "needs_more_information", "no_decision", "no_reply", "bounced", "not_delivered", "pending"] as const;
export type RouteVerdict = (typeof routeVerdicts)[number];

/** A bounce timestamps the failed attempt. Only a successful resend can establish delivery. */
export function wasDelivered(verdict: RouteVerdict): boolean {
	return verdict !== "bounced" && verdict !== "not_delivered" && verdict !== "pending";
}

export const PROVIDER_VERDICTS = routeVerdicts.filter(wasDelivered);

/** A notice withdrawing an accusation can never establish delivery of the original report. */
export function outcomeBeforeWithdrawal(facts: RouteFacts, withdrawnAt?: Date): RouteOutcome {
	if (!withdrawnAt) return routeOutcomeOf(facts);
	const messages = facts.messages.filter((message) =>
		message.occurredAt <= withdrawnAt && !message.correlationKey?.startsWith(RETRACTION_KEY_PREFIX));
	const statusChanges = facts.statusChanges.filter((change) =>
		change.at < withdrawnAt || (change.at.getTime() === withdrawnAt.getTime() && change.to !== "canceled"));
	const priorStatus = [...statusChanges]
		.sort((a, b) => a.at.getTime() - b.at.getTime())
		.findLast((change): change is { to: AbuseRouteStatus; at: Date } => Object.hasOwn(UNDELIVERED_AS, change.to))?.to;
	// Once a report is withdrawn only a recorded delivery or receipt predating it can count.
	return routeOutcomeOf({ ...facts, messages, statusChanges, status: priorStatus ?? "canceled" });
}

export type RouteMessageFact = {
	direction: "outbound" | "inbound";
	kind: string;
	status: string;
	classification: AbuseMailClassification | null;
	correlationKey: string | null;
	occurredAt: Date;
};

export type RouteFacts = {
	routeType: AbuseRouteType;
	status: AbuseRouteStatus;
	createdAt: Date;
	/** Every `route.status_changed` event of the route. */
	statusChanges: ReadonlyArray<{ to: string; at: Date }>;
	messages: readonly RouteMessageFact[];
	/** Decisions the follow-up agent looked at and chose not to answer. */
	unansweredDecisions: number;
};

export type RouteOutcome = {
	verdict: RouteVerdict;
	/** When the report reached the provider; undefined when it never did. */
	sentAt?: Date;
	/** The provider's first answer of any kind, automatic receipts included. */
	firstReplyAt?: Date;
	/** When the provider first acknowledged, declined, or asked for more. */
	decisionAt?: Date;
	/** Messages we sent after the report itself: answers to decisions and other follow-ups. */
	followUps: number;
	unansweredDecisions: number;
	/** A refusal or request for more turned into acceptance after a follow-up. */
	overturnedByFollowUp: boolean;
	inbound: number;
	outbound: number;
};

/** The facts a route's events give its outcome: its status changes and the decisions left unanswered. */
export function routeEventFacts(events: ReadonlyArray<{ eventType: string; data: unknown; createdAt: Date }>): Pick<RouteFacts, "statusChanges" | "unansweredDecisions"> {
	return {
		statusChanges: events
			.filter((event) => event.eventType === "route.status_changed")
			.flatMap((event) => {
				const to = asRecord(event.data)?.to;
				return typeof to === "string" ? [{ to, at: event.createdAt }] : [];
			}),
		unansweredDecisions: events.filter((event) => event.eventType === "provider_decision.not_answered").length,
	};
}

/** Where each route status leaves a route that shows no sign of having reached the provider. Exhaustive, so a new status must be placed. */
const UNDELIVERED_AS: Record<AbuseRouteStatus, "not_delivered" | "pending" | "delivered"> = {
	failed: "not_delivered",
	unknown_external_state: "not_delivered",
	insufficient_evidence: "not_delivered",
	needs_human: "not_delivered",
	no_route: "not_delivered",
	discarded: "not_delivered",
	// Withdrawn before it was sent: its case was retracted as a false positive.
	canceled: "not_delivered",
	// Our relay refused the mail, or preparing it failed: never sent.
	delivery_failed: "not_delivered",
	// The provider's form refused the submission before filing it (a duplicate, a failed captcha, a missing field).
	provider_rejected: "not_delivered",
	awaiting_approval: "pending",
	resolving: "pending",
	verified: "pending",
	queued: "pending",
	running: "pending",
	escalating_to_portal: "pending",
	submitted: "delivered",
	awaiting_provider_reply: "delivered",
	acknowledged: "delivered",
};
/** Where a bounce leaves a route it ended: a correlated one fails the send, an uncorrelated one ends the wait. */
const BOUNCE_ENDED: ReadonlySet<AbuseRouteStatus> = new Set(["delivery_failed", "provider_rejected"]);
const DECISIVE: ReadonlySet<AbuseMailClassification> = new Set(["action_taken", "acknowledged", "rejected", "not_monitored", "needs_more_information"]);
const CONTESTED: ReadonlySet<RouteVerdict> = new Set(["rejected", "needs_more_information", "not_monitored"]);
/** Verdicts that take the report on. */
const ACCEPTED: ReadonlySet<RouteVerdict> = new Set(["action_taken", "acknowledged"]);
/** An acknowledgement this soon after a follow-up is the provider's automatic receipt of it, not a change of mind. */
const RECEIPT_WINDOW_MS = 15 * 60_000;
/** A provider's review state as our poll records it; it is an answer only when its state is a verdict. */
const STATUS_RECORD = /^provider-api:[^:]+:status:/;

function earliest(...dates: Array<Date | undefined>): Date | undefined {
	const known = dates.filter((date): date is Date => date !== undefined);
	return known.length ? new Date(Math.min(...known.map((date) => date.getTime()))) : undefined;
}

/** Ingestion stores every delivery report as a bounce (abuse/mail/delivery_report.ts). */
const isBounce = (message: RouteMessageFact) => message.kind === "bounce";

/**
 * Derive one route's outcome from its status, its status history and its
 * correspondence. Delivery is read from what happened (the report sent, the
 * route filed, an answer received), not from the route's current status,
 * which a later escalation or retry may have changed. The latest decisive
 * answer wins, so a refusal that a follow-up turned around counts as
 * acknowledged (and as overturned); the automatic receipt of a follow-up
 * does not turn anything around, and a receipt after an action (Cloudflare's
 * `accepted` after it restricted access) does not undo the action.
 */
export function routeOutcomeOf(facts: RouteFacts): RouteOutcome {
	const messages = [...facts.messages].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
	const sentOutbound = messages.filter((message) => message.direction === "outbound" && message.status === "sent");
	const inbound = messages
		.filter((message) => message.direction === "inbound")
		// A poll that found no verdict recorded our reading, not a provider answer;
		// a refusal by our own relay means the provider never saw the report.
		.filter((message) => !(message.correlationKey && STATUS_RECORD.test(message.correlationKey) && !message.classification))
		.filter((message) => message.classification !== "relay_refused");
	const bounces = inbound.filter(isBounce);
	const replies = inbound.filter((message) => !isBounce(message));
	const changedTo = (statuses: readonly string[]) => facts.statusChanges.filter((change) => statuses.includes(change.to)).map((change) => change.at).sort((a, b) => a.getTime() - b.getTime())[0];

	// A mail route's first sent report is the report itself; a direct submission's report is its API call.
	const report = facts.routeType === "email" ? sentOutbound.find((message) => message.kind === "report" && !message.correlationKey?.startsWith("decision-follow-up:")) : undefined;
	const followUps = sentOutbound.filter((message) => message !== report);
	const followUpTimes = followUps.map((message) => message.occurredAt.getTime());
	const base = {
		followUps: followUps.length,
		unansweredDecisions: facts.unansweredDecisions,
		inbound: inbound.length,
		outbound: sentOutbound.length,
	};

	// A mail route reached the provider when a report went out and stayed out: a refused or
	// failed send leaves no `sent` report. Only a route with no outbound record at all
	// is taken at its status history's word.
	const hasOutbound = messages.some((message) => message.direction === "outbound");
	const filedAt = facts.routeType === "email" && hasOutbound ? undefined : changedTo(["submitted", "awaiting_provider_reply"]);
	// A bounce shows a send reached a mail server; a send that went out after it is when the report arrived.
	const deliveredAt = earliest(report?.occurredAt, filedAt, replies[0]?.occurredAt) ?? bounces[0]?.occurredAt;
	// A bounce settles the send it names as failed; a resend that went out after it (unlinked after a spam
	// filter's refusal, retried after a temporary failure) reached the provider, and a late notice about the
	// failed send changes nothing. An uncorrelated bounce fails no send but ends the route.
	const lastSend = messages.findLast((message) => message.direction === "outbound");
	const bounced = bounces.length > 0 && (lastSend?.status !== "sent" || BOUNCE_ENDED.has(facts.status));
	const undelivered = UNDELIVERED_AS[facts.status];
	if (!deliveredAt && (facts.statusChanges.length || undelivered !== "delivered")) {
		return { ...base, verdict: undelivered === "delivered" ? "pending" : undelivered, overturnedByFollowUp: false };
	}
	const sentAt = deliveredAt ?? facts.createdAt;

	// Contested answers stand until a real acknowledgement: one outside the receipt window of a follow-up.
	const decisive = replies.filter((message) => message.classification && DECISIVE.has(message.classification)).reduce<RouteMessageFact[]>((kept, message) => {
		const previous = kept.at(-1)?.classification as RouteVerdict | undefined;
		if (message.classification !== "acknowledged" || !previous) return [...kept, message];
		if (previous === "action_taken") return kept;
		const at = message.occurredAt.getTime();
		return CONTESTED.has(previous) && followUpTimes.some((time) => at >= time && at - time <= RECEIPT_WINDOW_MS) ? kept : [...kept, message];
	}, []);
	const latestDecision = decisive.at(-1)?.classification as RouteVerdict | undefined;

	let verdict: RouteVerdict;
	if (latestDecision) verdict = latestDecision;
	else if (bounced && !replies.length) verdict = "bounced";
	else if (facts.status === "provider_rejected") verdict = "rejected";
	else if (facts.status === "acknowledged") verdict = "acknowledged";
	else if (replies.length) verdict = "no_decision";
	else verdict = "no_reply";

	// The decision is when the final verdict first stood: after the last answer that said otherwise.
	const lastOther = decisive.findLastIndex((message) => message.classification !== verdict);
	const decisionAt = decisive[lastOther + 1]?.occurredAt
		?? (verdict === "rejected" || verdict === "acknowledged" ? changedTo(verdict === "rejected" ? ["provider_rejected"] : ["acknowledged"]) : undefined);
	const firstFollowUp = followUpTimes[0];
	const before = firstFollowUp === undefined ? undefined : decisive.filter((message) => message.occurredAt.getTime() < firstFollowUp).at(-1)?.classification as RouteVerdict | undefined;
	const overturnedByFollowUp = Boolean(before && CONTESTED.has(before) && ACCEPTED.has(verdict));

	return {
		...base,
		verdict,
		sentAt,
		...(replies[0] ? { firstReplyAt: replies[0].occurredAt } : {}),
		...(decisionAt ? { decisionAt } : {}),
		overturnedByFollowUp,
	};
}
