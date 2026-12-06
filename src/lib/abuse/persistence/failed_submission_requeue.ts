import { and, desc, eq, gt, like, or } from "drizzle-orm";

import { getDb, type DbExecutor, type Transaction } from "../../db";
import { readBlob } from "../../db/blobs";
import { abuseArtifacts, abuseEvents, abuseProviderRoutes, abuseProviderRuns, abuseReports, jobs, type AbuseProviderRoute, type AbuseProviderRun } from "../schema";
import { activeJobByDedupeKey, insertQueuedJob } from "./jobs";
import { recomputeReportStatusInTransaction } from "./report_status";
import { now, recordEvent } from "./shared";

/** The provider definition the worker runs now: every requeued route is pinned to it. */
export type CurrentProviderDefinition = { readonly key: string; readonly version: string; readonly contentHash: string };

/**
 * Send a provider-submission route whose submission provably filed nothing
 * back to the queue, in `tx`. Its latest run goes back to `starting`: the
 * executor resumes it and rebuilds its draft when the stored one no longer
 * verifies. The route goes to `queued` pinned to `provider`'s current
 * definition: a route created under an older one would be refused by the
 * executor's pin check and parked in `needs_human`, the run never filed. One
 * `submit_provider` job waits for it: its job awaiting reconciliation, or a new one.
 */
function requeueRoute(tx: Transaction, params: {
	route: AbuseProviderRoute;
	run: AbuseProviderRun;
	provider: CurrentProviderDefinition;
	/** Names the repair in the events it records. */
	reason: string;
	/** What the run event records, when the run itself goes back to `starting`. */
	runEvent?: { eventType: string; data: Record<string, unknown> };
}): void {
	const { route, run, provider, reason } = params;
	const timestamp = now();
	const source = { reportId: route.reportId, targetId: route.targetId, routeId: route.id, runId: run.id };
	if (run.executionStatus !== "starting") {
		tx.update(abuseProviderRuns)
			.set({ executionStatus: "starting", failureReason: null, updatedAt: timestamp })
			.where(eq(abuseProviderRuns.id, run.id))
			.run();
	}
	if (params.runEvent) recordEvent(tx, { ...source, ...params.runEvent });
	tx.update(abuseProviderRoutes)
		.set({ status: "queued", providerDefinitionVersion: provider.version, providerDefinitionHash: provider.contentHash, updatedAt: timestamp })
		.where(eq(abuseProviderRoutes.id, route.id))
		.run();
	const repinned = route.providerDefinitionVersion !== provider.version || route.providerDefinitionHash !== provider.contentHash;
	recordEvent(tx, {
		...source,
		eventType: "route.status_changed",
		data: {
			from: route.status,
			to: "queued",
			reason: `${reason}_requeued`,
			...(repinned ? { repinned: { from: route.providerDefinitionVersion, to: provider.version } } : {}),
		},
	});
	const dedupeKey = `provider-submit:${route.id.toString()}`;
	const unresolved = tx.select({ id: jobs.id }).from(jobs)
		.where(and(eq(jobs.routeId, route.id), eq(jobs.jobType, "submit_provider"), eq(jobs.status, "unknown_external_state")))
		.all();
	for (const job of unresolved) {
		tx.update(jobs)
			.set({ status: "queued", leaseOwner: null, leaseExpiresAt: null, unknownExternalState: false, lastError: null, nextAttemptAt: timestamp, updatedAt: timestamp })
			.where(eq(jobs.id, job.id))
			.run();
	}
	if (!unresolved.length && !activeJobByDedupeKey(tx, dedupeKey)) {
		insertQueuedJob(tx, { jobType: "submit_provider", reportId: route.reportId, routeId: route.id, payload: {}, dedupeKey });
	}
	recomputeReportStatusInTransaction(tx, route.reportId, { reason: `${reason}_requeued`, routeId: route.id.toString() });
}

/** The latest run of a route. */
function latestRun(tx: DbExecutor, routeId: bigint): AbuseProviderRun | undefined {
	return tx.select().from(abuseProviderRuns)
		.where(eq(abuseProviderRuns.routeId, routeId))
		.orderBy(desc(abuseProviderRuns.createdAt), desc(abuseProviderRuns.id))
		.limit(1)
		.get();
}

