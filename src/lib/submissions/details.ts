import { CampaignRepository } from "@/lib/campaign/repository";
import { AnalysisRunsEntity } from "@/lib/db/entities/analysis_runs";
import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { SubmissionRetriesEntity } from "@/lib/db/entities/submission_retries";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import type { AnalysisRun, Artifact, Submission } from "@/lib/db/schema";
import { withoutBackendSecrets } from "@/lib/exfiltration/secrets";
import { publicReporterHeaders } from "@/lib/http/reporter_headers";
import { chainDestination } from "@/lib/abuse/origin/redirector_watch";
import { TAKEN_DOWN_STATES } from "@/lib/liveness/schema";
import { websiteSite } from "@/lib/website/info/site";
import { getReportsForSubmission, type SubmissionReport } from "./abuse_details";
import { websiteVisitQueueState, type VisitQueueState } from "@/lib/website/visit_queue/position";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { presentedCase } from "./retraction";

export type { SubmissionReport, SubmissionReportArtifact, SubmissionReportMessage, SubmissionReportRoute } from "./abuse_details";

type SubmissionArtifact = Omit<Artifact, "blob" | "submissionId">;

/** A follow-up case opened when a watched redirector or doorway rotated to a new destination. */
export type WatchFollowUp = {
	id: string;
	createdAt: Date;
	status: string;
	feederHost?: string;
	destinationHost?: string;
	takenDown?: boolean;
};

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
	/** Follow-up cases opened by redirector/doorway watches when the campaign rotated to a new host. */
	watchFollowUps: WatchFollowUp[];
	/** How often the case was analyzed again, by anyone or automatically, and when last. */
	retries: { count: number; lastAt: Date | null };
	/** Where a queued case's visit stands in the visit queue. */
	visitQueue?: VisitQueueState;
};

async function watchFollowUpsOf(reports: readonly SubmissionReport[]): Promise<WatchFollowUp[]> {
	const sources = reports.map((report) => `redirector-watch:${report.id.toString()}`);
	if (!sources.length) return [];
	const primarySites = new Set(
		reports
			.filter((report) => report.primary && report.target)
			.map((report) => {
				try {
					return websiteSite(`https://${report.target}`);
				} catch {
					return report.target!.toLowerCase();
				}
			}),
	);
	const children = await SubmissionsEntity.listBySources(sources);
	const followUps: WatchFollowUp[] = [];
	const seenDestinations = new Set<string>();
	for (const child of children) {
		if (child.data.kind !== "website") continue;
		const feederUrl = child.data.website.url;
		const destUrl = chainDestination(child.data.website, feederUrl);
		const destSite = destUrl ? websiteSite(destUrl) : undefined;
		// Only surface follow-ups that rotated to a destination other than this case's own primary site(s).
		if (!destSite || primarySites.has(destSite) || seenDestinations.has(destSite)) continue;
		seenDestinations.add(destSite);
		const childReports = await getReportsForSubmission(child.id);
		const childPrimary = childReports.filter((report) => report.primary);
		const childChecked = childPrimary.length ? childPrimary : childReports;
		const takenDown = childChecked.length > 0 && childChecked.every((report) => report.latestCheck !== null && TAKEN_DOWN_STATES.includes(report.latestCheck.state));
		let feederHost: string | undefined;
		let destinationHost: string | undefined;
		try {
			feederHost = new URL(feederUrl).hostname;
		} catch {
			feederHost = undefined;
		}
		try {
			destinationHost = destUrl ? new URL(destUrl).hostname : undefined;
		} catch {
			destinationHost = destSite;
		}
		followUps.push({
			id: child.id.toString(),
			createdAt: child.createdAt,
			status: child.status,
			...(feederHost ? { feederHost } : {}),
			...(destinationHost ? { destinationHost } : {}),
			...(takenDown ? { takenDown: true } : {}),
		});
		if (followUps.length >= 10) break;
	}
	return followUps;
}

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
	const watchFollowUps = await watchFollowUpsOf(reports);
	return withoutBackendSecrets({
		...submission,
		reporterHeaders: publicReporterHeaders(submission.reporterHeaders),
		analysisRuns,
		reports,
		artifacts,
		campaigns,
		watchFollowUps,
		retries,
		...(visitQueue ? { visitQueue } : {}),
	});
}
