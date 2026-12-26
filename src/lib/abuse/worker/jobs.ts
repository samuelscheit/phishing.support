import { SubmissionsEntity } from "../../db/entities/submissions";
import { dispatchProviderAnswer } from "../approval/answer";
import { checkBrandOwnership } from "../approval/ownership";
import { AbuseRepository } from "../repository";
import type { resolveAbuseTarget } from "../resolver";
import type { Job, JobType, AbuseReport } from "../schema";
import { executeProviderSubmission, getProviderSubmissionProvider } from "../providers";
import type { JobClaimFilter } from "../persistence/jobs";
import { readSendEmailPayload, sendEmail } from "./email";
import { pollProviderCorrespondence } from "./correspondence";
import { findProviderReceipt } from "./receipt";
import { reportOriginHostJob } from "../origin/report";
import { discoverOriginHostJob } from "../origin/discovery";
import { analyzeKitSibling } from "../origin/kit_job";
import { watchRedirector } from "../origin/redirector_watch";
import { classifyReply, monitorProviderReply } from "./mail";
import { runGenericProviderPortal } from "./portal";
import { resolveReport } from "./resolution";
import { idFrom, parseJobBigInt, type WorkerServices } from "./shared";
import { boundedErrorText } from "../../util/error_text";
import { readInvestigationJobPayload } from "../../investigation/payload";
import { runJoinedCaseInvestigation, runReportInvestigation } from "../../investigation/run";
import { setInvestigationStatus } from "../../investigation/status";
import { followUpProviderDecision, readDecisionFollowUpPayload } from "../followup/decision";
import { describeCampaignIfChanged } from "../../campaign/link";
import { runBrandDiscoveryJob, runBrandReportsJob } from "../../brand_report/job";
import { searchCampaignKits } from "../../campaign/kit_search";
import { runXAdsCaseLookupJob, runXAdsSweepJob } from "../../x_ads/sweep";
import { linkSiteToCampaign } from "../../campaign/sweep";
import { shareCampaignAutomatically } from "../../sharing/certbund";
import { checkSoonAfter, runLivenessCheck } from "../../liveness/schedule";
import { reportHostMove } from "../host_move/report";
import { runEscalation } from "../escalation/run";
import { runWebsiteVisit } from "../../website/visit_queue/run";
import { runEmailJob } from "../../mail/run";
import type { MailAnalysisDependencies } from "../../mail/ai";
import { probeCollectedHost } from "../../website/visit_queue/collect";
import { checkMalwareProof } from "../approval/malware_proof";

/**
 * Jobs are claimed by lane, so one kind of slow work never starves another:
 *
 * - `control`: resolution and inbound correspondence keep capacity even when
 *   a provider browser or API call stalls. Read-only provider API calls sit
 *   here too, apart from browser and SMTP work.
 * - `external`: active initial reporting (pre-report investigations, outbound
 *   emails, provider API/portal submissions, host moves). Route verification
 *   and browser portals can take minutes, so they stay off `control` without
 *   being starved by longer background work.
 * - `followup`: post-report follow-ups, escalations, redirector watches, and
 *   campaign-level reporting (`follow_up_provider_decision` can run up to an
 *   hour and `escalate_target` up to 30 minutes). Keeping them in their own
 *   slot stops slow follow-ups and escalation backlogs from stalling newly
 *   confirmed sites in `external`.
 * - `sweep`: origin-host TLS sweeps run slice after slice for hours; one
 *   dedicated slot keeps them from occupying provider capacity and keeps the
 *   scan rate of the egress address bounded to one sweep at a time.
 * - `link`: linking a site into its campaign takes seconds; a slot of its own
 *   joins a site just reported at once instead of behind hours of discovery.
 * - `discovery`: searching a campaign's kit and the full browser analysis of
 *   each site it turns up, minutes each; a search queues up to a hundred.
 * - `liveness`: site checks run on their schedule after each report, hundreds
 *   a day, each on time instead of behind provider and browser work.
 * - `mail`: intake analyses and link handoffs, independent of outbound delivery.
 * - `visit`: every website analysis, `WEBSITE_VISIT_CONCURRENCY` at once,
 *   shared fairly between reporters (`laneFilter`). A visit that finds no
 *   browser pauses the whole lane (`OutageBackoff`); no other lane waits.
 */
export const JOB_LANES = ["control", "external", "followup", "sweep", "link", "discovery", "liveness", "visit", "mail"] as const;
export type JobLane = (typeof JOB_LANES)[number];

