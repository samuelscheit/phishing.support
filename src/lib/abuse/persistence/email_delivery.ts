import { and, asc, desc, eq, inArray } from "drizzle-orm";

import { getDb } from "../../db";
import { assertReferralStanding } from "../../referral/standing";
import { OperatorActionError } from "../approval/operator_error";
import { verifiedDomainsForEmailRoute } from "../providers/email";
import { transitionRouteInTransaction } from "./routes";
import { generateId } from "../../db/ids";
import {
	abuseEvents,
	jobs,
	abuseMailMessages,
	abuseProviderRoutes,
	abuseProviderRuns,
	type AbuseProviderRoute,
	type AbuseProviderRun,
	type AbuseRouteStatus,
	type AbuseRunStatus,
} from "../schema";
import { activeJobByDedupeKey, insertQueuedJob } from "./jobs";
import { recomputeReportStatusInTransaction } from "./report_status";
import { claimRoute, insertProviderRun, now, recordEvent } from "./shared";
import { hashStableJson } from "../../util/hash";

export async function beginEmailDelivery(params: {
	routeId: bigint;
	providerPayload: Record<string, unknown>;
	correlationKey: string;
}): Promise<{ run: AbuseProviderRun; created: boolean; previousDeliveryFailed: boolean; preparationFailedWithoutOutbound: boolean } | undefined> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const route = tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, params.routeId)).get();
			if (!route || !["verified", "delivery_failed"].includes(route.status)) return undefined;
			try {
				assertReferralStanding(tx, route);
			} catch (error) {
				if (!(error instanceof OperatorActionError)) throw error;
				transitionRouteInTransaction(tx, route, "canceled", { reason: "referral_changed", error: error.message });
				return undefined;
			}
			const priorStatus = route.status;
			const existing = tx.select().from(abuseProviderRuns).where(eq(abuseProviderRuns.correlationKey, params.correlationKey)).get();
			// A route newly verified for SMTP must not inherit an unrelated old
			// attempt. Only the explicit delivery_failed retry path may reuse its
			// durable reply identity and correlation key.
			if (existing && priorStatus !== "delivery_failed") return undefined;
			const lastStatusChange = existing && priorStatus === "delivery_failed"
				? tx
					.select({ data: abuseEvents.data })
					.from(abuseEvents)
					.where(and(eq(abuseEvents.routeId, route.id), eq(abuseEvents.eventType, "route.status_changed")))
					.orderBy(desc(abuseEvents.createdAt), desc(abuseEvents.id))
					.limit(1)
					.get()
				: undefined;
			const hasOutboundForRun = existing
				? Boolean(
					tx
						.select({ id: abuseMailMessages.id })
						.from(abuseMailMessages)
						.where(and(eq(abuseMailMessages.runId, existing.id), eq(abuseMailMessages.direction, "outbound")))
						.limit(1)
						.get(),
				)
				: false;
			const preparationFailedWithoutOutbound = Boolean(
				existing
				&& priorStatus === "delivery_failed"
				&& existing.executionStatus === "failed"
				&& !hasOutboundForRun
				&& lastStatusChange?.data?.to === "delivery_failed"
				&& lastStatusChange?.data?.reason === "email_preparation_failed",
			);
			const timestamp = now();
			if (!claimRoute(tx, route, { expected: priorStatus, reason: "email_delivery_started", timestamp })) return undefined;
			let run: AbuseProviderRun;
			let created = false;
			if (existing) {
				// `delivery_failed` is reached only after an explicit SMTP rejection
				// or a correlated bounce. It is the one safe retry path: retain the
				// exact correlation/reply identity while making this local attempt
				// visibly active again before another MIME message is persisted.
				tx.update(abuseProviderRuns)
					.set({ providerPayload: params.providerPayload, payloadHash: hashStableJson(params.providerPayload), executionStatus: "starting", failureReason: null, updatedAt: timestamp })
					.where(eq(abuseProviderRuns.id, existing.id))
					.run();
				// The payload is the stored one for a plain retry, a new draft for the resend after our relay refused it.
				run = { ...existing, providerPayload: params.providerPayload, payloadHash: hashStableJson(params.providerPayload), executionStatus: "starting", failureReason: null, updatedAt: timestamp };
			} else {
				run = insertProviderRun(tx, route, { providerPayload: params.providerPayload, correlationKey: params.correlationKey, executionStatus: "starting", timestamp });
				created = true;
			}
			recomputeReportStatusInTransaction(tx, route.reportId, {
				reason: "email_delivery_started",
				routeId: route.id.toString(),
			});
			return { run, created, previousDeliveryFailed: priorStatus === "delivery_failed", preparationFailedWithoutOutbound };
		},
		{ behavior: "immediate" },
	);
}

/**
 * Settle a known SMTP outcome and its route in one compare-and-set
 * transaction. This prevents a late bounce, a duplicate classifier, or a
 * lease-replayed sender from overwriting a newer email lifecycle state.
 */

