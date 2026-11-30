import { CampaignRepository } from "@/lib/campaign/repository";
import { AnalysisRunsEntity } from "@/lib/db/entities/analysis_runs";
import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { SubmissionRetriesEntity } from "@/lib/db/entities/submission_retries";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import type { AnalysisRun, Artifact, Submission } from "@/lib/db/schema";
import { withoutBackendSecrets } from "@/lib/exfiltration/secrets";
import { publicReporterHeaders } from "@/lib/http/reporter_headers";
import { getReportsForSubmission, type SubmissionReport } from "./abuse_details";
import { websiteVisitQueueState, type VisitQueueState } from "@/lib/website/visit_queue/position";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { presentedCase } from "./retraction";

export type { SubmissionReport, SubmissionReportArtifact, SubmissionReportMessage, SubmissionReportRoute } from "./abuse_details";

type SubmissionArtifact = Omit<Artifact, "blob" | "submissionId">;

/** The visitor's IP is never public; their headers are cut to the device ones. */
export type SubmissionDetail = Omit<Submission, "reporterIp"> & {
	analysisRuns: AnalysisRun[];
	/** Primary and discovered-backend reports, each with provider routes and replies. */
	reports: SubmissionReport[];
	artifacts: SubmissionArtifact[];
	/**
	 * The campaigns the case's confirmed sites belong to, once each, with the
	 * host of the case's first site in it: each public page tells a visitor
	 * what to do and lists the group's other sites.
	 */
	campaigns: Array<{ id: string; siteCount: number; host: string }>;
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
 * (`presentedCase`). The stored case keeps them all.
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
	const { reporterIp: _reporterIp, ...submission } = presentedCase(stored, (at) => formatUtcDateTime(at) ?? at);

	const [analysisRuns, reports, artifacts, campaigns, retries, visitQueue] = await Promise.all([
		AnalysisRunsEntity.listForSubmission(submissionId),
		getReportsForSubmission(submissionId),
		ArtifactsEntity.listForSubmission(submissionId),
		campaignsOf(submissionId),
		SubmissionRetriesEntity.summaryForSubmission(submissionId),
		submission.status === "queued" ? websiteVisitQueueState(submissionId) : undefined,
	]);
	return withoutBackendSecrets({
		...submission,
		reporterHeaders: publicReporterHeaders(submission.reporterHeaders),
		analysisRuns,
		reports,
		artifacts,
		campaigns,
		retries,
		...(visitQueue ? { visitQueue } : {}),
	});
}
