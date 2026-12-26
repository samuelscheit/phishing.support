import { and, asc, count, desc, eq, inArray, isNull, min, ne, notInArray, sql } from "drizzle-orm";

import { abuseEvents, abuseMailMessages, abuseProviderRoutes, abuseReports, abuseTargets } from "../abuse/schema";
import { REPORT_RETRACTED_EVENT } from "../abuse/retraction/events";
import { onPublicWithdrawal } from "../campaign/withdrawals";
import { reportSite } from "../campaign/members";
import { getDb, type DbExecutor } from "../db";
import { submissions } from "../db/schema";
import { isUp, takedownOf } from "../liveness/layer";
import { CONTENT_VERIFIED_EVENT } from "../liveness/content";
import { HOST_MOVED_EVENT } from "../liveness/moves";
import { afterDelivery, siteObservations, type SiteObservation } from "../liveness/observations";
import { observedProtection } from "../liveness/protection";
import { siteChecks } from "../liveness/schema";
import type { ProviderRouteRecord } from "./aggregate";
import { organisationOf } from "./organisation";
import { roleOf } from "./role";
import { protectionOf, type ProtectionMetrics } from "./protection";
import { outcomeBeforeWithdrawal, routeEventFacts, wasDelivered } from "./route_outcome";

/** Stats are recomputed at most this often; a new reply shows up on the public pages within minutes. */
const CACHE_MS = 5 * 60_000;

/**
 * The takedown record of a route's site, measured from when the route
 * delivered its report: a site already down then, or not checked since, says
 * nothing about this provider. The report feed uses the latest observation
 * independently of this route's eligibility.
 */
function routeTakedown(checks: readonly SiteObservation[] | undefined, since: Date) {
	if (!checks?.length) return undefined;
	const before = checks.findLast((check) => check.checkedAt <= since);
	const { alreadyRemoved, later } = afterDelivery(checks, since);
	if (alreadyRemoved || (before && observedProtection(before.state))) return undefined;
	const latest = later.at(-1);
	if (!latest) return undefined;
	// A bare 404, parking page or transient timeout cannot establish a removal.
	const independentlyChecked = later.filter((check) => isUp(check.state) || observedProtection(check.state));
	const history = takedownOf(independentlyChecked, since);
	const first = independentlyChecked.find((check) => observedProtection(check.state));
	const explicitLayer = first && ["domain_suspended", "host_suspended", "cdn_blocked"].includes(first.state);
	return { ...history, state: latest.state, stillOnline: isUp(latest.state), layer: explicitLayer ? history.layer : undefined };
}

/** Read the observation facts without loading page captures or correspondence. */
function loadObservations(db: DbExecutor): Map<bigint, SiteObservation[]> {
	const checks = Map.groupBy(db.select({ targetId: siteChecks.targetId, state: siteChecks.state, checkedAt: siteChecks.checkedAt })
		.from(siteChecks).orderBy(asc(siteChecks.targetId), asc(siteChecks.checkedAt), asc(siteChecks.id)).all(), (row) => row.targetId);
	const data = abuseEvents.data;
	const events = Map.groupBy(db.select({
		targetId: abuseEvents.targetId, eventType: abuseEvents.eventType,
		data: sql`case when ${abuseEvents.eventType} = ${HOST_MOVED_EVENT} then ${data}
			else json_object('tier', ${data}->>'$.tier', 'verdict', ${data}->>'$.verdict', 'state', ${data}->>'$.state', 'checkedAt', ${data}->>'$.checkedAt') end`.mapWith(data),
	}).from(abuseEvents).where(inArray(abuseEvents.eventType, [CONTENT_VERIFIED_EVENT, HOST_MOVED_EVENT]))
		.orderBy(asc(abuseEvents.createdAt), asc(abuseEvents.id)).all(), (row) => row.targetId);
	const observations = new Map<bigint, SiteObservation[]>();
	for (const target of new Set([...checks.keys(), ...events.keys()])) {
		if (target !== null) observations.set(target, siteObservations(target, checks.get(target) ?? [], events.get(target) ?? []));
	}
	return observations;
}

/**
 * Every provider route with its outcome and the takedown record of its site.
 * A canceled report never appears in public correspondence or provider rankings.
 */
export async function loadProviderRouteRecords(): Promise<ProviderRouteRecord[]> {
	return (await getDb()).transaction((tx) => routeRecords(tx, loadObservations(tx)).records);
}

