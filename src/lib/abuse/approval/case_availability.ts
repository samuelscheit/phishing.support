import { SubmissionsEntity } from "../../db/entities/submissions";
import { listSiteChecksForTargets } from "../../liveness/repository";
import { TAKEN_DOWN_STATES, type SiteCheckState } from "../../liveness/schema";
import type { AbuseReport } from "../schema";

/**
 * Liveness states that mean the reported site is no longer available (taken
 * down by a provider, `TAKEN_DOWN_STATES`, or removed from its server). Escalation
 * complaints and pending malware-proof holds should be dequeued rather than
 * sent once the underlying case is gone.
 */
const UNAVAILABLE_SITE_STATES: ReadonlySet<SiteCheckState> = new Set([...TAKEN_DOWN_STATES, "removed"]);

export type CaseAvailabilityReason = "report_canceled" | "submission_missing" | "site_unavailable";

export async function checkCaseAvailability(
	report: Pick<AbuseReport, "status" | "submissionId">,
	options: { targetId?: bigint | null; requireSiteAvailable?: boolean } = {},
): Promise<{ available: true } | { available: false; reason: CaseAvailabilityReason }> {
	if (report.status === "canceled") return { available: false, reason: "report_canceled" };
	if (report.submissionId !== null) {
		const submission = await SubmissionsEntity.get(report.submissionId);
		if (!submission || submission.status === "invalid" || submission.status === "failed" || submission.status === "retracted") {
			return { available: false, reason: "submission_missing" };
		}
	}
	if (options.requireSiteAvailable && options.targetId !== undefined && options.targetId !== null) {
		const latestCheck = (await listSiteChecksForTargets([options.targetId])).at(-1);
		if (latestCheck && UNAVAILABLE_SITE_STATES.has(latestCheck.state)) {
			return { available: false, reason: "site_unavailable" };
		}
	}
	return { available: true };
}
