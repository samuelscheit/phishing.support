import { isPopularSite, loadPopularDomains, type PopularDomains } from "../abuse/origin/popular_domains";
import { AbuseRepository } from "../abuse/repository";
import { CampaignRepository } from "../campaign/repository";
import { SubmissionsEntity } from "../db/entities/submissions";
import { siteGroupOf } from "../network/registered_domain";
import { createWebsiteSubmission, WebsiteSubmissionInputError } from "../submissions/website";
import { DAY_MS } from "../util/date_time";
import { errorText } from "../util/error_text";
import { xPostUrl } from "./post";
import { openRepositorySession, type RepositoryAd, type RepositorySession } from "./repository";

export const X_ADS_SWEEP_JOB = "sweep_x_ads_repository";
const SWEEP_DEDUPE_KEY = "x-ads-repository-sweep";
export const X_ADS_SWEEP_INTERVAL_MS = DAY_MS;
/** The source a case the sweep opened carries: the ad it came from. */
export const X_ADS_SWEEP_SOURCE = "x-ads-repository";

/** The most listing pages read per search word, newest ads first. */
const MAX_PAGES_PER_QUERY = 5;
/** The most search words of one sweep. */
const MAX_QUERIES = 40;
/** The most cases one sweep opens or posts it adds: each costs a visit. */
const MAX_SUBMISSIONS = 25;
/** Labels too common to name a product. */
const GENERIC_LABELS = new Set(["www", "app", "apps", "get", "go", "mac", "macos", "download", "official", "free", "best", "shop", "store", "news", "blog", "site", "home"]);

/** What a sweep searches the repository for, all from sites our cases confirmed and the X posts that advertised them. */
export type XAdsSweepSeeds = {
	/** Handles of X accounts whose posts led to a confirmed site (lower-case): every ad of theirs is a lead. */
	handles: string[];
	/** Product words: the name the campaign's domains share (notchy from notchy.fit, notchy.s.gy; macmorrow from macmorrow.app). */
	words: string[];
};

/** The product word of a site: the first label of its site group (a registrable domain, or a platform tenant). */
export function productWord(url: string): string | undefined {
	let key: string;
	try {
		key = siteGroupOf(url).key;
	} catch {
		return undefined;
	}
	const label = key.split(/[./]/, 1)[0]?.toLowerCase();
	return label && /^[a-z][a-z0-9-]{3,30}$/.test(label) && !GENERIC_LABELS.has(label) ? label : undefined;
}

export type XAdsSweepDependencies = {
	listCasesWithXPosts?: typeof SubmissionsEntity.listReportedWithXPosts;
	/** The confirmed sites of the campaigns a case's sites belong to. */
	campaignSitesOf?: (submissionId: bigint) => Promise<string[]>;
	/** The confirmed sites of the campaigns X advertises by pixel or account (`listXCampaignIds`). */
	xCampaignSites?: () => Promise<string[]>;
	openSession?: () => Promise<RepositorySession>;
	hasXPost?: typeof SubmissionsEntity.hasXPost;
	submit?: typeof createWebsiteSubmission;
	loadSubmission?: typeof SubmissionsEntity.get;
	loadPopularDomains?: () => Promise<PopularDomains>;
	now?: () => Date;
	log?: (message: string) => void;
};

/** The reported sites of these campaigns. */
async function reportedSitesOf(campaignIds: readonly bigint[]): Promise<string[]> {
	if (!campaignIds.length) return [];
	const members = await CampaignRepository.listMembersOf(campaignIds);
	return [...members.values()].flat().filter((member) => member.status === "reported").map((member) => member.url);
}

async function campaignSites(submissionId: bigint): Promise<string[]> {
	const ids: bigint[] = [];
	for (const membership of await CampaignRepository.listCaseMemberships(submissionId)) {
		const campaignId = await CampaignRepository.currentCampaignId(membership.campaignId);
		if (campaignId !== undefined) ids.push(campaignId);
	}
	return reportedSitesOf(ids);
}

/**
 * The seeds of a sweep: the advertisers of the X posts of reported cases,
 * and the product words of those cases' sites, of every confirmed site of
 * their campaigns, and of every confirmed site of a campaign whose sites
 * load an X Ads pixel. Seeded only from what we confirmed, never from a
 * lure word: "storage" lists hundreds of honest ads.
 */
export async function loadXAdsSweepSeeds(dependencies: XAdsSweepDependencies = {}): Promise<XAdsSweepSeeds> {
	const handles = new Set<string>();
	const words = new Set<string>();
	for (const submission of await (dependencies.listCasesWithXPosts ?? SubmissionsEntity.listReportedWithXPosts)()) {
		if (submission.data.kind !== "website") continue;
		for (const post of submission.data.website.xPosts ?? []) {
			handles.add(post.handle.toLowerCase());
			for (const url of [post.destinationUrl, ...(post.displayedDomain ? [`https://${post.displayedDomain}/`] : [])]) {
				const word = productWord(url);
				if (word) words.add(word);
			}
		}
		for (const url of await (dependencies.campaignSitesOf ?? campaignSites)(submission.id)) {
			const word = productWord(url);
			if (word) words.add(word);
		}
	}
	for (const url of await (dependencies.xCampaignSites ?? (async () => reportedSitesOf(await CampaignRepository.listXCampaignIds())))()) {
		const word = productWord(url);
		if (word) words.add(word);
	}
	return { handles: [...handles].sort(), words: [...words].sort() };
}