/** The provider's provider-submission routes with `status`. */
function providerRoutes(tx: DbExecutor, provider: CurrentProviderDefinition, status: AbuseProviderRoute["status"]): AbuseProviderRoute[] {
	return tx.select().from(abuseProviderRoutes)
		.where(and(
			eq(abuseProviderRoutes.status, status),
			eq(abuseProviderRoutes.routeType, "provider_submission"),
			eq(abuseProviderRoutes.providerRegistryKey, provider.key),
		))
		.all();
}

/** Which unfiled submissions an operator repair sends back: one provider, one failure its fix removed. */
export type UnfiledSubmissionSelection = {
	provider: CurrentProviderDefinition;
	/** The status the failure left the route in. */
	routeStatus: "failed" | "needs_human" | "provider_rejected";
	/** Text the latest run's failure reason contains. */
	failure: string;
	/** Only these routes, when the failure's text also ended routes the repair must leave alone. */
	routeIds?: readonly bigint[];
	/**
	 * Why nothing was filed. `before_marker`: the run failed before the
	 * submission marker, so a route any of whose runs recorded the marker is
	 * skipped. `provider_refused`: the failure is the provider's own answer that
	 * it took nothing (a captcha its server checks before it reads the report),
	 * so a run past the marker is taken too.
	 */
	proof: "before_marker" | "provider_refused";
	/** Names the repair in the events it records. */
	reason: string;
};

/**
 * Operator repair, run once in production after the deploy that fixed the
 * cause: provider-submission routes that ended `failed` or `needs_human` on a
 * failure that filed nothing. In one transaction each is requeued
 * (`requeueRoute`); the submission then resumes from its latest run.
 *
 * A route is taken only when it belongs to the provider, has `routeStatus`,
 * its latest run is `failed` with a reason containing `failure`, and the
 * `proof` holds. Idempotent: a requeued route no longer has `routeStatus`.
 * Returns the IDs of the requeued routes. Invoke it from the container:
 *
 *     docker exec <phishingsupport-frontend> bun -e 'const m = await import("/app/src/lib/abuse/persistence/failed_submission_requeue.ts"); console.log(await m.requeueUnfiledSubmissions({ … }))'
 */
export async function requeueUnfiledSubmissions(selection: UnfiledSubmissionSelection): Promise<bigint[]> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const requeued: bigint[] = [];
			for (const route of providerRoutes(tx, selection.provider, selection.routeStatus)) {
				if (selection.routeIds && !selection.routeIds.includes(route.id)) continue;
				const run = latestRun(tx, route.id);
				if (!run || run.executionStatus !== "failed" || !run.failureReason?.includes(selection.failure)) continue;
				const markerReached = tx.select({ id: abuseEvents.id }).from(abuseEvents)
					.where(and(eq(abuseEvents.routeId, route.id), eq(abuseEvents.eventType, "provider_run.provider_submission_started")))
					.get();
				if (markerReached && selection.proof === "before_marker") continue;
				requeueRoute(tx, {
					route,
					run,
					provider: selection.provider,
					reason: selection.reason,
					runEvent: {
						eventType: "provider_run.requeued",
						data: { from: "failed", to: "starting", reason: selection.reason, previousFailure: run.failureReason, proof: selection.proof },
					},
				});
				requeued.push(route.id);
			}
			return requeued;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Operator repair for provider-submission routes left in
 * `unknown_external_state` by a failure after the marker that, the fixed
 * provider shows, provably sent nothing (`neverSentFailure`, matched exactly).
 * Each is requeued (`requeueRoute`) and its run files the report once.
 * Idempotent: a requeued route is no longer `unknown_external_state`. Returns
 * the IDs of the requeued routes.
 */