function routeRecords(db: DbExecutor, checks: ReadonlyMap<bigint, SiteObservation[]>) {
	const routes = db
		.select({
			route: {
				id: abuseProviderRoutes.id,
				reportId: abuseProviderRoutes.reportId,
				targetId: abuseProviderRoutes.targetId,
				routeType: abuseProviderRoutes.routeType,
				status: abuseProviderRoutes.status,
				providerRegistryKey: abuseProviderRoutes.providerRegistryKey,
				providerDisplayName: abuseProviderRoutes.providerDisplayName,
				verifiedEmail: abuseProviderRoutes.verifiedEmail,
				resolverProvenance: abuseProviderRoutes.resolverProvenance,
				createdAt: abuseProviderRoutes.createdAt,
			},
			target: { normalizedTarget: abuseTargets.normalizedTarget, targetType: abuseTargets.targetType },
			report: { createdAt: abuseReports.createdAt, submissionId: abuseReports.submissionId, status: abuseReports.status, idempotencyKey: abuseReports.idempotencyKey },
		})
		.from(abuseProviderRoutes)
		.innerJoin(abuseTargets, eq(abuseTargets.id, abuseProviderRoutes.targetId))
		.innerJoin(abuseReports, eq(abuseReports.id, abuseProviderRoutes.reportId))
		.where(ne(abuseProviderRoutes.routeType, "manual_unroutable"))
		.all();
	const withdrawnAt = new Map(db.select({ reportId: abuseEvents.reportId, at: min(abuseEvents.createdAt) }).from(abuseEvents)
		.where(eq(abuseEvents.eventType, REPORT_RETRACTED_EVENT))
		.groupBy(abuseEvents.reportId).all().map(({ reportId, at }) => [reportId, at!]));
	const messages = Map.groupBy(
		db.select({
			routeId: abuseMailMessages.routeId,
			direction: abuseMailMessages.direction,
			kind: abuseMailMessages.kind,
			status: abuseMailMessages.status,
			classification: abuseMailMessages.classification,
			correlationKey: abuseMailMessages.correlationKey,
			occurredAt: abuseMailMessages.occurredAt,
		}).from(abuseMailMessages).all(),
		(message) => message.routeId,
	);
	const events = Map.groupBy(
		db.select({ routeId: abuseEvents.routeId, eventType: abuseEvents.eventType, data: abuseEvents.data, createdAt: abuseEvents.createdAt })
			.from(abuseEvents)
			.where(inArray(abuseEvents.eventType, ["route.status_changed", "provider_decision.not_answered"]))
			.orderBy(asc(abuseEvents.createdAt), asc(abuseEvents.id))
			.all(),
		(event) => event.routeId,
	);
	const delivered = new Set<bigint>();
	const records: ProviderRouteRecord[] = [];
	for (const { route, target, report } of routes) {
		const withdrawn = withdrawnAt.get(route.reportId);
		// Held dismissals and duplicate merges have no false-positive withdrawal event.
		if (report.status === "canceled" && !withdrawn) continue;
		const routeEvents = events.get(route.id) ?? [];
		const outcome = outcomeBeforeWithdrawal({
			routeType: route.routeType,
			status: route.status,
			createdAt: route.createdAt,
			...routeEventFacts(routeEvents),
			messages: messages.get(route.id) ?? [],
		}, withdrawn);
		if (report.submissionId !== null && report.idempotencyKey === null && outcome.sentAt && wasDelivered(outcome.verdict)) {
			delivered.add(route.reportId);
		}
		if (withdrawn) continue;
		const organisation = organisationOf(route);
		const timeline = checks.get(route.targetId);
		const takedown = outcome.sentAt && wasDelivered(outcome.verdict) ? routeTakedown(timeline, outcome.sentAt) : undefined;
		records.push({
			routeId: route.id,
			reportId: route.reportId,
			submissionId: report.submissionId,
			target: target.normalizedTarget,
			targetType: target.targetType,
			organisation,
			role: roleOf(route, target.targetType, organisation),
			channel: route.routeType,
			reportedAt: report.createdAt,
			outcome,
			latestCheck: timeline?.at(-1),
			...(takedown ? { takedown } : {}),
		});
	}
	const withdrawn = [...delivered].filter((reportId) => withdrawnAt.has(reportId)).length;
	return { records, withdrawals: {
		delivered: delivered.size, withdrawn,
		...(delivered.size ? { perThousand: Math.round(withdrawn * 10_000 / delivered.size) / 10 } : {}),
	} };
}

/** A report as the public list shows it, whether or not any provider could be reached. */
export type ReportSummary = {
	reportId: bigint;
	submissionId: bigint | null;
	status: string;
	allegationCategory: string;
	createdAt: Date;
	targets: string[];
	sites: Array<{ site: string; latest?: SiteObservation }>;
};

