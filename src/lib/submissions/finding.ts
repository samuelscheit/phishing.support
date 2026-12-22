import type { SubmissionData, SubmissionKind, SubmissionStatus } from "@/lib/db/schema";
import type { WebsiteSiteFinding } from "@/lib/website/types";

/**
 * The finding a case stands at: a website's verdict on the site of its
 * headline page (the analyzed page of its analyzed route). An email keeps no
 * finding of its own, its status says it all, and a website that showed no
 * page has none either.
 */
export function caseFinding(data: SubmissionData): WebsiteSiteFinding | undefined {
	if (data.kind !== "website") return undefined;
	const route = data.website.routes?.[data.website.analyzedRoute ?? 0];
	if (route?.analyzedHopIndex === undefined) return undefined;
	return route.siteAssessments?.find((assessment) => assessment.hopIndex === route.analyzedHopIndex)?.finding;
}

/**
 * What a reported case was reported for, by its findings across every route:
 * its confirmed sites (phishing, malware or both), else the deceptive funnel a
 * route is. An email is reported as phishing only when its status is `reported`
 * (never while `running`, `failed`, `invalid`, or `collected` as a takedown request).
 */
export type ReportedAs = "phishing" | "malware" | "phishing_and_malware" | "deceptive_funnel" | "impersonation";

/**
 * What a case was reported for, from what it found; undefined when it found
 * none of it (a case reported before its verdicts were kept) or when an email
 * case is not in `reported` status.
 */
export function reportedAsOf(
	kind: SubmissionKind,
	found: { phishing: boolean; malware: boolean; deceptiveFunnel: boolean; licenseImpersonation?: boolean },
	status?: SubmissionStatus,
): ReportedAs | undefined {
	if (kind === "email") return status === undefined || status === "reported" ? "phishing" : undefined;
	if (found.phishing && found.malware) return "phishing_and_malware";
	if (found.phishing) return "phishing";
	if (found.malware) return "malware";
	if (found.licenseImpersonation) return "impersonation";
	return found.deceptiveFunnel ? "deceptive_funnel" : undefined;
}

/** `reportedAsOf` read from the case data and (when known) its submission status. */
export function caseReportedAs(data: SubmissionData, status?: SubmissionStatus): ReportedAs | undefined {
	const routes = data.kind === "website" ? data.website.routes ?? [] : [];
	const findings = new Set(routes.flatMap((route) => (route.siteAssessments ?? []).map((assessment) => assessment.finding)));
	return reportedAsOf(data.kind, {
		phishing: findings.has("phishing"),
		malware: findings.has("malware"),
		deceptiveFunnel: routes.some((route) => route.funnel?.verdict.finding === "deceptive_funnel"),
		licenseImpersonation: routes.some((route) => route.licenseVerification?.impersonationConfirmed === true),
	}, status);
}