export async function settleEmailDelivery(params: {
	runId: bigint;
	expectedRunStatus: "starting" | "delivered";
	expectedRouteStatus: "running" | "awaiting_provider_reply";
	outcome: "sent" | "failed";
	failureReason?: string;
}): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const run = tx.select().from(abuseProviderRuns).where(eq(abuseProviderRuns.id, params.runId)).get();
			if (!run || run.executionStatus !== params.expectedRunStatus) return false;
			const route = tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, run.routeId)).get();
			if (!route || route.status !== params.expectedRouteStatus) return false;
			const timestamp = now();
			const nextRunStatus: AbuseRunStatus = params.outcome === "sent" ? "delivered" : "failed";
			const nextRouteStatus: AbuseRouteStatus = params.outcome === "sent" ? "awaiting_provider_reply" : "delivery_failed";
			const runUpdated = tx
				.update(abuseProviderRuns)
				.set({ executionStatus: nextRunStatus, failureReason: params.failureReason, attemptCount: run.attemptCount + 1, updatedAt: timestamp })
				.where(and(eq(abuseProviderRuns.id, run.id), eq(abuseProviderRuns.executionStatus, params.expectedRunStatus)))
				.returning({ id: abuseProviderRuns.id })
				.get();
			if (!runUpdated) return false;
			const routeUpdated = tx
				.update(abuseProviderRoutes)
				.set({ status: nextRouteStatus, updatedAt: timestamp })
				.where(and(eq(abuseProviderRoutes.id, route.id), eq(abuseProviderRoutes.status, params.expectedRouteStatus)))
				.returning({ id: abuseProviderRoutes.id })
				.get();
			if (!routeUpdated) throw new Error("Email delivery settled after the route left its expected state.");
			recordEvent(tx, {
				reportId: run.reportId,
				routeId: route.id,
				runId: run.id,
				eventType: "provider_run.email_settled",
				data: { from: run.executionStatus, to: nextRunStatus, failureReason: params.failureReason },
			});
			recordEvent(tx, {
				reportId: route.reportId,
				targetId: route.targetId,
				routeId: route.id,
				runId: run.id,
				eventType: "route.status_changed",
				data: { from: route.status, to: nextRouteStatus, reason: "email_delivery_settled", failureReason: params.failureReason },
			});
			recomputeReportStatusInTransaction(tx, route.reportId, {
				reason: "email_delivery_settled",
				routeId: route.id.toString(),
			});
			return true;
		},
		{ behavior: "immediate" },
	);
}

/**
 * An error while building MIME, storing a local artifact/message, or
 * recording an explicit SMTP rejection is known to have occurred before a
 * provider accepted the message.  Recover that narrow, safe class of error
 * atomically: a claimed route must never remain `running` with a `starting`
 * run after a local failure, and any pending local message is deliberately
 * marked failed before a retry reuses the route's correlation identity.
 */

export async function recoverEmailPreparationFailure(params: {
	runId: bigint;
	error: string;
}): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const run = tx.select().from(abuseProviderRuns).where(eq(abuseProviderRuns.id, params.runId)).get();
			if (!run || run.executionStatus !== "starting") return false;
			const route = tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, run.routeId)).get();
			if (!route || route.status !== "running") return false;
			const timestamp = now();
			const error = params.error.slice(0, 2_000);

			// A pending outbound record is local proof that SMTP was not yet
			// invoked by this code path. Marking it failed keeps the next attempt
			// unambiguously safe and preserves the same reply identity if one was
			// already generated.
			tx.update(abuseMailMessages)
				.set({ status: "failed", error, occurredAt: timestamp, updatedAt: timestamp })
				.where(
					and(
						eq(abuseMailMessages.runId, run.id),
						eq(abuseMailMessages.direction, "outbound"),
						eq(abuseMailMessages.status, "pending"),
					),
				)
				.run();

			const runUpdated = tx
				.update(abuseProviderRuns)
				.set({ executionStatus: "failed", failureReason: error, updatedAt: timestamp })
				.where(and(eq(abuseProviderRuns.id, run.id), eq(abuseProviderRuns.executionStatus, "starting")))
				.returning({ id: abuseProviderRuns.id })
				.get();
			if (!runUpdated) return false;
			const routeUpdated = tx
				.update(abuseProviderRoutes)
				.set({ status: "delivery_failed", updatedAt: timestamp })
				.where(and(eq(abuseProviderRoutes.id, route.id), eq(abuseProviderRoutes.status, "running")))
				.returning({ id: abuseProviderRoutes.id })
				.get();
			if (!routeUpdated) throw new Error("Safe email preparation failure settled after the route left running.");
			recordEvent(tx, {
				reportId: run.reportId,
				routeId: route.id,
				runId: run.id,
				eventType: "provider_run.email_preparation_failed",
				data: { error },
			});
			recordEvent(tx, {
				reportId: route.reportId,
				targetId: route.targetId,
				routeId: route.id,
				runId: run.id,
				eventType: "route.status_changed",
				data: { from: "running", to: "delivery_failed", reason: "email_preparation_failed", error },
			});
			recomputeReportStatusInTransaction(tx, route.reportId, {
				reason: "email_preparation_failed",
				routeId: route.id.toString(),
			});
			return true;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Follow-up and operator-answer emails share the route's provider `runId` but
 * carry their own distinct correlation key (e.g. `follow-up:...`,
 * `decision-follow-up:...`) rather than the initial report's `email-run:<id>`
 * or `run.correlationKey`. Their bounces must be reconciled independently so
 * they never demote the original report or resend the original complaint.
 */
function isFollowUpOutbound(
	outbound: { routeId: bigint; correlationKey: string | null },
	run: { correlationKey: string } | undefined,
): boolean {
	if (!outbound.correlationKey) return false;
	if (outbound.correlationKey === `email-run:${outbound.routeId.toString()}`) return false;
	return !run || outbound.correlationKey !== run.correlationKey;
}

const FOLLOW_UP_JOB_TYPES = ["answer_provider_question", "follow_up_provider_decision"] as const;

