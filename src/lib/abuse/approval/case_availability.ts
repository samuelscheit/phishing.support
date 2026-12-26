import { sql, type SQLWrapper } from "drizzle-orm";
import type { SubmissionStatus } from "../../db/schema";
import { siteChecks, TAKEN_DOWN_STATES, type SiteCheckState } from "../../liveness/schema";
import type { AbuseReport } from "../schema";

/**
 * Liveness states that mean the reported site is no longer available (taken
 * down by a provider, `TAKEN_DOWN_STATES`, or removed from its server). Escalation
 * complaints and pending malware-proof holds should be dequeued rather than
 * sent once the underlying case is gone.
 */
const UNAVAILABLE_SITE_STATES: ReadonlySet<SiteCheckState> = new Set([...TAKEN_DOWN_STATES, "removed"]);

export type CaseAvailabilityReason = "report_canceled" | "submission_missing" | "site_unavailable";

type CaseRef = Pick<AbuseReport, "status" | "submissionId">;
type Availability = { available: true } | { available: false; reason: CaseAvailabilityReason };

/** Read the latest check only, with the same tie-breaker in lists and at commit. */
export function latestSiteState(target: SQLWrapper) {
	return sql<SiteCheckState | null>`(select ${siteChecks.state} from ${siteChecks} where ${siteChecks.targetId} = ${target}
		order by ${siteChecks.checkedAt} desc, ${siteChecks.id} desc limit 1)`;
}

export function caseAvailability(report: CaseRef, submissionStatus: SubmissionStatus | null | undefined, state?: SiteCheckState | null): Availability {
	if (report.status === "canceled") return { available: false, reason: "report_canceled" };
	if (report.submissionId !== null && (!submissionStatus || ["invalid", "failed", "retracted"].includes(submissionStatus))) {
		return { available: false, reason: "submission_missing" };
	}
	if (state && UNAVAILABLE_SITE_STATES.has(state)) return { available: false, reason: "site_unavailable" };
	return { available: true };
}
