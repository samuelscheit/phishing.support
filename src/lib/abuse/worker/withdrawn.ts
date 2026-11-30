import { SubmissionsEntity } from "../../db/entities/submissions";
import { AbuseRepository } from "../repository";
import type { Job } from "../schema";
import { JOB_POLICY } from "./jobs";

const idOf = (value: unknown): bigint | undefined => (typeof value === "string" && /^\d{1,20}$/.test(value) ? BigInt(value) : undefined);

/**
 * Why a job must not run: it acts for a report that was canceled (dismissed
 * while held, or withdrawn with its case) or for a case an operator
 * retracted as a false positive. Undefined when it runs. A job names its
 * report directly, through its route or its target (`payload.targetId`), and
 * its case through its report or `payload.submissionId`. Passive jobs
 * (`JobPolicy.passive`) always run.
 */
export async function withdrawnJobReason(job: Pick<Job, "jobType" | "reportId" | "routeId" | "payload">): Promise<"report_canceled" | "case_retracted" | undefined> {
	if (JOB_POLICY[job.jobType].passive) return undefined;
	const reportIds = new Set<bigint>();
	if (job.reportId !== null) reportIds.add(job.reportId);
	if (job.routeId !== null) {
		const route = await AbuseRepository.getRoute(job.routeId);
		if (route) reportIds.add(route.reportId);
	}
	const targetId = idOf(job.payload?.targetId);
	if (targetId !== undefined) {
		const target = await AbuseRepository.getTarget(targetId);
		if (target) reportIds.add(target.reportId);
	}
	const submissionIds = new Set<bigint>();
	const named = idOf(job.payload?.submissionId);
	if (named !== undefined) submissionIds.add(named);
	for (const reportId of reportIds) {
		const report = await AbuseRepository.getReport(reportId);
		if (report?.status === "canceled") return "report_canceled";
		if (report?.submissionId) submissionIds.add(report.submissionId);
	}
	for (const submissionId of submissionIds) {
		if ((await SubmissionsEntity.get(submissionId))?.status === "retracted") return "case_retracted";
	}
	return undefined;
}