type FollowUpBounceSettlement = {
	settled: boolean;
	followUp: true;
	routeId?: bigint;
	runId?: bigint;
	outboundMessageId?: bigint;
	stale?: true;
};

function settleFollowUpBounceInTransaction(
	tx: Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0],
	inbound: typeof abuseMailMessages.$inferSelect,
	outbound: typeof abuseMailMessages.$inferSelect,
	params: { failureReason?: string; reason?: string },
): FollowUpBounceSettlement {
	const route = tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, inbound.routeId)).get();
	if (!route) return { settled: false, followUp: true, stale: true };

	const timestamp = now();
	const error = (params.failureReason ?? "Provider bounce received.").slice(0, 2_000);
	const outboundUpdated = tx
		.update(abuseMailMessages)
		.set({ status: "failed", error, occurredAt: timestamp, updatedAt: timestamp })
		.where(
			and(
				eq(abuseMailMessages.id, outbound.id),
				inArray(abuseMailMessages.status, ["pending", "sent"]),
			),
		)
		.returning({ id: abuseMailMessages.id })
		.get();
	if (!outboundUpdated) return { settled: false, followUp: true, stale: true };

	if (outbound.correlationKey) {
		const openJobs = tx
			.select()
			.from(jobs)
			.where(
				and(
					eq(jobs.routeId, route.id),
					inArray(jobs.jobType, [...FOLLOW_UP_JOB_TYPES]),
					eq(jobs.dedupeKey, outbound.correlationKey),
					inArray(jobs.status, ["queued", "running", "unknown_external_state"]),
				),
			)
			.all();
		for (const job of openJobs) {
			tx.update(jobs)
				.set({
					status: "failed",
					leaseOwner: null,
					leaseExpiresAt: null,
					unknownExternalState: false,
					lastError: error,
					updatedAt: timestamp,
				})
				.where(eq(jobs.id, job.id))
				.run();
			recordEvent(tx, {
				reportId: route.reportId,
				targetId: route.targetId,
				routeId: route.id,
				...(outbound.runId ? { runId: outbound.runId } : {}),
				jobId: job.id,
				eventType: "job.failed",
				data: { error, reason: params.reason ?? "follow_up_bounce", inboundMessageId: inbound.id.toString() },
			});
		}
	}

	recordEvent(tx, {
		reportId: route.reportId,
		targetId: route.targetId,
		routeId: route.id,
		...(outbound.runId ? { runId: outbound.runId } : {}),
		eventType: "mail.follow_up_bounced",
		data: {
			inboundMessageId: inbound.id.toString(),
			outboundMessageId: outbound.id.toString(),
			correlationKey: outbound.correlationKey,
			reason: params.reason ?? "provider_bounce",
			error,
		},
	});
	return {
		settled: true,
		followUp: true,
		routeId: route.id,
		...(outbound.runId ? { runId: outbound.runId } : {}),
		outboundMessageId: outbound.id,
	};
}

type ResolvedBouncedOutbound = {
	outbound: typeof abuseMailMessages.$inferSelect;
	run: AbuseProviderRun | undefined;
};

/**
 * Resolve the single bounced outbound message referenced by an inbound DSN.
 * When a plain-text bounce scrapes multiple outbound Message-IDs on the same
 * route (e.g. a follow-up's Message-ID together with the initial report's ID
 * from `References`), disambiguate using `inbound.inReplyTo` first, then a
 * unique matched follow-up that references the matched initial report.
 */
function resolveCorrelatedBouncedOutbound(
	tx: Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0],
	inbound: typeof abuseMailMessages.$inferSelect,
): ResolvedBouncedOutbound | undefined {
	const identifiers = [...new Set([inbound.inReplyTo, ...inbound.references].flatMap((value) => {
		const trimmed = value?.trim();
		return trimmed ? [trimmed, trimmed.toLowerCase()] : [];
	}))];
	if (identifiers.length === 0) return undefined;
	const matches = tx
		.select()
		.from(abuseMailMessages)
		.where(
			and(
				eq(abuseMailMessages.routeId, inbound.routeId),
				eq(abuseMailMessages.direction, "outbound"),
				inArray(abuseMailMessages.messageId, identifiers),
			),
		)
		.orderBy(desc(abuseMailMessages.createdAt), desc(abuseMailMessages.id))
		.all();
	if (matches.length === 0) return undefined;

	const runIds = [...new Set(matches.map((row) => row.runId).filter((id): id is bigint => id !== null))];
	const runsById = new Map(
		runIds.length > 0
			? tx.select().from(abuseProviderRuns).where(inArray(abuseProviderRuns.id, runIds)).all().map((run) => [run.id, run])
			: [],
	);
	const withRun = (outbound: typeof abuseMailMessages.$inferSelect): ResolvedBouncedOutbound => ({
		outbound,
		run: outbound.runId ? runsById.get(outbound.runId) : undefined,
	});

	if (matches.length === 1) return withRun(matches[0]!);

	const normalizedInReplyTo = inbound.inReplyTo?.trim().toLowerCase();
	if (normalizedInReplyTo) {
		const direct = matches.filter((row) => row.messageId?.trim().toLowerCase() === normalizedInReplyTo);
		if (direct.length === 1) return withRun(direct[0]!);
	}

	const refsOf = (row: typeof abuseMailMessages.$inferSelect) =>
		new Set(
			[row.inReplyTo, ...row.references]
				.map((value) => value?.trim().toLowerCase())
				.filter((value): value is string => Boolean(value)),
		);
	const followUps = matches.filter((row) => isFollowUpOutbound(row, row.runId ? runsById.get(row.runId) : undefined));
	const initialIds = new Set(
		matches
			.filter((row) => !isFollowUpOutbound(row, row.runId ? runsById.get(row.runId) : undefined))
			.map((row) => row.messageId?.trim().toLowerCase())
			.filter((id): id is string => Boolean(id)),
	);
	if (followUps.length === 1 && initialIds.size > 0) {
		const followUp = followUps[0]!;
		const followUpRefs = refsOf(followUp);
		if ([...initialIds].some((id) => followUpRefs.has(id))) {
			return withRun(followUp);
		}
	}
	if (followUps.length > 1) {
		const tips = followUps.filter((candidate) => {
			const candidateRefs = refsOf(candidate);
			return matches.every((other) => {
				if (other.id === candidate.id) return true;
				const otherId = other.messageId?.trim().toLowerCase();
				return Boolean(otherId && candidateRefs.has(otherId));
			});
		});
		if (tips.length === 1) return withRun(tips[0]!);
	}
	return undefined;
}