export async function requeueNeverSentProviderRuns(params: {
	provider: CurrentProviderDefinition;
	neverSentFailure: string;
	/** Names the repair in the events it records. */
	reason: string;
}): Promise<bigint[]> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const requeued: bigint[] = [];
			for (const route of providerRoutes(tx, params.provider, "unknown_external_state")) {
				const run = latestRun(tx, route.id);
				if (!run || run.executionStatus !== "unknown_external_state" || run.failureReason !== params.neverSentFailure) continue;
				requeueRoute(tx, {
					route,
					run,
					provider: params.provider,
					reason: params.reason,
					runEvent: {
						eventType: "provider_run.requeued_never_sent",
						data: { providerRegistryKey: params.provider.key, failureReason: params.neverSentFailure, reason: params.reason },
					},
				});
				requeued.push(route.id);
			}
			return requeued;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Operator repair for routes a never-sent requeue sent back to `queued` before
 * requeues pinned: the executor refused the route, still pinned to the
 * definition it was created under (`provider_definition_pin_mismatch`), and
 * parked it in `needs_human` with its run still `starting`. Exact match only: a
 * `needs_human` route of the provider whose latest route or run event is that
 * refusal from `queued`, right after the `provider_run.requeued_never_sent` of
 * its latest run, which is still `starting` and recorded no submission marker
 * since. Each is requeued (`requeueRoute`) under the current definition.
 * Idempotent: a requeued route is no longer `needs_human`. Returns the IDs of
 * the requeued routes.
 */
export async function requeueNeverSentRunsRefusedForTheirPin(params: {
	provider: CurrentProviderDefinition;
	/** Names the repair in the events it records. */
	reason: string;
}): Promise<bigint[]> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const requeued: bigint[] = [];
			for (const route of providerRoutes(tx, params.provider, "needs_human")) {
				const [refusal, requeue] = tx.select().from(abuseEvents)
					.where(and(eq(abuseEvents.routeId, route.id), or(like(abuseEvents.eventType, "route.%"), like(abuseEvents.eventType, "provider_run.%"))))
					.orderBy(desc(abuseEvents.createdAt), desc(abuseEvents.id))
					.limit(2)
					.all();
				if (refusal?.eventType !== "route.status_changed"
					|| refusal.data.reason !== "provider_definition_pin_mismatch"
					|| refusal.data.from !== "queued"
					|| refusal.data.to !== "needs_human") continue;
				if (requeue?.eventType !== "provider_run.requeued_never_sent" || requeue.runId === null) continue;
				const run = latestRun(tx, route.id);
				if (!run || run.id !== requeue.runId || run.executionStatus !== "starting") continue;
				const markedSince = tx.select({ id: abuseEvents.id }).from(abuseEvents)
					.where(and(
						eq(abuseEvents.runId, run.id),
						eq(abuseEvents.eventType, "provider_run.provider_submission_started"),
						gt(abuseEvents.createdAt, requeue.createdAt),
					))
					.get();
				if (markedSince) continue;
				requeueRoute(tx, { route, run, provider: params.provider, reason: params.reason });
				requeued.push(route.id);
			}
			return requeued;
		},
		{ behavior: "immediate" },
	);
}

/**
 * The 2026-12-06 repair: Name.com replaced its own abuse form with CleanDNS's
 * hosted one, so the old definition's preflight never found its form (or its
 * CSRF handshake) and gave up before its marker. Run once after the deploy of
 * the CleanDNS definition, then delete: the routes are pinned to it, and each
 * run's draft is rebuilt under it (a route without a brand or screenshot is
 * then refused as insufficient evidence).
 *
 *     docker exec <phishingsupport-frontend> bun -e 'const m = await import("/app/src/lib/abuse/persistence/failed_submission_requeue.ts"); console.log(await m.requeueNameComCleanDnsRoutes())'
 */
export async function requeueNameComCleanDnsRoutes(): Promise<bigint[]> {
	const { NAME_COM_PROVIDER } = await import("../providers/name_com/definition");
	return requeueUnfiledSubmissions({
		provider: NAME_COM_PROVIDER,
		routeStatus: "failed",
		failure: "Name.com",
		proof: "before_marker",
		reason: "name_com_cleandns_form",
	});
}
/** Route refusals a missing brand caused, by the `reason` `settleKnownFailure` recorded. */
const BRAND_REASONS = [
	"tucows_requires_a_brand_domain",
	"namesilo_requires_a_verified_brand_website",
	"eranet_requires_a_reference_website",
	"gname_requires_a_reference_website",
];

