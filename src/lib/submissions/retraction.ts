import type { Submission, SubmissionVerdictOverride } from "@/lib/db/schema";

/**
 * The operator's verdict that replaces a case's own: set when the case was
 * retracted as a false positive. Everything that shows a case's verdict (its
 * page, share card, metadata, list badge, campaign pages) reads it through
 * this, or through the case's `retracted` status, never from the findings.
 */
export function caseRetraction(submission: Pick<Submission, "status" | "verdictOverride">): SubmissionVerdictOverride | undefined {
	return submission.status === "retracted" ? submission.verdictOverride ?? undefined : undefined;
}