/**
 * Settle an inbound bounce that correlates specifically to a follow-up or
 * operator-answer outbound message without disturbing the original report,
 * its provider run, or its route delivery state.
 */
export async function settleCorrelatedFollowUpBounce(params: {
	inboundMessageId: bigint;
	failureReason?: string;
	reason?: "provider_bounce" | "relay_refused";
}): Promise<{ matched: false } | ({ matched: true } & FollowUpBounceSettlement)> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const inbound = tx.select().from(abuseMailMessages).where(eq(abuseMailMessages.id, params.inboundMessageId)).get();
			if (!inbound || inbound.direction !== "inbound") return { matched: false as const };
			const resolved = resolveCorrelatedBouncedOutbound(tx, inbound);
			if (!resolved || !isFollowUpOutbound(resolved.outbound, resolved.run)) return { matched: false as const };
			return { matched: true as const, ...settleFollowUpBounceInTransaction(tx, inbound, resolved.outbound, params) };
		},
		{ behavior: "immediate" },
	);
}

/**
 * Settle an inbound bounce against the exact persisted outbound RFC message.
 *
 * SMTP acceptance and route settlement intentionally happen in separate
 * operations because the canonical outbound MIME must be retained before the
 * network call. A fast bounce can therefore be ingested after outbound mail
 * is marked `sent` while the route is still `running` and the run remains
 * `starting`. This transaction accepts both that pre-settlement state and
 * the ordinary delivered/awaiting-provider-reply state, so the sender can
 * finish harmlessly without overwriting the evidence of a real bounce.
 */

export async function settleCorrelatedEmailBounce(params: {
	inboundMessageId: bigint;
	failureReason?: string;
	retryAfterMs?: number;
	/** Resend only after a temporary failure; a permanent rejection would bounce again. */
	retry: boolean;
	/** Why the route failed: a provider's bounce unless our relay refused the report. */
	reason?: "provider_bounce" | "relay_refused" | "delivery_retries_exhausted";
}): Promise<{ settled: boolean; followUp?: true; routeId?: bigint; runId?: bigint; outboundMessageId?: bigint; stale?: true }> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const inbound = tx.select().from(abuseMailMessages).where(eq(abuseMailMessages.id, params.inboundMessageId)).get();
			if (!inbound || inbound.direction !== "inbound") return { settled: false };
			const resolved = resolveCorrelatedBouncedOutbound(tx, inbound);
			if (!resolved) return { settled: false };
			// From here the notice names exactly one send of this route: when that
			// send is already settled, the notice is stale and must change nothing.
			const stale = { settled: false, stale: true } as const;
			const { outbound, run } = resolved;
			if (isFollowUpOutbound(outbound, run)) {
				return settleFollowUpBounceInTransaction(tx, inbound, outbound, params);
			}
			if (!outbound.runId) return stale;
			if (!run || run.routeId !== inbound.routeId || !["starting", "delivered"].includes(run.executionStatus)) return stale;
			const route = tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, run.routeId)).get();
			if (!route || !["running", "awaiting_provider_reply"].includes(route.status)) return stale;

			const timestamp = now();
			const error = (params.failureReason ?? "Provider bounce received.").slice(0, 2_000);
			const outboundUpdated = tx
				.update(abuseMailMessages)
				.set({ status: "failed", error, occurredAt: timestamp, updatedAt: timestamp })
				.where(
					and(
						eq(abuseMailMessages.id, outbound.id),
						inArray(abuseMailMessages.status, ["pending", "sent"]),
					),
				)
				.returning({ id: abuseMailMessages.id })
				.get();
			if (!outboundUpdated) return stale;
			const runUpdated = tx
				.update(abuseProviderRuns)
				.set({ executionStatus: "failed", failureReason: error, updatedAt: timestamp })
				.where(and(eq(abuseProviderRuns.id, run.id), inArray(abuseProviderRuns.executionStatus, ["starting", "delivered"])))
				.returning({ id: abuseProviderRuns.id })
				.get();
			if (!runUpdated) throw new Error("Correlated bounce settled after the email run changed state.");
			const routeUpdated = tx
				.update(abuseProviderRoutes)
				.set({ status: "delivery_failed", updatedAt: timestamp })
				.where(and(eq(abuseProviderRoutes.id, route.id), inArray(abuseProviderRoutes.status, ["running", "awaiting_provider_reply"])))
				.returning({ id: abuseProviderRoutes.id })
				.get();
			if (!routeUpdated) throw new Error("Correlated bounce settled after the email route changed state.");
			recordEvent(tx, {
				reportId: run.reportId,
				routeId: route.id,
				runId: run.id,
				eventType: "provider_run.email_bounced",
				data: { inboundMessageId: inbound.id.toString(), outboundMessageId: outbound.id.toString(), error },
			});
			recordEvent(tx, {
				reportId: route.reportId,
				targetId: route.targetId,
				routeId: route.id,
				runId: run.id,
				eventType: "route.status_changed",
				data: { from: route.status, to: "delivery_failed", reason: params.reason ?? "provider_bounce", inboundMessageId: inbound.id.toString() },
			});

			const dedupeKey = `email-retry:${route.id.toString()}:${inbound.id.toString()}`;
			if (params.retry && !activeJobByDedupeKey(tx, dedupeKey)) {
				insertQueuedJob(tx, {
					jobType: "send_email",
					reportId: route.reportId,
					routeId: route.id,
					payload: { retryReason: "provider_bounce", bouncedOutboundMessageId: outbound.id.toString(), inboundMessageId: inbound.id.toString() },
					dedupeKey,
					nextAttemptAt: new Date(timestamp.getTime() + (params.retryAfterMs ?? 60_000)),
				}, { reason: "provider_bounce", inboundMessageId: inbound.id.toString(), bouncedRunId: run.id.toString() });
			}
			recomputeReportStatusInTransaction(tx, route.reportId, {
				reason: "provider_bounce",
				routeId: route.id.toString(),
			});
			return { settled: true, routeId: route.id, runId: run.id, outboundMessageId: outbound.id };
		},
		{ behavior: "immediate" },
	);
}