export type JobPolicy = {
	readonly lane: JobLane;
	/** Its failure never turns a submitted report into a reporting failure: the job just fails. */
	readonly supplementary: boolean;
	/** The deadline is at least this long, whatever the lane's. */
	readonly minTimeoutMs?: number;
	/**
	 * It only reads and records what providers say, or tends a campaign as a
	 * whole: it still runs for a canceled report or a retracted case, so a
	 * provider's answer to a retraction is kept. Every other job of such a
	 * report or case is dropped when claimed (`withdrawnJobReason`).
	 */
	readonly passive?: boolean;
};

const MINUTE = 60_000;

export const JOB_POLICY: Readonly<Record<JobType, JobPolicy>> = {
	analyze_email: { lane: "mail", supplementary: true },
	retry_email_links: { lane: "mail", supplementary: true },
	check_brand_ownership: { lane: "control", supplementary: true },
	resolve_report: { lane: "control", supplementary: false },
	monitor_provider_reply: { lane: "control", supplementary: false, passive: true },
	// Classifying an inbound reply happens after delivery; retry exhaustion (e.g.
	// sustained LLM 429s) fails only the classifier job and never flips a
	// delivered route/report into immutable `failed`.
	classify_provider_reply: { lane: "control", supplementary: true, passive: true },
	poll_provider_correspondence: { lane: "control", supplementary: false, passive: true },
	find_provider_receipt: { lane: "control", supplementary: false, passive: true },
	send_email: { lane: "external", supplementary: false },
	run_portal: { lane: "external", supplementary: false },
	submit_provider: { lane: "external", supplementary: false },
	// An investigation's work: payload downloads with their awaited public analyses, data-drop lookups, and the linked reports.
	// Evidence gathering must never keep a confirmed site from being reported.
	investigate_report: { lane: "external", supplementary: true, minTimeoutMs: 15 * MINUTE },
	// The redirector and data drops of a case whose site joined another case's report.
	investigate_joined_case: { lane: "external", supplementary: true },
	answer_provider_question: { lane: "followup", supplementary: true },
	// The agent may recheck and walk the site several times; one walk alone may take 20 minutes.
	follow_up_provider_decision: { lane: "followup", supplementary: false, minTimeoutMs: 60 * MINUTE },
	watch_redirector: { lane: "followup", supplementary: true },
	// Resolves the new host's contact and mails or files with providers.
	report_host_move: { lane: "external", supplementary: true },
	// Verifies the site (up to a browser capture and a classification), then mails providers or drafts mails.
	escalate_target: { lane: "followup", supplementary: true, minTimeoutMs: 30 * MINUTE },
	// Writes a campaign's public title and summary with the model.
	describe_campaign: { lane: "followup", supplementary: true, passive: true },
	// Builds a campaign's dossier and queues its brand mails; the mails themselves go out as send_email jobs.
	send_brand_reports: { lane: "followup", supplementary: true, passive: true },
	// A model with web search and a few fetches of the brand's own pages.
	discover_brand_channel: { lane: "discovery", supplementary: true, passive: true },
	report_origin_host: { lane: "sweep", supplementary: true },
	// Passive DNS (spaced to VirusTotal's 4 a minute), DNS, and a few requests to each candidate address.
	discover_origin_host: { lane: "sweep", supplementary: true, minTimeoutMs: 30 * MINUTE },
	link_campaign: { lane: "link", supplementary: true },
	// Reads the campaign's dossier and drafts a mail for approval; nothing leaves the machine.
	share_campaign: { lane: "link", supplementary: true },
	search_campaign_kits: { lane: "discovery", supplementary: true },
	analyze_kit_sibling: { lane: "discovery", supplementary: true },
	// One site check: DNS, RDAP, and a visit of up to nine requests of 15 seconds each.
	check_site_liveness: { lane: "liveness", supplementary: true },
	// A whole website analysis: walks, cloaking routes, rotation sampling and the models. Its own budgets end it well before.
	visit_website: { lane: "visit", supplementary: true, minTimeoutMs: 3 * 60 * MINUTE },
	// Two plain fetches at most, like a site check.
	probe_collected_host: { lane: "liveness", supplementary: true },
	// Read-only scanner hash/analysis polls for held download-based malware reports.
	check_malware_proof: { lane: "control", supplementary: true },
	// A browser on X's Ads Repository and a few dozen of its pages; the leads go to the visit queue.
	sweep_x_ads_repository: { lane: "sweep", supplementary: true, passive: true },
	// On-demand targeted X Ads Repository lookup for a single confirmed case with twclid/x-pixel and no xPosts.
	lookup_x_ads_for_case: { lane: "sweep", supplementary: true, passive: true },
};

/**
 * The claim filter of a lane: exactly the job types the policy puts in it.
 * Intake lanes are shared between reporters: one never holds more than
 * all slots but one, so another reporter's visit always finds a slot free.
 */