/**
 * Whether an ad a search returned is the lead the search was for: an ad of a
 * seeded advertiser, or one whose landing site or text names the seeded
 * product. The repository also matches words inside unrelated ads.
 */
export function isLead(ad: RepositoryAd, seeds: XAdsSweepSeeds): boolean {
	if (seeds.handles.includes(ad.advertiserScreenName.toLowerCase())) return true;
	const landing = ad.landingUrl ? new URL(ad.landingUrl).hostname.toLowerCase() : "";
	const text = ad.text.toLowerCase();
	return seeds.words.some((word) => landing.includes(word) || new RegExp(`\\b${word}\\b`).test(text));
}

export type XAdsSweepSummary = {
	queries: number;
	leads: number;
	/** Live ads opened (or added to their site's case) through their post: the post is reported once the site is confirmed. */
	posts: number;
	/** Removed ads whose landing site opened a case of its own. */
	landings: number;
	skipped: number;
	errors: string[];
};

/**
 * Search the repository for the seeds and send every new lead to the visit
 * queue: a live ad through its post (`createWebsiteSubmission` reads it, so
 * the case keeps the post and reports it to X once the site is confirmed),
 * a removed one through its landing page. The visit and its classifier
 * decide; nothing is reported on the repository's word alone.
 */
export async function sweepXAdsRepository(dependencies: XAdsSweepDependencies = {}): Promise<XAdsSweepSummary> {
	const log = dependencies.log ?? ((message: string) => console.log(`[x-ads-sweep] ${message}`));
	const seeds = await loadXAdsSweepSeeds(dependencies);
	const summary: XAdsSweepSummary = { queries: 0, leads: 0, posts: 0, landings: 0, skipped: 0, errors: [] };
	const queries = [...seeds.handles, ...seeds.words].slice(0, MAX_QUERIES);
	if (!queries.length) return summary;

	const leads = new Map<string, RepositoryAd>();
	const session = await (dependencies.openSession ?? openRepositorySession)();
	try {
		for (const query of queries) {
			summary.queries++;
			try {
				for (let page = 1, pageCount = 1; page <= Math.min(pageCount, MAX_PAGES_PER_QUERY); page++) {
					const result = await session.search(query, page);
					pageCount = result.pageCount;
					for (const ad of result.ads) if (isLead(ad, seeds)) leads.set(ad.adId, ad);
				}
			} catch (error) {
				summary.errors.push(`${query}: ${errorText(error)}`);
			}
		}
	} finally {
		await session.close();
	}
	summary.leads = leads.size;

	const popular = await (dependencies.loadPopularDomains ?? loadPopularDomains)();
	const hasXPost = dependencies.hasXPost ?? SubmissionsEntity.hasXPost;
	const submit = dependencies.submit ?? createWebsiteSubmission;
	const source = (ad: RepositoryAd) => `${X_ADS_SWEEP_SOURCE}:${ad.adId}`;
	// Newest first: the live ads of a running campaign before last month's.
	const ordered = [...leads.values()].sort((a, b) => (b.lastImpressionDate ?? "").localeCompare(a.lastImpressionDate ?? ""));
	for (const ad of ordered) {
		if (summary.posts + summary.landings >= MAX_SUBMISSIONS) break;
		if (!ad.landingUrl || isPopularSite(new URL(ad.landingUrl).hostname, popular) || await hasXPost(ad.adId)) {
			summary.skipped++;
			continue;
		}
		try {
			if (ad.status !== "AD_DELETED") {
				try {
					await submit({ url: xPostUrl(ad.advertiserScreenName, ad.adId), source: source(ad), fairKey: `source:${X_ADS_SWEEP_SOURCE}` });
					summary.posts++;
					continue;
				} catch (error) {
					// The post went since the repository listed it: its landing page is still the lead.
					if (!(error instanceof WebsiteSubmissionInputError)) throw error;
				}
			}
			const { id } = await submit({ url: ad.landingUrl, source: source(ad), fairKey: `source:${X_ADS_SWEEP_SOURCE}` });
			const opened = await (dependencies.loadSubmission ?? SubmissionsEntity.get)(id);
			if (opened?.source === source(ad)) summary.landings++;
			else summary.skipped++;
		} catch (error) {
			summary.errors.push(`${ad.adId}: ${errorText(error)}`);
		}
	}
	log(`${summary.queries} searches, ${summary.leads} leads, ${summary.posts} posts, ${summary.landings} landing pages, ${summary.skipped} skipped${summary.errors.length ? `, errors: ${summary.errors.join("; ")}` : ""}`);
	return summary;
}

/** Run one sweep and queue the next a day later. */
export async function runXAdsSweepJob(job: { id: bigint }, dependencies: XAdsSweepDependencies = {}): Promise<void> {
	try {
		await sweepXAdsRepository(dependencies);
	} finally {
		const now = (dependencies.now ?? (() => new Date()))();
		await AbuseRepository.enqueueJob({ jobType: X_ADS_SWEEP_JOB, dedupeKey: SWEEP_DEDUPE_KEY, payload: {}, nextAttemptAt: new Date(now.getTime() + X_ADS_SWEEP_INTERVAL_MS), successorOf: job.id });
	}
}

/** On start: a sweep is always queued (the first a few minutes after the worker starts). */
export async function ensureXAdsSweep(now = new Date()): Promise<void> {
	await AbuseRepository.enqueueJob({ jobType: X_ADS_SWEEP_JOB, dedupeKey: SWEEP_DEDUPE_KEY, payload: {}, nextAttemptAt: new Date(now.getTime() + 10 * 60_000) });
}