/**
 * Mail routes that wait in `delivery_failed` with no send queued because our
 * relay refused their last attempt (mail/relay_refusal.ts), not because a
 * provider bounced it.
 */
export async function listRelayRefusedRoutes(): Promise<AbuseProviderRoute[]> {
	const db = await getDb();
	const routes = db.select().from(abuseProviderRoutes)
		.where(and(eq(abuseProviderRoutes.routeType, "email"), eq(abuseProviderRoutes.status, "delivery_failed")))
		.all();
	if (!routes.length) return [];
	const ids = routes.map((route) => route.id);
	const lastBounce = new Map(
		db.select({ routeId: abuseMailMessages.routeId, classification: abuseMailMessages.classification }).from(abuseMailMessages)
			.where(and(inArray(abuseMailMessages.routeId, ids), inArray(abuseMailMessages.classification, ["relay_refused", "bounce"])))
			.orderBy(abuseMailMessages.createdAt, abuseMailMessages.id)
			.all()
			.map((message) => [message.routeId, message.classification]),
	);
	const pending = new Set(
		db.select({ routeId: jobs.routeId }).from(jobs)
			.where(and(inArray(jobs.routeId, ids), eq(jobs.jobType, "send_email"), inArray(jobs.status, ["queued", "running", "unknown_external_state"])))
			.all()
			.map((job) => job.routeId),
	);
	return routes.filter((route) => lastBounce.get(route.id) === "relay_refused" && !pending.has(route.id));
}

/**
 * Mail routes in `status` whose last status change put them there for one of
 * `reasons` (the event's `reason`), e.g. `provider_rejected` for
 * `uncorrelated_provider_bounce`.
 */
export async function listEmailRoutesByLastStatusChange(status: AbuseRouteStatus, reasons: readonly string[]): Promise<AbuseProviderRoute[]> {
	const db = await getDb();
	const routes = db.select().from(abuseProviderRoutes)
		.where(and(eq(abuseProviderRoutes.routeType, "email"), eq(abuseProviderRoutes.status, status)))
		.all();
	if (!routes.length) return [];
	const lastChange = new Map(
		db.select({ routeId: abuseEvents.routeId, data: abuseEvents.data }).from(abuseEvents)
			.where(and(inArray(abuseEvents.routeId, routes.map((route) => route.id)), eq(abuseEvents.eventType, "route.status_changed")))
			.orderBy(asc(abuseEvents.createdAt), asc(abuseEvents.id))
			.all()
			.map((event) => [event.routeId, event.data]),
	);
	return routes.filter((route) => {
		const change = lastChange.get(route.id);
		return change?.to === status && typeof change.reason === "string" && reasons.includes(change.reason);
	});
}

/**
 * Store delivery reports that were taken for replies as the bounces they are
 * (`references`: the sends each returned) and reopen their route, which a
 * misread report ended as `provider_rejected`, so the bounce can be settled
 * like any other. False when the route is no longer in that state.
 */
