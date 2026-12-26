import type { Submission, SubmissionData, SubmissionVerdictOverride } from "@/lib/db/schema";
import type { WebsiteRoute, WebsiteSiteAssessment } from "@/lib/website/types";

/** Longest reason an operator gives for a retraction: it is quoted in every retraction message and on the case page. */
export const MAX_RETRACTION_REASON = 2_000;

/**
 * The operator's verdict that replaces a case's own: set when the case was
 * retracted as a false positive. Everything that shows a case's verdict (its
 * page, API, share card, metadata, list badge, campaign pages) reads it
 * through this, or through the case's `retracted` status, never from the
 * findings.
 */
export function caseRetraction(submission: Pick<Submission, "status" | "verdictOverride">): SubmissionVerdictOverride | undefined {
	return submission.status === "retracted" ? submission.verdictOverride ?? undefined : undefined;
}

/** What a retracted case says in place of its analysis' outcome. */
function retractionInfo(retraction: SubmissionVerdictOverride, at: string): string {
	return `On ${at} we found that this case was reported in error. ${retraction.reason}`;
}

/** Preserve the original finding as history while replacing its public verdict. */
export function withdrawnAssessment(assessment: WebsiteSiteAssessment, verdict: SubmissionVerdictOverride["verdict"]): WebsiteSiteAssessment {
	return assessment.finding === "phishing" || assessment.finding === "malware"
		? { ...assessment, finding: verdict, retractedFinding: assessment.finding }
		: assessment;
}

/** A route as a retracted case shows it: each phishing or malware site and a deceptive funnel carry the operator's verdict, the analysis' kept beside it. */
function retractedRoute(route: WebsiteRoute, retraction: SubmissionVerdictOverride): WebsiteRoute {
	return {
		...route,
		...(route.siteAssessments ? {
			siteAssessments: route.siteAssessments.map((assessment) => withdrawnAssessment(assessment, retraction.verdict)),
		} : {}),
		...(route.funnel?.verdict.finding === "deceptive_funnel" ? { funnel: { ...route.funnel, verdict: { finding: "not_deceptive" } } } : {}),
		...(route.licenseVerification?.impersonationConfirmed ? { licenseVerification: undefined } : {}),
	};
}

/**
 * A case as everyone is shown it: a retracted case's info is the
 * retraction, and its findings are the operator's (`retractedRoute`), so no
 * page, badge or API reader takes the analysis' verdict for its own. Any
 * other case is shown as it is.
 */
export function presentedCase<T extends Pick<Submission, "status" | "verdictOverride" | "info"> & { data: SubmissionData }>(submission: T, formatAt: (at: string) => string = (at) => at): T {
	const retraction = caseRetraction(submission);
	if (!retraction) return submission;
	const data: SubmissionData = submission.data.kind === "website" && submission.data.website.routes
		? { kind: "website", website: { ...submission.data.website, routes: submission.data.website.routes.map((route) => retractedRoute(route, retraction)) } }
		: submission.data;
	return { ...submission, info: retractionInfo(retraction, formatAt(retraction.at)), data };
}
