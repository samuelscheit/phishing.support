import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";

import { getDb, type DbExecutor } from "../../db";
import { abuseArtifacts, abuseMailMessages, abuseProviderRoutes, abuseProviderRuns, abuseReports, abuseTargets, jobs, type AbuseReportStatus } from "../schema";
import { openReportsOfTargets } from "./reports";
import { now, recordEvent } from "./shared";

/** How far a report got, the facts its survival is decided on. */
export type ReportStanding = {
	reportId: bigint;
	submissionId: bigint | null;
	status: AbuseReportStatus;
	createdAt: Date;
	targets: string[];
	/** Its site's escalation job is queued or running. */
	escalating: boolean;
	/** Routes a provider run reached: a delivered mail, a completed submission. */
	deliveredRoutes: number;
	/** Evidence files on it: screenshots, captures, everything but the original request. */
	evidence: number;
};

/**
 * Open reports that name the same targets, which the public API now refuses
 * (`openReportsOfTargets`): the report further along survives
 * (`chooseSurvivor`), and every other report without a case whose targets
 * the survivor all names is a duplicate of it.
 */
export type DuplicateReport = {
	duplicate: ReportStanding;
	survivor: ReportStanding;
	/** Why the survivor was chosen over the duplicate, in words. */
	reason: string;
};

/** A report that waits for the operator: stalled, unlike one whose providers were told and whose ladder runs. */
const STALLED_STATUSES = new Set<AbuseReportStatus>(["needs_human"]);

/**
 * Compare two reports of the same targets, best first: an active report over
 * a stalled one (`needs_human`), one whose escalation runs, more routes that
 * reached their provider, more evidence, and last the older one. Answers the
 * order and the first fact that decided it.
 */
function compareStanding(a: ReportStanding, b: ReportStanding): { order: number; reason: string } {
	const keys: Array<[number, number, string]> = [
		[STALLED_STATUSES.has(a.status) ? 0 : 1, STALLED_STATUSES.has(b.status) ? 0 : 1, "active over stalled"],
		[a.escalating ? 1 : 0, b.escalating ? 1 : 0, "its escalation runs"],
		[a.deliveredRoutes, b.deliveredRoutes, "more routes reached their provider"],
		[a.evidence, b.evidence, "more evidence"],
		[-a.createdAt.getTime(), -b.createdAt.getTime(), "older"],
		[-Number(a.reportId), -Number(b.reportId), "made first"],
	];
	for (const [left, right, reason] of keys) if (left !== right) return { order: right - left, reason };
	return { order: 0, reason: "same report" };
}

const describe = (report: ReportStanding) => `${report.status}${report.escalating ? ", escalating" : ""}, ${report.deliveredRoutes} delivered route(s), ${report.evidence} evidence file(s), ${report.createdAt.toISOString()}`;

/** The report of a group that survives: the first by `compareStanding`. */
export function chooseSurvivor(reports: readonly ReportStanding[]): ReportStanding {
	return [...reports].sort((a, b) => compareStanding(a, b).order)[0]!;
}

function survivalReason(survivor: ReportStanding, duplicate: ReportStanding): string {
	return `${compareStanding(survivor, duplicate).reason}: ${describe(survivor)} vs ${describe(duplicate)}`;
}

function standings(db: DbExecutor, rows: ReadonlyArray<{ reportId: bigint; submissionId: bigint | null; status: AbuseReportStatus; createdAt: Date }>): Map<bigint, ReportStanding> {
	const ids = [...new Set(rows.map((row) => row.reportId))];
	const targets = Map.groupBy(db.select({ reportId: abuseTargets.reportId, target: abuseTargets.normalizedTarget }).from(abuseTargets).where(inArray(abuseTargets.reportId, ids)).orderBy(asc(abuseTargets.ordinal)).all(), (row) => row.reportId);
	const escalating = new Set(db.select({ reportId: jobs.reportId }).from(jobs).where(and(inArray(jobs.reportId, ids), eq(jobs.jobType, "escalate_target"), inArray(jobs.status, ["queued", "running"]))).all().map((row) => row.reportId));
	const delivered = Map.groupBy(
		db.selectDistinct({ reportId: abuseProviderRuns.reportId, routeId: abuseProviderRuns.routeId }).from(abuseProviderRuns).where(and(inArray(abuseProviderRuns.reportId, ids), inArray(abuseProviderRuns.executionStatus, ["delivered", "completed"]))).all(),
		(row) => row.reportId,
	);
	const evidence = Map.groupBy(db.select({ reportId: abuseArtifacts.reportId }).from(abuseArtifacts).where(and(inArray(abuseArtifacts.reportId, ids), ne(abuseArtifacts.kind, "original_request"))).all(), (row) => row.reportId);
	return new Map(rows.map((row) => [row.reportId, {
		...row,
		targets: (targets.get(row.reportId) ?? []).map((target) => target.target),
		escalating: escalating.has(row.reportId),
		deliveredRoutes: delivered.get(row.reportId)?.length ?? 0,
		evidence: evidence.get(row.reportId)?.length ?? 0,
	}]));
}

