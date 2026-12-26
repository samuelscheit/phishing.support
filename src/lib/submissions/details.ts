import { CampaignRepository } from "@/lib/campaign/repository";
import { correctionProgress, type CorrectionProgress } from "@/lib/abuse/retraction/progress";
import { AnalysisRunsEntity } from "@/lib/db/entities/analysis_runs";
import { getDb } from "@/lib/db";
import { emailSourceRef } from "@/lib/mail/input";
import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { SubmissionRetriesEntity } from "@/lib/db/entities/submission_retries";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import type { AnalysisRun, Artifact, Submission } from "@/lib/db/schema";
import { withoutBackendSecrets } from "@/lib/exfiltration/secrets";
import { publicReporterHeaders } from "@/lib/http/reporter_headers";
import { withRotations, type WatchFollowUp } from "./rotations";
import { getReportsForSubmission, type SubmissionReport } from "./abuse_details";
import { websiteVisitQueueState, type VisitQueueState } from "@/lib/website/visit_queue/position";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { publicCase } from "./site_corrections";
import { caseProtection, takedownSummary, type CaseProtection } from "./report_view";
import { linkedProtection } from "./linked_protection";

export type { SubmissionReport, SubmissionReportArtifact, SubmissionReportMessage, SubmissionReportRoute } from "./abuse_details";

type SubmissionArtifact = Omit<Artifact, "blob" | "submissionId">;

export type { CaseProtection, WatchFollowUp };

/** The same observations as the public case, with no correspondence or evidence in the result. */
export async function getCaseProtection(submissionId: bigint): Promise<CaseProtection | undefined> {
	const submission = await SubmissionsEntity.get(submissionId);
	if (!submission) return undefined;
	if (submission.status === "retracted") return { protection: "none" };
	if (submission.data.kind === "email") return linkedProtection(submission.data.email?.linkedWebsites ?? []);
	const { reports, watchFollowUps } = await withRotations(await getReportsForSubmission(submissionId));
	const summary = takedownSummary(reports, String(submissionId), {
		submittedHost: submission.data.website.url,
		watchFollowUps,
	});
	return caseProtection(summary);
}

/** The visitor's IP is never public; their headers are cut to the device ones. */
export type SubmissionDetail = Omit<Submission, "reporterIp"> & {
	analysisRuns: AnalysisRun[];
	/** Primary and discovered-backend reports, each with provider routes and replies. */
	reports: SubmissionReport[];
	artifacts: SubmissionArtifact[];
	/** Early failures can be retried from private input even before the public MIME copy exists. */
	hasEmailSource?: boolean;
	/** Aggregate outcome of all links handed off by this email. */
	linkedProtection?: CaseProtection;
	/**
	 * The campaigns the case's confirmed sites belong to, once each, with the
	 * host of the case's first site in it: each public page tells a visitor
	 * what to do and lists the group's other sites.
	 */
	campaigns: Array<{ id: string; siteCount: number; host: string }>;
	/** Follow-up cases opened by redirector/doorway watches when the campaign rotated to a new host. */
	watchFollowUps: WatchFollowUp[];
	/** How far each notice of a whole or site-specific correction got. */
	corrections?: CorrectionProgress[];
	/** How often the case was analyzed again, by anyone or automatically, and when last. */
	retries: { count: number; lastAt: Date | null };
	/** Where a queued case's visit stands in the visit queue. */
	visitQueue?: VisitQueueState;
};

async function campaignsOf(submissionId: bigint): Promise<SubmissionDetail["campaigns"]> {
	const campaigns = new Map<bigint, { id: string; siteCount: number; host: string }>();
	for (const { campaignId, ...member } of await CampaignRepository.listCaseMemberships(submissionId)) {
		if (campaigns.has(campaignId)) continue;
		const site = await CampaignRepository.siteOf(member);
		if (site === undefined) continue;
		campaigns.set(campaignId, { id: campaignId.toString(), siteCount: await CampaignRepository.memberCount(campaignId), host: site.split("/")[0]! });
	}
	return [...campaigns.values()];
}

/**
 * A case as its public page and API show it: data-drop credentials redacted,
 * the reporter's IP dropped and their headers cut to the device ones, and a
 * retracted case with the operator's verdict in place of its analysis'
 * (`publicCase`). The stored case keeps them all.
 */
export async function getSubmissionDetails(id: string): Promise<SubmissionDetail | undefined> {
	let submissionId: bigint;
	try {
		submissionId = BigInt(id);
	} catch {
		return undefined;
	}

	const stored = await SubmissionsEntity.get(submissionId);
	if (!stored) return undefined;
	const { reporterIp: _reporterIp, ...submission } = await publicCase(stored, (at) => formatUtcDateTime(at) ?? at);

	const links = submission.status !== "retracted" && submission.data.kind === "email" ? submission.data.email?.linkedWebsites : undefined;
	const [analysisRuns, { reports, watchFollowUps }, artifacts, campaigns, retries, visitQueue, linked] = await Promise.all([
		AnalysisRunsEntity.listForSubmission(submissionId),
		getReportsForSubmission(submissionId).then(withRotations),
		ArtifactsEntity.listForSubmission(submissionId),
		campaignsOf(submissionId),
		SubmissionRetriesEntity.summaryForSubmission(submissionId),
		submission.kind === "website" && submission.status === "queued" ? websiteVisitQueueState(submissionId) : undefined,
		links?.length ? linkedProtection(links) : undefined,
	]);
	const corrections = submission.status === "retracted" || reports.some((report) => report.status === "canceled")
		? await correctionProgress(submissionId) : [];
	return withoutBackendSecrets({
		...submission,
		reporterHeaders: publicReporterHeaders(submission.reporterHeaders),
		analysisRuns,
		reports,
		artifacts,
		...(submission.kind === "email" && (submission.status === "failed" || submission.status === "invalid")
			? { hasEmailSource: !!emailSourceRef(await getDb(), submissionId) } : {}),
		campaigns,
		watchFollowUps,
		...(linked ? { linkedProtection: linked } : {}),
		...(corrections.length ? { corrections } : {}),
		retries,
		...(visitQueue ? { visitQueue } : {}),
	});
}
