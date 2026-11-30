import { and, eq, gt, inArray, ne, notInArray } from "drizzle-orm";

import { getDb } from "../../db";
import { submissions, type SubmissionVerdictOverride } from "../../db/schema";
import { abuseProviderRoutes, abuseReports, jobs, type AbuseRouteStatus, type JobType } from "../schema";
import { REPORT_RETRACTED_EVENT } from "../retraction/events";
import { now, recordEvent } from "./shared";

/**
 * Withdraw retracted cases in one transaction: each case takes the
 * operator's verdict (a case retracted before keeps its first one), each of
 * their reports is canceled (which no route transition reopens), the jobs
 * still waiting for those reports are dropped but those of `keepJobTypes`
 * (reading the providers' answers), and each route that never
 * reached its provider is canceled. A route is canceled only as it was
 * planned (`from`) and while no job holds it: one whose job is running may
 * be reaching its provider right now and is returned as in flight, for a
 * later run to retract once its job has settled.
 */
export async function withdrawRetractedCases(params: {
	submissionIds: readonly bigint[];
	reportIds: readonly bigint[];
	routes: ReadonlyArray<{ id: bigint; from: AbuseRouteStatus }>;
	keepJobTypes: readonly JobType[];
	override: SubmissionVerdictOverride;
	at: Date;
}): Promise<{ canceled: bigint[]; inFlight: bigint[] }> {
	const db = await getDb();
	return db.transaction((tx) => {
		if (params.submissionIds.length) {
			tx.update(submissions)
				.set({ status: "retracted", verdictOverride: params.override, updatedAt: params.at })
				.where(and(inArray(submissions.id, [...params.submissionIds]), ne(submissions.status, "retracted")))
				.run();
		}
		for (const reportId of params.reportIds) {
			const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, reportId)).get();
			if (!report || report.status === "canceled") continue;
			tx.update(abuseReports).set({ status: "canceled", updatedAt: params.at }).where(eq(abuseReports.id, reportId)).run();
			recordEvent(tx, { reportId, eventType: REPORT_RETRACTED_EVENT, data: { from: report.status, to: "canceled", reason: params.override.reason } });
		}
		if (params.reportIds.length) tx.delete(jobs).where(and(inArray(jobs.reportId, [...params.reportIds]), eq(jobs.status, "queued"), notInArray(jobs.jobType, [...params.keepJobTypes]))).run();
		const canceled: bigint[] = [];
		const inFlight: bigint[] = [];
		const leaseAt = now();
		for (const planned of params.routes) {
			const held = tx.select({ id: jobs.id }).from(jobs)
				.where(and(eq(jobs.routeId, planned.id), eq(jobs.status, "running"), gt(jobs.leaseExpiresAt, leaseAt)))
				.get();
			const route = held ? undefined : tx.update(abuseProviderRoutes)
				.set({ status: "canceled", updatedAt: params.at })
				.where(and(eq(abuseProviderRoutes.id, planned.id), eq(abuseProviderRoutes.status, planned.from)))
				.returning({ reportId: abuseProviderRoutes.reportId })
				.get();
			if (!route) {
				inFlight.push(planned.id);
				continue;
			}
			tx.delete(jobs).where(and(eq(jobs.routeId, planned.id), eq(jobs.status, "queued"), notInArray(jobs.jobType, [...params.keepJobTypes]))).run();
			recordEvent(tx, { reportId: route.reportId, routeId: planned.id, eventType: "route.status_changed", data: { from: planned.from, to: "canceled", reason: "case_retracted" } });
			canceled.push(planned.id);
		}
		return { canceled, inFlight };
	}, { behavior: "immediate" });
}