export async function reopenRouteForMisreadBounces(params: { routeId: bigint; bounces: Array<{ messageId: bigint; references: string[] }> }): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const timestamp = now();
			const route = tx.update(abuseProviderRoutes)
				.set({ status: "awaiting_provider_reply", updatedAt: timestamp })
				.where(and(eq(abuseProviderRoutes.id, params.routeId), eq(abuseProviderRoutes.status, "provider_rejected")))
				.returning()
				.get();
			if (!route) return false;
			for (const bounce of params.bounces) {
				tx.update(abuseMailMessages)
					.set({ kind: "bounce", references: bounce.references, classification: "bounce", disposition: "delivery_status_notification", updatedAt: timestamp })
					.where(and(eq(abuseMailMessages.id, bounce.messageId), eq(abuseMailMessages.routeId, route.id), eq(abuseMailMessages.direction, "inbound")))
					.run();
			}
			recordEvent(tx, {
				reportId: route.reportId,
				targetId: route.targetId,
				routeId: route.id,
				eventType: "route.status_changed",
				data: { from: "provider_rejected", to: "awaiting_provider_reply", reason: "misread_bounce_reopened", inboundMessageIds: params.bounces.map((bounce) => bounce.messageId.toString()) },
			});
			recomputeReportStatusInTransaction(tx, route.reportId, { reason: "misread_bounce_reopened", routeId: route.id.toString() });
			return true;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Return email routes stranded in `unknown_external_state` to `verified` and
 * queue their send again, when their run proves no mail left: its failure is
 * exactly `neverSentFailure` (one the worker raises before it hands a mail to
 * SMTP) and the run has no outbound mail. The run is closed as failed and its
 * correlation key moved aside, so the next send opens a fresh run with the
 * route's own key and drafts anew. Only `routeIds` are considered; any route
 * that does not match exactly, or whose run is not its latest, is left as is.
 */
export async function requeueNeverSentEmailRuns(params: {
	routeIds: readonly bigint[];
	neverSentFailure: string;
	reason: string;
}): Promise<bigint[]> {
	if (!params.routeIds.length) return [];
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const requeued: bigint[] = [];
			const routes = tx.select().from(abuseProviderRoutes)
				.where(and(inArray(abuseProviderRoutes.id, [...params.routeIds]), eq(abuseProviderRoutes.routeType, "email"), eq(abuseProviderRoutes.status, "unknown_external_state")))
				.all();
			for (const route of routes) {
				const correlationKey = `email-run:${route.id.toString()}`;
				const run = tx.select().from(abuseProviderRuns)
					.where(eq(abuseProviderRuns.routeId, route.id))
					.orderBy(desc(abuseProviderRuns.createdAt), desc(abuseProviderRuns.id))
					.limit(1)
					.get();
				if (!run || run.correlationKey !== correlationKey || run.executionStatus !== "unknown_external_state" || run.failureReason !== params.neverSentFailure) continue;
				const outbound = tx.select({ id: abuseMailMessages.id }).from(abuseMailMessages)
					.where(and(eq(abuseMailMessages.runId, run.id), eq(abuseMailMessages.direction, "outbound")))
					.get();
				if (outbound) continue;
				const timestamp = now();
				const retiredKey = `${correlationKey}:never-sent:${run.id.toString()}`;
				tx.update(abuseProviderRuns)
					.set({ executionStatus: "failed", correlationKey: retiredKey, updatedAt: timestamp })
					.where(eq(abuseProviderRuns.id, run.id))
					.run();
				tx.update(abuseProviderRoutes)
					.set({ status: "verified", updatedAt: timestamp })
					.where(eq(abuseProviderRoutes.id, route.id))
					.run();
				const unresolvedJobs = tx.select({ id: jobs.id }).from(jobs)
					.where(and(eq(jobs.routeId, route.id), eq(jobs.jobType, "send_email"), eq(jobs.status, "unknown_external_state")))
					.all();
				for (const job of unresolvedJobs) {
					tx.update(jobs)
						.set({ status: "queued", leaseOwner: null, leaseExpiresAt: null, unknownExternalState: false, lastError: null, retryCount: 0, nextAttemptAt: timestamp, updatedAt: timestamp })
						.where(eq(jobs.id, job.id))
						.run();
				}
				const dedupeKey = `email:${route.id.toString()}`;
				const queued = unresolvedJobs.length || activeJobByDedupeKey(tx, dedupeKey)
					? undefined
					: insertQueuedJob(tx, { jobType: "send_email", reportId: route.reportId, routeId: route.id, payload: {}, dedupeKey });
				recordEvent(tx, {
					reportId: route.reportId,
					targetId: route.targetId,
					routeId: route.id,
					runId: run.id,
					eventType: "provider_run.requeued_never_sent",
					data: { failureReason: params.neverSentFailure, retiredCorrelationKey: retiredKey, jobIds: [...unresolvedJobs.map((job) => job.id), ...(queued ? [queued.id] : [])].map(String), reason: params.reason },
				});
				recordEvent(tx, {
					reportId: route.reportId,
					targetId: route.targetId,
					routeId: route.id,
					runId: run.id,
					eventType: "route.status_changed",
					data: { from: "unknown_external_state", to: "verified", reason: "email_run_requeued_never_sent" },
				});
				recomputeReportStatusInTransaction(tx, route.reportId, { reason: "email_run_requeued_never_sent", routeId: route.id.toString() });
				requeued.push(route.id);
			}
			return requeued;
		},
		{ behavior: "immediate" },
	);
}

const GENERATED_REPLY_ADDRESS = /^abuse-[0-9a-f]{16,}@/i;
const DNS_HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function mailboxDomain(address: string | null | undefined): string | undefined {
	const raw = address?.trim().toLowerCase();
	if (!raw || /[\s,]/.test(raw)) return undefined;
	const bare = raw.replace(/^<|>$/g, "");
	const at = bare.lastIndexOf("@");
	if (at <= 0 || bare.indexOf("@") !== at) return undefined;
	const host = bare.slice(at + 1).replace(/\.+$/, "");
	return DNS_HOSTNAME.test(host) ? host : undefined;
}

