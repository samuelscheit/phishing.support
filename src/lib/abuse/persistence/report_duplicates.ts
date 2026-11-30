import { and, asc, desc, eq, inArray, isNull, ne } from "drizzle-orm";

import { getDb, type DbExecutor } from "../../db";
import { abuseArtifacts, abuseMailMessages, abuseProviderRoutes, abuseProviderRuns, abuseReports, abuseTargets, jobs, type AbuseReportStatus, type AbuseRouteStatus } from "../schema";
import { PASSIVE_JOB_TYPES } from "../worker/jobs";
import { openReportsOfGroups, targetDedupeGroup } from "./reports";
import { withdrawReportsIn } from "./retraction";
import { now, recordEvent } from "./shared";

/** How far a report got, the facts its survival is decided on. */
export type ReportStanding = {
	reportId: bigint;
	submissionId: bigint | null;
	status: AbuseReportStatus;
	createdAt: Date;
	targets: string[];
	/** The site group of each target (`targetDedupeGroup`); undefined for one compared with nothing. */
	groups: Array<string | undefined>;
	/** Its site's escalation job is queued or running. */
	escalating: boolean;
	/** Routes a provider run reached: a delivered mail, a completed submission. */
	deliveredRoutes: number;
	/** Evidence files on it: screenshots, captures, everything but the original request. */
	evidence: number;
};

/** A provider's message on a duplicate that no message of ours answered yet: the operator answers it by hand once the duplicate is canceled. */
export type OpenProviderThread = { routeId: bigint; provider: string; from: string | null; subject: string | null; at: Date };

/**
 * Open reports of the same site groups, which the public API now refuses
 * (`openReportsOfGroups`): the report further along survives
 * (`chooseSurvivor`), and every other report without a case whose targets
 * all lie in the survivor's site groups is a duplicate of it.
 */
export type DuplicateReport = {
	duplicate: ReportStanding;
	survivor: ReportStanding;
	/** Why the survivor was chosen over the duplicate, in words. */
	reason: string;
	openThreads: OpenProviderThread[];
};

/** A report that waits for the operator: stalled, unlike one whose providers were told and whose ladder runs. */
const STALLED_STATUSES = new Set<AbuseReportStatus>(["needs_human"]);

/**
 * Routes of a duplicate that have not reached their provider or wait for a
 * step of ours (a portal filing, a retry, the operator): canceled with it. A
 * route that reached its provider keeps its status and record; one running
 * may be crossing the provider's boundary and is left in flight.
 */
const PENDING_ROUTE_STATUSES: readonly AbuseRouteStatus[] = ["awaiting_approval", "resolving", "verified", "queued", "escalating_to_portal", "delivery_failed", "needs_human"];

const order = (a: bigint | number, b: bigint | number) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Compare two reports of the same site groups, best first: an active report
 * over a stalled one (`needs_human`), one whose escalation runs, more routes
 * that reached their provider, more evidence, and last the older one. Answers
 * the order and the first fact that decided it.
 */
function compareStanding(a: ReportStanding, b: ReportStanding): { order: number; reason: string } {
	const keys: Array<[number, string]> = [
		[order(STALLED_STATUSES.has(b.status) ? 0 : 1, STALLED_STATUSES.has(a.status) ? 0 : 1), "active over stalled"],
		[order(b.escalating ? 1 : 0, a.escalating ? 1 : 0), "its escalation runs"],
		[order(b.deliveredRoutes, a.deliveredRoutes), "more routes reached their provider"],
		[order(b.evidence, a.evidence), "more evidence"],
		[order(a.createdAt.getTime(), b.createdAt.getTime()), "older"],
		[order(a.reportId, b.reportId), "made first"],
	];
	return keys.map(([result, reason]) => ({ order: result, reason })).find((key) => key.order !== 0) ?? { order: 0, reason: "same report" };
}

const describe = (report: ReportStanding) => `${report.status}${report.escalating ? ", escalating" : ""}, ${report.deliveredRoutes} delivered route(s), ${report.evidence} evidence file(s), ${report.createdAt.toISOString()}`;

/** The report of a group that survives: the first by `compareStanding`. */
export function chooseSurvivor(reports: readonly ReportStanding[]): ReportStanding {
	return [...reports].sort((a, b) => compareStanding(a, b).order)[0]!;
}

