import type { CampaignOverview } from "@/lib/referral/overview";
import type { FilingSummary } from "@/lib/referral/filing";

/** One filing choice across the inbox and the email referral card. */
export function filingAction(summary: Pick<FilingSummary, "ambiguous" | "pending" | "draft" | "hasComplaint" | "newSites">): {
	label: string; action?: "complaint" | "supplement";
} {
	if (summary.ambiguous) return { label: "Review prior filings" };
	if (summary.draft) return { label: "Draft awaiting approval" };
	if (summary.pending) return { label: "Filing pending" };
	if (!summary.newSites) return { label: "All sites reported" };
	if (!summary.hasComplaint) return { label: "Draft complaint", action: "complaint" };
	return { label: `Draft supplement (${summary.newSites} new)`, action: "supplement" };
}

export function authorityFilingAction(authority: CampaignOverview["authorities"][number]) {
	return filingAction({
		ambiguous: authority.filingNeedsReview, pending: authority.filingPending, draft: authority.hasDraftAwaitingApproval,
		hasComplaint: authority.hasComplaint, newSites: authority.unreportedSiteCount,
	});
}