function hostMatchesDomain(host: string, domain: string): boolean {
	return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Verify that an inbound reply's sender domain aligns with the route's verified
 * recipient domain (or a known same-operator alias) before reconciling an
 * `unknown_external_state` route. Rejects unrelated domains such as
 * `attacker@evil.example`, missing senders, or multi-address From headers.
 */
function senderDomainAlignsWithRoute(verifiedEmail: string | null | undefined, fromAddress: string | null | undefined): boolean {
	const routeDomain = mailboxDomain(verifiedEmail);
	const senderDomain = mailboxDomain(fromAddress);
	if (!routeDomain || !senderDomain) return false;
	const verifiedDomains = verifiedDomainsForEmailRoute(verifiedEmail!.trim().toLowerCase());
	if (verifiedDomains.length > 0) {
		return verifiedDomains.some((domain) => hostMatchesDomain(senderDomain, domain));
	}
	return hostMatchesDomain(senderDomain, routeDomain);
}

/**
 * Reconcile an email route stranded in `unknown_external_state` when a real
 * inbound reply proves the pending outbound message reached its recipient.
 *
 * Requires sender-domain alignment with `route.verifiedEmail` AND strong exact
 * correlation to the run's single uncertain outbound message: either an exact
 * `In-Reply-To`/`References` match on our generated Message-ID, or delivery to
 * a generated `replyAddress` owned exclusively by that single outbound attempt
 * without referencing a different outbound message. Weak, spoofed, ambiguous,
 * or uncorrelated replies leave `unknown_external_state` untouched.
 */
export async function reconcileUncertainEmailFromReply(params: {
	inboundMessageId: bigint;
	nextRouteStatus: "acknowledged" | "provider_rejected" | "awaiting_provider_reply";
	reason: string;
}): Promise<{ reconciled: boolean; routeId?: bigint; runId?: bigint; outboundMessageId?: bigint }> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const inbound = tx.select().from(abuseMailMessages).where(eq(abuseMailMessages.id, params.inboundMessageId)).get();
			if (!inbound || inbound.direction !== "inbound" || inbound.kind !== "reply") return { reconciled: false };
			const route = tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, inbound.routeId)).get();
			if (!route || route.routeType !== "email" || route.status !== "unknown_external_state") return { reconciled: false };
			if (!senderDomainAlignsWithRoute(route.verifiedEmail, inbound.fromAddress)) return { reconciled: false };
			const run = tx
				.select()
				.from(abuseProviderRuns)
				.where(eq(abuseProviderRuns.routeId, route.id))
				.orderBy(desc(abuseProviderRuns.createdAt), desc(abuseProviderRuns.id))
				.limit(1)
				.get();
			if (!run || run.executionStatus !== "unknown_external_state") {
				return { reconciled: false };
			}
			const uncertainOutbounds = tx
				.select()
				.from(abuseMailMessages)
				.where(
					and(
						eq(abuseMailMessages.runId, run.id),
						eq(abuseMailMessages.direction, "outbound"),
						eq(abuseMailMessages.correlationKey, run.correlationKey),
						inArray(abuseMailMessages.status, ["pending", "sent"]),
					),
				)
				.limit(2)
				.all();
			if (uncertainOutbounds.length !== 1) return { reconciled: false };
			const outbound = uncertainOutbounds[0]!;

			const inboundRefs = new Set(
				[inbound.inReplyTo, ...inbound.references]
					.map((value) => value?.trim().toLowerCase())
					.filter((value): value is string => Boolean(value)),
			);
			const outboundMessageId = outbound.messageId?.trim().toLowerCase();
			const exactMessageIdMatch = Boolean(outboundMessageId && inboundRefs.has(outboundMessageId));

			let matchesOtherOutbound = false;
			if (!exactMessageIdMatch && inboundRefs.size > 0) {
				const routeOutbounds = tx
					.select({ id: abuseMailMessages.id, messageId: abuseMailMessages.messageId })
					.from(abuseMailMessages)
					.where(and(eq(abuseMailMessages.routeId, route.id), eq(abuseMailMessages.direction, "outbound")))
					.all();
				matchesOtherOutbound = routeOutbounds.some(
					(other) => other.id !== outbound.id && Boolean(other.messageId) && inboundRefs.has(other.messageId!.trim().toLowerCase()),
				);
			}

			const outboundReplyAddress = outbound.replyAddress?.trim().toLowerCase();
			const inboundRecipients = new Set(inbound.toAddresses.map((addr) => addr.trim().toLowerCase()));
			let exactReplyAddressMatch = false;
			if (
				outboundReplyAddress
				&& GENERATED_REPLY_ADDRESS.test(outboundReplyAddress)
				&& inboundRecipients.has(outboundReplyAddress)
				&& !matchesOtherOutbound
			) {
				const owners = tx
					.select({ id: abuseMailMessages.id, routeId: abuseMailMessages.routeId })
					.from(abuseMailMessages)
					.where(and(eq(abuseMailMessages.direction, "outbound"), eq(abuseMailMessages.replyAddress, outbound.replyAddress!)))
					.limit(2)
					.all();
				exactReplyAddressMatch = owners.length === 1 && owners[0]!.id === outbound.id && owners[0]!.routeId === route.id;
			}

			if (!exactMessageIdMatch && !exactReplyAddressMatch) return { reconciled: false };

			const timestamp = now();
			if (outbound.status === "pending") {
				tx.update(abuseMailMessages)
					.set({ status: "sent", error: null, updatedAt: timestamp })
					.where(and(eq(abuseMailMessages.id, outbound.id), eq(abuseMailMessages.status, "pending")))
					.run();
			}
			const runUpdated = tx
				.update(abuseProviderRuns)
				.set({
					executionStatus: "delivered",
					failureReason: null,
					attemptCount: run.attemptCount + 1,
					updatedAt: timestamp,
				})
				.where(and(eq(abuseProviderRuns.id, run.id), eq(abuseProviderRuns.executionStatus, "unknown_external_state")))
				.returning({ id: abuseProviderRuns.id })
				.get();
			if (!runUpdated) return { reconciled: false };

			const unresolvedJobs = tx
				.select()
				.from(jobs)
				.where(and(eq(jobs.routeId, route.id), eq(jobs.jobType, "send_email"), eq(jobs.status, "unknown_external_state")))
				.all();
			for (const job of unresolvedJobs) {
				tx.update(jobs)
					.set({
						status: "completed",
						leaseOwner: null,
						leaseExpiresAt: null,
						unknownExternalState: false,
						lastError: null,
						updatedAt: timestamp,
					})
					.where(and(eq(jobs.id, job.id), eq(jobs.status, "unknown_external_state")))
					.run();
				recordEvent(tx, {
					reportId: route.reportId,
					targetId: route.targetId,
					routeId: route.id,
					runId: run.id,
					jobId: job.id,
					eventType: "job.reconciled",
					data: { from: "unknown_external_state", to: "completed", reason: params.reason },
				});
			}

			const routeUpdated = tx
				.update(abuseProviderRoutes)
				.set({ status: params.nextRouteStatus, updatedAt: timestamp })
				.where(and(eq(abuseProviderRoutes.id, route.id), eq(abuseProviderRoutes.status, "unknown_external_state")))
				.returning({ id: abuseProviderRoutes.id })
				.get();
			if (!routeUpdated) throw new Error("Email reply reconciliation could not update the route.");

			const matchBasis = exactMessageIdMatch && exactReplyAddressMatch
				? "message_id_and_reply_address"
				: exactMessageIdMatch
					? "message_id"
					: "reply_address";
			recordEvent(tx, {
				reportId: route.reportId,
				targetId: route.targetId,
				routeId: route.id,
				runId: run.id,
				eventType: "provider_run.email_reconciled",
				data: {
					inboundMessageId: inbound.id.toString(),
					outboundMessageId: outbound.id.toString(),
					to: params.nextRouteStatus,
					matchBasis,
					reason: params.reason,
				},
			});
			recordEvent(tx, {
				reportId: route.reportId,
				targetId: route.targetId,
				routeId: route.id,
				runId: run.id,
				eventType: "route.status_changed",
				data: {
					from: "unknown_external_state",
					to: params.nextRouteStatus,
					reason: params.reason,
					inboundMessageId: inbound.id.toString(),
					outboundMessageId: outbound.id.toString(),
					matchBasis,
				},
			});
			recomputeReportStatusInTransaction(tx, route.reportId, {
				reason: "email_reply_reconciled",
				routeId: route.id.toString(),
			});
			return { reconciled: true, routeId: route.id, runId: run.id, outboundMessageId: outbound.id };
		},
		{ behavior: "immediate" },
	);
}