/** Every report the public list shows, newest first; a canceled one (dismissed while held, or retracted as a false positive) is withdrawn and not listed. */
export async function loadReportSummaries(): Promise<ReportSummary[]> {
	return (await getDb()).transaction((tx) => reportSummaries(tx, loadObservations(tx)));
}

function reportSummaries(db: DbExecutor, checks: ReadonlyMap<bigint, SiteObservation[]>): ReportSummary[] {
	const targets = Map.groupBy(
		db.select({ id: abuseTargets.id, reportId: abuseTargets.reportId, targetType: abuseTargets.targetType,
			normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls,
		}).from(abuseTargets).orderBy(asc(abuseTargets.ordinal)).all(),
		(target) => target.reportId,
	);
	return db
		.select({ reportId: abuseReports.id, submissionId: abuseReports.submissionId, status: abuseReports.status, allegationCategory: abuseReports.allegationCategory, createdAt: abuseReports.createdAt })
		.from(abuseReports)
		.where(ne(abuseReports.status, "canceled"))
		.orderBy(desc(abuseReports.createdAt))
		.all()
		.map((report) => {
			const rows = targets.get(report.reportId) ?? [];
			const sites = rows.flatMap((target) => target.targetType === "domain" || target.targetType === "ip"
				? [{ site: reportSite(target), latest: checks.get(target.id)?.at(-1) }] : []);
			return { ...report, targets: rows.map((target) => target.normalizedTarget), sites };
		});
}

export type ProviderDataset = { records: ProviderRouteRecord[]; reports: ReportSummary[] };
export type WithdrawalMetrics = { delivered: number; withdrawn: number; perThousand?: number };
type ProviderSnapshot = ProviderDataset & { protection: ProtectionMetrics; withdrawals: WithdrawalMetrics };

/** Keep all denominators, observations and displayed rows in the same SQLite snapshot. */
export async function loadProviderSnapshot(now = new Date()): Promise<ProviderSnapshot> {
	return (await getDb()).transaction((tx) => {
		const checks = loadObservations(tx);
		const { records, withdrawals } = routeRecords(tx, checks);
		return { records, reports: reportSummaries(tx, checks), protection: protectionOf(primaryWebsites(tx), checks, now), withdrawals };
	});
}

/** Count primary website reports from the reports themselves, including those without a route. */
function primaryWebsites(db: DbExecutor) {
	return db.select({ targetId: abuseTargets.id, reportedAt: abuseReports.createdAt })
		.from(abuseReports)
		.innerJoin(submissions, eq(submissions.id, abuseReports.submissionId))
		.innerJoin(abuseTargets, eq(abuseTargets.reportId, abuseReports.id))
		.where(and(
			eq(submissions.kind, "website"), isNull(abuseReports.idempotencyKey), eq(abuseTargets.ordinal, 0),
			inArray(abuseTargets.targetType, ["domain", "ip"]),
			notInArray(abuseReports.status, ["canceled", "awaiting_malware_proof", "investigating"]),
		)).all();
}

type SnapshotCache = {
	db: Awaited<ReturnType<typeof getDb>>;
	withdrawals: number;
	served?: { at: number; dataset: ProviderSnapshot };
	refreshing?: Promise<ProviderSnapshot>;
};
let cache: SnapshotCache | undefined;

// In-flight refreshes can only update their detached cache, never republish a withdrawn case.
onPublicWithdrawal(() => { cache = undefined; });

function refreshDataset(entry: SnapshotCache, now: number): Promise<ProviderSnapshot> {
	if (entry.refreshing) return entry.refreshing;
	const pending = loadProviderSnapshot(new Date(now))
		.then((dataset) => {
			entry.served = { at: now, dataset };
			return dataset;
		})
		.finally(() => {
			entry.refreshing = undefined;
		});
	entry.refreshing = pending;
	return pending;
}

/**
 * Every route record and report, stale-while-revalidate: after the first load,
 * requests past CACHE_MS receive the previous snapshot immediately while one
 * refresh updates it in the background.
 */
export async function providerDataset(now = Date.now()): Promise<ProviderSnapshot> {
	const db = await getDb();
	// The separate worker and maintenance commands cannot signal this process.
	// Only the indexed withdrawal events need checking, not the whole job log.
	const withdrawals = db.select({ n: count() }).from(abuseEvents).where(eq(abuseEvents.eventType, REPORT_RETRACTED_EVENT)).get()!.n;
	if (cache?.db !== db || cache.withdrawals !== withdrawals) cache = { db, withdrawals };
	if (!cache.served) return refreshDataset(cache, now);
	if (now - cache.served.at > CACHE_MS) refreshDataset(cache, now).catch((error: unknown) => console.error("Provider dataset refresh failed", error));
	return cache.served.dataset;
}
