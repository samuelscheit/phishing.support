import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";

import { abuseEvents, abuseMailMessages, abuseProviderRoutes, abuseReports, abuseTargets } from "../abuse/schema";
import { getDb } from "../db";
import { isDown, takedownOf } from "../liveness/layer";
import { listSiteChecks } from "../liveness/repository";
import type { SiteCheck } from "../liveness/schema";
import type { ProviderRouteRecord } from "./aggregate";
import { organisationOf } from "./organisation";
import { roleOf } from "./role";
import { routeEventFacts, routeOutcomeOf, type RouteMessageFact } from "./route_outcome";

/** Stats are recomputed at most this often; a new reply shows up on the public pages within minutes. */
const CACHE_MS = 5 * 60_000;

/**
 * The takedown record of a route's site, measured from when the route
 * delivered its report: a site already down then, or not checked since, says
 * nothing about this provider. A route never delivered is measured from the
 * report, for the site state the report list shows.
 */
function routeTakedown(checks: readonly SiteCheck[] | undefined, since: Date) {
	if (!checks?.length) return undefined;
	const at = since.getTime();
	const before = checks.filter((check) => check.checkedAt.getTime() < at).at(-1);
	if (before && isDown(before.state)) return undefined;
	if (!checks.some((check) => check.checkedAt.getTime() >= at)) return undefined;
	return takedownOf(checks, since);
}

/**
 * Every provider route with its outcome and the takedown record of its site.
 * Five reads, none of them of message bodies: the whole history fits in
 * memory, and one pass over it serves every page. A canceled report (held
 * and dismissed, or retracted as a false positive) measures no provider.
 */
export async function loadProviderRouteRecords(): Promise<ProviderRouteRecord[]> {
	const db = await getDb();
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
			report: { createdAt: abuseReports.createdAt, submissionId: abuseReports.submissionId },
		})
		.from(abuseProviderRoutes)
		.innerJoin(abuseTargets, eq(abuseTargets.id, abuseProviderRoutes.targetId))
		.innerJoin(abuseReports, eq(abuseReports.id, abuseProviderRoutes.reportId))
		.where(and(ne(abuseProviderRoutes.routeType, "manual_unroutable"), ne(abuseReports.status, "canceled")))
		.all();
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
			.all(),
		(event) => event.routeId,
	);
	const checks = Map.groupBy(await listSiteChecks(), (check: SiteCheck) => check.targetId);

	return routes.map(({ route, target, report }) => {
		const routeEvents = events.get(route.id) ?? [];
		const organisation = organisationOf(route);
		const outcome = routeOutcomeOf({
			routeType: route.routeType,
			status: route.status,
			createdAt: route.createdAt,
			...routeEventFacts(routeEvents),
			messages: (messages.get(route.id) ?? []) as RouteMessageFact[],
		});
		const takedown = routeTakedown(checks.get(route.targetId), outcome.sentAt ?? report.createdAt);
		return {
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
			...(takedown ? { takedown } : {}),
		};
	});
}

/** A report as the public list shows it, whether or not any provider could be reached. */
export type ReportSummary = {
	reportId: bigint;
	submissionId: bigint | null;
	status: string;
	allegationCategory: string;
	createdAt: Date;
	targets: string[];
};

/** Every report the public list shows, newest first; a canceled one (dismissed while held, or retracted as a false positive) is withdrawn and not listed. */
export async function loadReportSummaries(): Promise<ReportSummary[]> {
	const db = await getDb();
	const targets = Map.groupBy(
		db.select({ reportId: abuseTargets.reportId, normalizedTarget: abuseTargets.normalizedTarget }).from(abuseTargets).orderBy(asc(abuseTargets.createdAt)).all(),
		(target) => target.reportId,
	);
	return db
		.select({ reportId: abuseReports.id, submissionId: abuseReports.submissionId, status: abuseReports.status, allegationCategory: abuseReports.allegationCategory, createdAt: abuseReports.createdAt })
		.from(abuseReports)
		.where(ne(abuseReports.status, "canceled"))
		.orderBy(desc(abuseReports.createdAt))
		.all()
		.map((report) => ({ ...report, targets: (targets.get(report.reportId) ?? []).map((target) => target.normalizedTarget) }));
}

export type ProviderDataset = { records: ProviderRouteRecord[]; reports: ReportSummary[] };

let served: { at: number; dataset: ProviderDataset } | undefined;
let refreshing: Promise<ProviderDataset> | undefined;

function refreshDataset(now: number): Promise<ProviderDataset> {
	if (refreshing) return refreshing;
	const pending = Promise.all([loadProviderRouteRecords(), loadReportSummaries()])
		.then(([records, reports]) => {
			const dataset = { records, reports };
			served = { at: now, dataset };
			return dataset;
		})
		.finally(() => {
			if (refreshing === pending) refreshing = undefined;
		});
	refreshing = pending;
	return pending;
}

/**
 * Every route record and report, stale-while-revalidate: after the first load,
 * requests past CACHE_MS receive the previous snapshot immediately while one
 * refresh updates it in the background.
 */
export async function providerDataset(now = Date.now()): Promise<ProviderDataset> {
	if (!served) return refreshDataset(now);
	if (now - served.at > CACHE_MS) refreshDataset(now).catch((error: unknown) => console.error("Provider dataset refresh failed", error));
	return served.dataset;
}