/**
 * Hold an email route in `needs_human` before any SMTP attempt (e.g. when a
 * mandatory approved referral attachment cannot fit within the outbound byte
 * budget or fails integrity verification). Persists the diagnostic on the
 * route's latest run so the operator inbox surfaces the exact reason.
 */
export async function holdEmailRouteForReview(params: {
	routeId: bigint;
	correlationKey: string;
	reason: string;
	error: string;
	data?: Record<string, unknown>;
}): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const route = tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, params.routeId)).get();
			if (!route || !["verified", "delivery_failed"].includes(route.status)) return false;
			const timestamp = now();
			const error = params.error.slice(0, 2_000);
			const existingRun = tx.select().from(abuseProviderRuns).where(eq(abuseProviderRuns.correlationKey, params.correlationKey)).get();
			let runId: bigint;
			if (existingRun) {
				tx.update(abuseProviderRuns)
					.set({ executionStatus: "failed", failureReason: error, updatedAt: timestamp })
					.where(eq(abuseProviderRuns.id, existingRun.id))
					.run();
				runId = existingRun.id;
			} else {
				const holdKey = `${params.correlationKey}:hold:${generateId().toString()}`;
				const created = insertProviderRun(tx, route, {
					providerPayload: { kind: "email_route_hold", reason: params.reason, ...(params.data ?? {}) },
					correlationKey: holdKey,
					executionStatus: "failed",
					timestamp,
				});
				tx.update(abuseProviderRuns)
					.set({ failureReason: error, updatedAt: timestamp })
					.where(eq(abuseProviderRuns.id, created.id))
					.run();
				runId = created.id;
			}
			const updated = tx
				.update(abuseProviderRoutes)
				.set({ status: "needs_human", updatedAt: timestamp })
				.where(and(eq(abuseProviderRoutes.id, route.id), eq(abuseProviderRoutes.status, route.status)))
				.returning({ id: abuseProviderRoutes.id })
				.get();
			if (!updated) return false;
			recordEvent(tx, {
				reportId: route.reportId,
				targetId: route.targetId,
				routeId: route.id,
				runId,
				eventType: "route.status_changed",
				data: { from: route.status, to: "needs_human", reason: params.reason, error, ...(params.data ?? {}) },
			});
			recomputeReportStatusInTransaction(tx, route.reportId, {
				reason: params.reason,
				routeId: route.id.toString(),
			});
			return true;
		},
		{ behavior: "immediate" },
	);
}