function standings(db: DbExecutor, rows: ReadonlyArray<{ reportId: bigint; submissionId: bigint | null; status: AbuseReportStatus; createdAt: Date }>): Map<bigint, ReportStanding> {
	const ids = [...new Set(rows.map((row) => row.reportId))];
	const targets = Map.groupBy(db.select().from(abuseTargets).where(inArray(abuseTargets.reportId, ids)).orderBy(asc(abuseTargets.ordinal)).all(), (row) => row.reportId);
	const escalating = new Set(db.select({ reportId: jobs.reportId }).from(jobs).where(and(inArray(jobs.reportId, ids), eq(jobs.jobType, "escalate_target"), inArray(jobs.status, ["queued", "running"]))).all().map((row) => row.reportId));
	const delivered = Map.groupBy(
		db.selectDistinct({ reportId: abuseProviderRuns.reportId, routeId: abuseProviderRuns.routeId }).from(abuseProviderRuns).where(and(inArray(abuseProviderRuns.reportId, ids), inArray(abuseProviderRuns.executionStatus, ["delivered", "completed"]))).all(),
		(row) => row.reportId,
	);
	const evidence = Map.groupBy(db.select({ reportId: abuseArtifacts.reportId }).from(abuseArtifacts).where(and(inArray(abuseArtifacts.reportId, ids), ne(abuseArtifacts.kind, "original_request"))).all(), (row) => row.reportId);
	return new Map(rows.map((row) => {
		const own = targets.get(row.reportId) ?? [];
		return [row.reportId, {
			reportId: row.reportId,
			submissionId: row.submissionId,
			status: row.status,
			createdAt: row.createdAt,
			targets: own.map((target) => target.normalizedTarget),
			groups: own.map(targetDedupeGroup),
			escalating: escalating.has(row.reportId),
			deliveredRoutes: delivered.get(row.reportId)?.length ?? 0,
			evidence: evidence.get(row.reportId)?.length ?? 0,
		}];
	}));
}

/** The routes of a report whose last message is the provider's: it asked or answered, and nothing of ours followed. */
function openThreads(db: DbExecutor, reportId: bigint): OpenProviderThread[] {
	const messages = db.select({ routeId: abuseMailMessages.routeId, direction: abuseMailMessages.direction, from: abuseMailMessages.fromAddress, subject: abuseMailMessages.subject, at: abuseMailMessages.occurredAt, provider: abuseProviderRoutes.providerDisplayName })
		.from(abuseMailMessages)
		.innerJoin(abuseProviderRoutes, eq(abuseProviderRoutes.id, abuseMailMessages.routeId))
		.where(eq(abuseMailMessages.reportId, reportId))
		.orderBy(desc(abuseMailMessages.occurredAt))
		.all();
	return [...Map.groupBy(messages, (message) => message.routeId!).values()]
		.map((thread) => thread[0]!)
		.filter((last) => last.direction === "inbound")
		.map((last) => ({ routeId: last.routeId!, provider: last.provider, from: last.from, subject: last.subject, at: last.at }));
}

/**
 * Every report without a case (no submission, no campaign) that duplicates
 * another open report of its site groups. Open reports that share a site
 * group (`targetDedupeGroup`: two forms of docs.google.com, or kit.pages.dev
 * and other.pages.dev, are not one) form one group; its survivor is the one
 * further along (`compareStanding`), a case's report as much as one of the
 * API. A report without a case is a duplicate when each of its targets lies
 * in a site group of the survivor; one with a target the survivor lacks, or
 * a target compared with nothing, is left alone, as canceling it would leave
 * that target unreported. Case reports are never duplicates: cases join
 * reports by their own rules. Open is judged as `openReportsOfGroups` does,
 * now.
 */
