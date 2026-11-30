import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import { getDb } from "../../db";
import { abuseReports, abuseTargets, type AbuseReportStatus } from "../schema";
import { openReportsOfTargets, type OpenTargetReport } from "./reports";
import { now, recordEvent } from "./shared";

/**
 * A report without a case made while open reports named all its targets,
 * which the public API now refuses (`openReportsOfTargets`): a second
 * report of the same sites to the same providers, beside the first.
 */
export type DuplicateReport = {
	duplicate: { reportId: bigint; status: AbuseReportStatus; createdAt: Date; targets: string[] };
	/** The oldest open report that named the duplicate's first target; it stays. */
	kept: Pick<OpenTargetReport, "reportId" | "submissionId" | "status" | "createdAt">;
};

/**
 * Every open report without a case (no submission, no campaign) whose every
 * target an older open report named when it was made, oldest first. A report
 * with a target no other report named is not a duplicate: canceling it would
 * leave that target unreported. A report this list cancels never stays for
 * a later one. Whether a report stands is judged as `openReportsOfTargets`
 * does, by its status and takedown now; a duplicate that no longer stands
 * itself (ended, taken down, past the window) is left alone.
 */
export async function listDuplicateReports(): Promise<DuplicateReport[]> {
	const db = await getDb();
	const caseless = db.select({ id: abuseReports.id, status: abuseReports.status, createdAt: abuseReports.createdAt })
		.from(abuseReports)
		.where(and(isNull(abuseReports.submissionId), isNull(abuseReports.campaignId)))
		.orderBy(asc(abuseReports.createdAt), asc(abuseReports.id))
		.all();
	const targets = Map.groupBy(
		caseless.length ? db.select({ reportId: abuseTargets.reportId, target: abuseTargets.normalizedTarget }).from(abuseTargets).where(inArray(abuseTargets.reportId, caseless.map((report) => report.id))).all() : [],
		(row) => row.reportId,
	);
	const duplicates: DuplicateReport[] = [];
	const canceled = new Set<bigint>();
	for (const report of caseless) {
		const names = (targets.get(report.id) ?? []).map((row) => row.target);
		// Older reports that stood for its targets when it was made, and still stand now.
		const older = openReportsOfTargets(db, names, report.createdAt)
			.filter((other) => !canceled.has(other.reportId) && (other.createdAt.getTime() < report.createdAt.getTime() || other.reportId < report.id));
		const self = openReportsOfTargets(db, names, now()).some((other) => other.reportId === report.id);
		if (!self || names.length === 0 || !names.every((name) => older.some((other) => other.target === name))) continue;
		const kept = older.find((other) => other.target === names[0])!;
		duplicates.push({
			duplicate: { reportId: report.id, status: report.status, createdAt: report.createdAt, targets: names },
			kept: { reportId: kept.reportId, submissionId: kept.submissionId, status: kept.status, createdAt: kept.createdAt },
		});
		canceled.add(report.id);
	}
	return duplicates;
}

/**
 * Cancel a duplicate report in favor of the report that stays, atomically.
 * Nothing is sent and nothing is deleted: a canceled report runs no
 * escalation, gets no site checks, and the worker skips every job of it that
 * would contact a provider (mail, portal, provider API). Its routes, provider
 * runs, mails and replies stay on it and on its page, both reports name each
 * other in an event, and replies that still come in are recorded on it as
 * before. False when the report changed meanwhile (canceled, ended).
 */
export async function cancelDuplicateReport(duplicate: DuplicateReport): Promise<boolean> {
	const db = await getDb();
	return db.transaction((tx) => {
		const { reportId } = duplicate.duplicate;
		const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, reportId)).get();
		if (!report || report.status !== duplicate.duplicate.status) return false;
		tx.update(abuseReports).set({ status: "canceled", updatedAt: now() }).where(eq(abuseReports.id, reportId)).run();
		const kept = duplicate.kept.reportId.toString();
		recordEvent(tx, { reportId, eventType: "report.status_changed", data: { from: report.status, to: "canceled", reason: "duplicate_of_open_report", keptReportId: kept } });
		recordEvent(tx, { reportId, eventType: "report.merged_into", data: { reportId: kept, targets: duplicate.duplicate.targets } });
		recordEvent(tx, { reportId: duplicate.kept.reportId, eventType: "report.duplicate_merged", data: { reportId: reportId.toString(), targets: duplicate.duplicate.targets } });
		return true;
	}, { behavior: "immediate" });
}