/**
 * The 2026-11-26 repair: linked reports (exfiltration backends, payload hosts)
 * were stored without `legalBrandUrl`, so providers that need a brand refused
 * them without a run (`insufficient_evidence`). Run once after the deploy where
 * linked reports inherit their page's brand, then delete. In one transaction
 * each such route whose report has no brand and whose source report (named by
 * its `original_request` artifact) has one inherits it, goes back to the status
 * it was refused from, and gets a `submit_provider` job. Routes with any run
 * are skipped: they were prepared or sent. Idempotent. Returns the requeued route IDs.
 *
 *     docker exec <phishingsupport-frontend> bun -e 'const m = await import("/app/src/lib/abuse/persistence/failed_submission_requeue.ts"); console.log(await m.requeueBrandRefusedLinkedRoutes())'
 */
export async function requeueBrandRefusedLinkedRoutes(): Promise<bigint[]> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const requeued: bigint[] = [];
			const routes = tx.select().from(abuseProviderRoutes)
				.where(and(eq(abuseProviderRoutes.status, "insufficient_evidence"), eq(abuseProviderRoutes.routeType, "provider_submission")))
				.all();
			for (const route of routes) {
				const refusal = tx.select().from(abuseEvents)
					.where(and(eq(abuseEvents.routeId, route.id), eq(abuseEvents.eventType, "route.status_changed")))
					.orderBy(desc(abuseEvents.createdAt), desc(abuseEvents.id))
					.all()
					.find((event) => event.data.to === "insufficient_evidence");
				if (typeof refusal?.data.reason !== "string" || !BRAND_REASONS.includes(refusal.data.reason)) continue;
				if (tx.select({ id: abuseProviderRuns.id }).from(abuseProviderRuns).where(eq(abuseProviderRuns.routeId, route.id)).get()) continue;
				const report = tx.select().from(abuseReports).where(eq(abuseReports.id, route.reportId)).get();
				if (!report || report.legalBrandUrl !== null) continue;
				const original = tx.select().from(abuseArtifacts)
					.where(and(eq(abuseArtifacts.reportId, route.reportId), eq(abuseArtifacts.kind, "original_request")))
					.orderBy(desc(abuseArtifacts.createdAt), desc(abuseArtifacts.id))
					.limit(1)
					.get();
				const request = original ? readBlob(original.sha256).toString("utf8") : undefined;
				let sourceId: bigint | undefined;
				try {
					const sourceReportId = request ? (JSON.parse(request) as { sourceReportId?: unknown }).sourceReportId : undefined;
					if (typeof sourceReportId === "string" && /^\d+$/.test(sourceReportId)) sourceId = BigInt(sourceReportId);
				} catch {
					continue;
				}
				if (sourceId === undefined) continue;
				const legalBrandUrl = tx.select({ url: abuseReports.legalBrandUrl }).from(abuseReports).where(eq(abuseReports.id, sourceId)).get()?.url;
				if (!legalBrandUrl) continue;

				const timestamp = now();
				const to = refusal.data.from === "verified" ? "verified" : "queued";
				tx.update(abuseReports).set({ legalBrandUrl, updatedAt: timestamp }).where(eq(abuseReports.id, report.id)).run();
				recordEvent(tx, {
					reportId: report.id,
					eventType: "report.legal_brand_inherited",
					data: { sourceReportId: sourceId.toString(), legalBrandUrl },
				});
				tx.update(abuseProviderRoutes).set({ status: to, updatedAt: timestamp }).where(eq(abuseProviderRoutes.id, route.id)).run();
				recordEvent(tx, {
					reportId: route.reportId,
					targetId: route.targetId,
					routeId: route.id,
					eventType: "route.status_changed",
					data: { from: "insufficient_evidence", to, reason: "linked_brand_inherited" },
				});
				insertQueuedJob(tx, { jobType: "submit_provider", reportId: route.reportId, routeId: route.id, payload: {}, dedupeKey: `provider-submit:${route.id.toString()}` });
				recomputeReportStatusInTransaction(tx, route.reportId, { reason: "linked_brand_inherited", routeId: route.id.toString() });
				requeued.push(route.id);
			}
			return requeued;
		},
		{ behavior: "immediate" },
	);
}