/**
 * Every report without a case (no submission, no campaign) that duplicates
 * another open report of its targets. Open reports that share a target form
 * one group; its survivor is the one further along (`compareStanding`), a
 * case's report as much as one of the API. A report without a case is a
 * duplicate when the survivor names every one of its targets; one with a
 * target the survivor does not name is left alone, as canceling it would
 * leave that target unreported. Case reports are never duplicates: cases
 * join reports by their own rules. Open is judged as `openReportsOfTargets`
 * does, now.
 */
export async function listDuplicateReports(): Promise<DuplicateReport[]> {
	const db = await getDb();
	const caselessTargets = db.selectDistinct({ target: abuseTargets.normalizedTarget })
		.from(abuseTargets)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseTargets.reportId))
		.where(and(isNull(abuseReports.submissionId), isNull(abuseReports.campaignId)))
		.all()
		.map((row) => row.target);
	const open = openReportsOfTargets(db, caselessTargets, now());
	if (open.length === 0) return [];
	const reports = standings(db, open);

	// Reports sharing a target, transitively, are one group (union-find over report ids).
	const parent = new Map<bigint, bigint>([...reports.keys()].map((id) => [id, id]));
	const root = (id: bigint): bigint => {
		const up = parent.get(id)!;
		if (up === id) return id;
		const top = root(up);
		parent.set(id, top);
		return top;
	};
	for (const rows of Map.groupBy(open, (row) => row.target).values()) {
		for (const row of rows.slice(1)) parent.set(root(row.reportId), root(rows[0]!.reportId));
	}

	const duplicates: DuplicateReport[] = [];
	for (const group of Map.groupBy([...reports.values()], (report) => root(report.reportId)).values()) {
		if (group.length < 2) continue;
		const survivor = chooseSurvivor(group);
		for (const report of group) {
			if (report === survivor || report.submissionId !== null || !report.targets.every((target) => survivor.targets.includes(target))) continue;
			duplicates.push({ duplicate: report, survivor, reason: survivalReason(survivor, report) });
		}
	}
	return duplicates.sort((a, b) => a.duplicate.createdAt.getTime() - b.duplicate.createdAt.getTime());
}

/**
 * Cancel a duplicate report in favor of its survivor, atomically. Nothing is
 * sent and nothing is deleted: a canceled report runs no escalation, gets no
 * site checks, and the worker skips every job of it that would contact a
 * provider (mail, portal, provider API). Its routes, runs, mails and replies
 * stay on it and its page; the survivor gets a reference event naming the
 * duplicate and listing every message of its correspondence, so the
 * survivor's record says what its providers were told and answered before.
 * Replies that still come in are recorded on the duplicate as before. False
 * when the duplicate changed since it was listed.
 */
export async function cancelDuplicateReport(duplicate: DuplicateReport): Promise<boolean> {
	const db = await getDb();
	return db.transaction((tx) => {
		const { reportId, status } = duplicate.duplicate;
		const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, reportId)).get();
		if (!report || report.status !== status) return false;
		tx.update(abuseReports).set({ status: "canceled", updatedAt: now() }).where(eq(abuseReports.id, reportId)).run();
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
		const survivor = duplicate.survivor.reportId.toString();
		recordEvent(tx, { reportId, eventType: "report.status_changed", data: { from: status, to: "canceled", reason: "duplicate_of_open_report", survivorReportId: survivor } });
		recordEvent(tx, { reportId, eventType: "report.merged_into", data: { reportId: survivor, targets: duplicate.duplicate.targets, reason: duplicate.reason } });
		recordEvent(tx, { reportId: duplicate.survivor.reportId, eventType: "report.duplicate_merged", data: { reportId: reportId.toString(), targets: duplicate.duplicate.targets, reason: duplicate.reason, correspondence } });
		return true;
	}, { behavior: "immediate" });
}