export async function listDuplicateReports(): Promise<DuplicateReport[]> {
	const db = await getDb();
	const caselessGroups = db.select({ targetType: abuseTargets.targetType, normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls })
		.from(abuseTargets)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseTargets.reportId))
		.where(and(isNull(abuseReports.submissionId), isNull(abuseReports.campaignId)))
		.all()
		.flatMap((target) => targetDedupeGroup(target) ?? []);
	const open = openReportsOfGroups(db, caselessGroups, now());
	if (open.length === 0) return [];
	const reports = standings(db, open);

	// Reports sharing a site group, transitively, are one group (union-find over report ids).
	const parent = new Map<bigint, bigint>([...reports.keys()].map((id) => [id, id]));
	const root = (id: bigint): bigint => {
		const up = parent.get(id)!;
		if (up === id) return id;
		const top = root(up);
		parent.set(id, top);
		return top;
	};
	for (const rows of Map.groupBy(open, (row) => row.group).values()) {
		for (const row of rows.slice(1)) parent.set(root(row.reportId), root(rows[0]!.reportId));
	}

	const duplicates: DuplicateReport[] = [];
	for (const group of Map.groupBy([...reports.values()], (report) => root(report.reportId)).values()) {
		if (group.length < 2) continue;
		const survivor = chooseSurvivor(group);
		for (const report of group) {
			if (report === survivor || report.submissionId !== null || !report.groups.every((site) => site !== undefined && survivor.groups.includes(site))) continue;
			duplicates.push({ duplicate: report, survivor, reason: `${compareStanding(survivor, report).reason}: ${describe(survivor)} vs ${describe(report)}`, openThreads: openThreads(db, report.reportId) });
		}
	}
	return duplicates.sort((a, b) => order(a.duplicate.createdAt.getTime(), b.duplicate.createdAt.getTime()));
}

/**
 * Cancel a duplicate report in favor of its survivor, atomically, as a
 * retraction withdraws a report (`withdrawReportsIn`): the report is
 * canceled, its queued jobs are dropped but those that only read what
 * providers say, and each route still pending (`PENDING_ROUTE_STATUSES`) is
 * canceled so none waits forever; a route a job holds is left in flight.
 * Jobs queued later are skipped by the worker (worker/withdrawn.ts). Nothing
 * is sent and nothing is deleted: routes, runs, mails and replies stay on
 * the duplicate and its page, and the survivor gets a reference event naming
 * the duplicate and listing every message of its correspondence. Provider
 * questions the duplicate leaves open are its `openThreads`, for the
 * operator. Undefined when the duplicate changed since it was listed.
 */
export async function cancelDuplicateReport(duplicate: DuplicateReport): Promise<{ canceledRoutes: bigint[]; inFlightRoutes: bigint[] } | undefined> {
	const db = await getDb();
	return db.transaction((tx) => {
		const { reportId, status } = duplicate.duplicate;
		const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, reportId)).get();
		if (!report || report.status !== status) return undefined;
		const survivor = duplicate.survivor.reportId.toString();
		const routes = tx.select({ id: abuseProviderRoutes.id, from: abuseProviderRoutes.status }).from(abuseProviderRoutes).where(eq(abuseProviderRoutes.reportId, reportId)).all();
		const pending = routes.filter((route) => PENDING_ROUTE_STATUSES.includes(route.from));
		const withdrawn = withdrawReportsIn(tx, { reportIds: [reportId], routes: pending, keepJobTypes: PASSIVE_JOB_TYPES, reportEventType: "report.status_changed", reason: "duplicate_of_open_report", routeReason: "duplicate_of_open_report", at: now() });
		const correspondence = tx.select({
			id: abuseMailMessages.id,
			direction: abuseMailMessages.direction,
			kind: abuseMailMessages.kind,
			status: abuseMailMessages.status,
			from: abuseMailMessages.fromAddress,
			to: abuseMailMessages.toAddresses,
			subject: abuseMailMessages.subject,
			occurredAt: abuseMailMessages.occurredAt,
			provider: abuseProviderRoutes.providerDisplayName,
		})
			.from(abuseMailMessages)
			.leftJoin(abuseProviderRoutes, eq(abuseProviderRoutes.id, abuseMailMessages.routeId))
			.where(eq(abuseMailMessages.reportId, reportId))
			.orderBy(asc(abuseMailMessages.occurredAt))
			.all()
			.map((message) => ({ ...message, id: message.id.toString(), occurredAt: message.occurredAt.toISOString() }));
		const inFlightRoutes = [...withdrawn.inFlight, ...routes.filter((route) => route.from === "running" || route.from === "unknown_external_state").map((route) => route.id)];
		recordEvent(tx, { reportId, eventType: "report.merged_into", data: { reportId: survivor, targets: duplicate.duplicate.targets, reason: duplicate.reason, canceledRoutes: withdrawn.canceled.map(String), inFlightRoutes: inFlightRoutes.map(String) } });
		recordEvent(tx, { reportId: duplicate.survivor.reportId, eventType: "report.duplicate_merged", data: { reportId: reportId.toString(), targets: duplicate.duplicate.targets, reason: duplicate.reason, correspondence } });
		return { canceledRoutes: withdrawn.canceled, inFlightRoutes };
	}, { behavior: "immediate" });
}