export function laneFilter(lane: JobLane, slots = 1): JobClaimFilter {
	const jobTypes = (Object.keys(JOB_POLICY) as JobType[]).filter((type) => JOB_POLICY[type].lane === lane);
	return lane === "visit" || lane === "mail" ? { jobTypes, fairShare: { perKeyLimit: Math.max(1, slots - 1) } } : { jobTypes };
}

/** Jobs that may cross an external provider side-effect boundary. */
export const isExternalJob = (job: Job): boolean => JOB_POLICY[job.jobType].lane === "external" || JOB_POLICY[job.jobType].lane === "followup";

/** Jobs that only read what providers say (`JobPolicy.passive`): they keep running for a canceled report. */
export const PASSIVE_JOB_TYPES = (Object.keys(JOB_POLICY) as JobType[]).filter((type) => JOB_POLICY[type].passive);

export type LaneTimeouts = { control: number; external: number; sweep: number; liveness: number };

/** The execution deadline of a job: its lane's, but never below its own minimum. */
export function jobTimeoutMs(jobType: JobType, lanes: LaneTimeouts): number {
	const { lane, minTimeoutMs = 0 } = JOB_POLICY[jobType];
	const laneTimeout = lane === "control" ? lanes.control : lane === "sweep" ? lanes.sweep : lane === "liveness" ? lanes.liveness : lanes.external;
	return Math.max(laneTimeout, minTimeoutMs);
}

type JobContext = {
	mail?: MailAnalysisDependencies;
	signal?: AbortSignal;
	services: WorkerServices;
	resolveTarget: typeof resolveAbuseTarget;
	investigateReport: typeof runReportInvestigation;
	investigateJoinedCase: typeof runJoinedCaseInvestigation;
};

/** The reporter metadata a report was accepted with, for the reports its investigation makes. */
function reporterOf(report: AbuseReport) {
	return {
		reporterIp: report.requesterIp ?? undefined,
		reporterCountry: report.requesterCountry ?? undefined,
		reporterHeaders: report.requesterHeaders ?? undefined,
	};
}

type JobHandler = (job: Job, context: JobContext) => Promise<unknown>;

async function runInvestigationJob(job: Job, { signal, investigateReport }: JobContext): Promise<void> {
	const reportId = idFrom(job.reportId, "reportId");
	const report = await AbuseRepository.getReport(reportId);
	if (!report?.submissionId) return;
	const payload = readInvestigationJobPayload(job.payload);
	try {
		await investigateReport({ reportId, payload, reporter: reporterOf(report), ...(signal ? { signal } : {}) });
	} catch (error) {
		// The worker decides finality: a retryable failure is queued again, and a
		// terminal one releases the report on its single terminal path.
		await setInvestigationStatus(report.submissionId, { status: "queued", lastError: boundedErrorText(error), updatedAt: new Date().toISOString() });
		throw error;
	}
}

/** A joining case's own evidence, reported against the report it joined; a failed attempt is retried. */
async function runJoinedCaseJob(job: Job, { signal, investigateJoinedCase }: JobContext): Promise<void> {
	const reportId = idFrom(job.reportId, "reportId");
	const report = await AbuseRepository.getReport(reportId);
	if (!report) return;
	const payload = readInvestigationJobPayload(job.payload);
	if (!await SubmissionsEntity.get(BigInt(payload.submissionId))) return;
	try {
		await investigateJoinedCase({ reportId, payload, reporter: reporterOf(report), ...(signal ? { signal } : {}) });
	} catch (error) {
		await setInvestigationStatus(BigInt(payload.submissionId), { status: "queued", lastError: boundedErrorText(error), updatedAt: new Date().toISOString() });
		throw error;
	}
	// A fresh capture just confirmed the reported site is still live: bring forward liveness/host-move verification.
	const now = new Date();
	for (const target of await AbuseRepository.listTargets(reportId)) {
		await checkSoonAfter(target.id, now, { delayMs: 0, now });
	}
}

async function runPortal(job: Job, { services }: JobContext): Promise<void> {
	const routeId = idFrom(job.routeId, "routeId");
	const route = await AbuseRepository.getRoute(routeId);
	if (!route) throw new Error("Abuse route no longer exists.");
	if (route.routeType === "email") {
		await runGenericProviderPortal(routeId, job.payload ?? {}, services);
		return;
	}
	throw new Error(`No code-owned portal adapter is available for abuse route ${route.id.toString()}.`);
}

