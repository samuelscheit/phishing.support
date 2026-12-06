import { AbuseRepository } from "../abuse/repository";
import { CampaignRepository } from "../campaign/repository";
import { text } from "../util/values";
import { discoverBrandChannel, queueBrandDiscovery, type DiscoveryDependencies } from "./discovery";
import { ACTIVE_WINDOW_MS, sendBrandReports, type BrandReportDependencies, type BrandReportRun } from "./service";

/** The one job per campaign that sends its brand mails; one at a time per campaign. */
export const brandReportsJobKey = (campaignId: bigint) => `brand-reports:${campaignId.toString()}`;

/**
 * Have a campaign's brand mails sent at `at` (now by default). A job already
 * waiting for later is brought forward; `successorOf` is the running job that
 * queues its own next run.
 */
export function queueBrandReports(campaignId: bigint, at = new Date(), successorOf?: bigint) {
	return AbuseRepository.enqueueJob({
		jobType: "send_brand_reports",
		payload: { campaignId: campaignId.toString() },
		dedupeKey: brandReportsJobKey(campaignId),
		serialKey: brandReportsJobKey(campaignId),
		nextAttemptAt: at,
		advance: true,
		...(successorOf === undefined ? {} : { successorOf }),
	});
}

/** Bump to have every current campaign checked for brand mails once more on the next start. */
const BRAND_SWEEP_VERSION = 1;

/**
 * Queue the brand mails of every current campaign, once per sweep version:
 * when brand reporting starts, and again whenever the rules of whom to tell
 * change. Campaigns without a recent or online site send nothing.
 */
export async function enqueueBrandReportSweep(now = new Date()): Promise<number> {
	const ids = await CampaignRepository.listCurrentCampaignIds();
	for (const [index, campaignId] of ids.entries()) {
		await AbuseRepository.enqueueJobOnce({
			jobType: "send_brand_reports",
			payload: { campaignId: campaignId.toString() },
			dedupeKey: `brand-reports:sweep-v${BRAND_SWEEP_VERSION}:${campaignId.toString()}`,
			serialKey: brandReportsJobKey(campaignId),
			// Spread over the hours, so a backlog reaches each brand under its daily cap.
			nextAttemptAt: new Date(now.getTime() + index * 30_000),
		});
	}
	return ids.length;
}

/**
 * After the directory changed (discovery found a brand, the operator edited
 * an entry), have every campaign with a site seen in the last 30 days check
 * its brands again; a campaign the change does not touch finds nothing new.
 */
export async function queueRecentCampaignBrandReports(now = new Date()): Promise<number> {
	const ids = await CampaignRepository.listCampaignIdsSeenSince(new Date(now.getTime() - ACTIVE_WINDOW_MS));
	for (const campaignId of ids) await queueBrandReports(campaignId, now);
	return ids.length;
}

/**
 * Run a campaign's brand mails, schedule the next one that falls due, and
 * have discovery look for the brands the directory has no channel for.
 */
export async function runBrandReportsJob(params: { campaignId: bigint; jobId?: bigint }, dependencies: BrandReportDependencies = {}): Promise<BrandReportRun> {
	const run = await sendBrandReports(params.campaignId, dependencies);
	if (run.nextAt && run.campaignId !== undefined) await queueBrandReports(run.campaignId, run.nextAt, params.jobId);
	for (const brand of run.unmatched) await queueBrandDiscovery({ domain: brand.domain, name: brand.name, officialUrl: brand.officialUrl });
	return run;
}

/** Look for one brand's channel; once it is in the directory, the campaigns imitating it are reported. */
export async function runBrandDiscoveryJob(payload: Record<string, unknown> | null | undefined, dependencies: DiscoveryDependencies = {}) {
	const [domain, name, officialUrl] = [text(payload?.domain), text(payload?.name), text(payload?.officialUrl)];
	if (!domain || !name || !officialUrl) throw new Error("A brand discovery job names the brand's domain, name and official URL.");
	const discovery = await discoverBrandChannel({ domain, name, officialUrl }, dependencies);
	if (discovery?.status === "found") await queueRecentCampaignBrandReports((dependencies.now ?? (() => new Date()))());
	return discovery;
}