/** Dispatch a direct submission exclusively through the provider registry. */
async function submitProvider(job: Job, { signal }: JobContext): Promise<void> {
	const route = await AbuseRepository.getRoute(idFrom(job.routeId, "routeId"));
	if (!route || route.routeType !== "provider_submission") return;
	const provider = getProviderSubmissionProvider(route.providerRegistryKey);
	if (!provider) {
		await AbuseRepository.transitionRouteStatus({
			routeId: route.id,
			from: ["verified", "queued", "running"],
			to: "needs_human",
			data: { reason: "provider_submission_implementation_missing" },
		});
		return;
	}
	await executeProviderSubmission({ routeId: route.id, provider, signal });
}

export const JOB_HANDLERS: Readonly<Record<JobType, JobHandler>> = {
	analyze_email: (job, { signal, mail }) => runEmailJob(job, { ...mail, signal }),
	retry_email_links: (job, { signal, mail }) => runEmailJob(job, { ...mail, signal }),
	check_brand_ownership: (job, { signal }) => checkBrandOwnership(job, { signal }),
	resolve_report: (job, { resolveTarget }) => resolveReport(idFrom(job.reportId, "reportId"), resolveTarget, job.retryCount),
	send_email: (job, { services }) => sendEmail(idFrom(job.routeId, "routeId"), services, readSendEmailPayload(job.payload)),
	run_portal: runPortal,
	submit_provider: submitProvider,
	classify_provider_reply: (job) => classifyReply(parseJobBigInt(job.payload?.messageId, "payload.messageId")),
	poll_provider_correspondence: (job, { signal }) => pollProviderCorrespondence({ routeId: idFrom(job.routeId, "routeId"), jobId: job.id, signal }),
	find_provider_receipt: (job, { signal }) => findProviderReceipt({ runId: idFrom(job.runId, "runId"), jobId: job.id, signal }),
	monitor_provider_reply: (job) => monitorProviderReply(idFrom(job.routeId, "routeId")),
	investigate_report: runInvestigationJob,
	investigate_joined_case: runJoinedCaseJob,
	answer_provider_question: (job, { signal }) => dispatchProviderAnswer(job, { signal }),
	follow_up_provider_decision: (job, { signal }) => followUpProviderDecision({ routeId: idFrom(job.routeId, "routeId"), ...readDecisionFollowUpPayload(job.payload) }, signal ? { signal } : {}),
	report_origin_host: (job, { signal }) => reportOriginHostJob(job, idFrom(job.reportId, "reportId"), signal),
	discover_origin_host: (job, { signal }) => discoverOriginHostJob(job, signal),
	search_campaign_kits: (job, { signal }) => searchCampaignKits({ job, signal }),
	analyze_kit_sibling: (job, { signal }) => analyzeKitSibling({ reportId: idFrom(job.reportId, "reportId"), url: job.payload?.url, hashes: job.payload?.hashes, signal }),
	watch_redirector: (job, { signal }) => watchRedirector({ job, signal }),
	link_campaign: (job) => linkSiteToCampaign({ submissionId: parseJobBigInt(job.payload?.submissionId, "payload.submissionId"), reportId: idFrom(job.reportId, "reportId") }),
	describe_campaign: (job) => describeCampaignIfChanged(parseJobBigInt(job.payload?.campaignId, "payload.campaignId")),
	send_brand_reports: (job) => runBrandReportsJob({ campaignId: parseJobBigInt(job.payload?.campaignId, "payload.campaignId"), jobId: job.id }),
	discover_brand_channel: (job) => runBrandDiscoveryJob(job.payload),
	share_campaign: (job) => shareCampaignAutomatically(parseJobBigInt(job.payload?.campaignId, "payload.campaignId"), { jobId: job.id }),
	check_site_liveness: (job, { signal }) => runLivenessCheck({ jobId: job.id, targetId: parseJobBigInt(job.payload?.targetId, "payload.targetId"), dependencies: signal ? { signal } : {} }),
	report_host_move: (job) => reportHostMove({ reportId: idFrom(job.reportId, "reportId"), key: String(job.payload?.key ?? "") }),
	escalate_target: (job, { signal }) => runEscalation({ targetId: parseJobBigInt(job.payload?.targetId, "payload.targetId"), jobId: job.id, ...(signal ? { signal } : {}) }),
	visit_website: (job, { signal }) => runWebsiteVisit(job, signal ? { signal } : {}),
	probe_collected_host: (job, { signal }) => probeCollectedHost(parseJobBigInt(job.payload?.submissionId, "payload.submissionId"), {}, signal),
	check_malware_proof: (job, { signal }) => checkMalwareProof({ reportId: idFrom(job.reportId, "reportId"), jobId: job.id, payload: job.payload, ...(signal ? { signal } : {}) }),
	sweep_x_ads_repository: (job) => runXAdsSweepJob(job),
	lookup_x_ads_for_case: (job) => runXAdsCaseLookupJob(parseJobBigInt(job.payload?.submissionId, "payload.submissionId")),
};
