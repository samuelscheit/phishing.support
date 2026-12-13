import { isPopularSite, loadPopularDomains, type PopularDomains } from "../abuse/origin/popular_domains";
import { AbuseRepository } from "../abuse/repository";
import { CampaignRepository } from "../campaign/repository";
import { SubmissionsEntity } from "../db/entities/submissions";
import type { WebsiteSubmissionData } from "../db/schema";
import { siteGroupOf } from "../network/registered_domain";
import { createWebsiteSubmission, WebsiteSubmissionInputError } from "../submissions/website";
import { DAY_MS } from "../util/date_time";
import { errorText } from "../util/error_text";
import { websiteSite } from "../website/info/site";
import { websiteRoutes } from "../website/routes";
import { fetchXPost, isSpoofedVanityAd, xPostRedirectorApex, xPostUrl } from "./post";
import { openRepositorySession, type RepositoryAd, type RepositorySession } from "./repository";

export const X_ADS_SWEEP_JOB = "sweep_x_ads_repository";
export const X_ADS_CASE_LOOKUP_JOB = "lookup_x_ads_for_case";
const SWEEP_DEDUPE_KEY = "x-ads-repository-sweep";
export const X_ADS_SWEEP_INTERVAL_MS = DAY_MS;
/** The source a case the sweep opened carries: the ad it came from. */
export const X_ADS_SWEEP_SOURCE = "x-ads-repository";
const MAX_CASE_LOOKUP_PAGES = 3;
const MAX_CASE_LOOKUP_POSTS = 5;

/** Low-volume macOS lure queries run when an X-ad campaign is active; hits are gated by redirector or vanity-mismatch signals. */
export const BROAD_LURE_QUERIES: readonly string[] = [
	"native macOS app",
	"Download for Mac",
	"Download for macOS",
	"MacBook",
];

/** The most listing pages read per search word, newest ads first. */
const MAX_PAGES_PER_QUERY = 5;
/** The most search words of one sweep. */
const MAX_QUERIES = 40;
/** The most broad-query candidates checked via X's public syndication endpoint per sweep. */
const MAX_SYNDICATION_PROBES = 15;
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
	/** Registrable redirector apexes (e.g. `s.gy`) observed behind spoofed vanity domains on confirmed X ads. */
	redirectors: string[];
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
	/** Low-volume broad lure queries run alongside seeded queries (default `BROAD_LURE_QUERIES`). */
	broadQueries?: readonly string[];
	/** Fetch a single post via X's syndication endpoint to check for spoofed vanity cards on broad hits. */
	fetchPost?: typeof fetchXPost;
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
	const redirectors = new Set<string>();
	for (const submission of await (dependencies.listCasesWithXPosts ?? SubmissionsEntity.listReportedWithXPosts)()) {
		if (submission.data.kind !== "website") continue;
		for (const post of submission.data.website.xPosts ?? []) {
			handles.add(post.handle.toLowerCase());
			const redirector = xPostRedirectorApex(post);
			if (redirector) redirectors.add(redirector);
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
	return { handles: [...handles].sort(), words: [...words].sort(), redirectors: [...redirectors].sort() };
}

/** Registrable redirector apexes (e.g. `s.gy`) observed behind spoofed vanity domains on confirmed X-ad cases. */
export async function loadConfirmedXRedirectorSuffixes(
	listCasesWithXPosts: typeof SubmissionsEntity.listReportedWithXPosts = SubmissionsEntity.listReportedWithXPosts,
): Promise<string[]> {
	const redirectors = new Set<string>();
	for (const submission of await listCasesWithXPosts()) {
		if (submission.data.kind !== "website") continue;
		for (const post of submission.data.website.xPosts ?? []) {
			const apex = xPostRedirectorApex(post);
			if (apex) redirectors.add(apex);
		}
	}
	return [...redirectors].sort();
}

function matchesRedirector(hostname: string, redirectors: readonly string[]): boolean {
	return redirectors.some((apex) => hostname === apex || hostname.endsWith(`.${apex}`));
}

/**
 * Whether an ad a search returned is the lead the search was for: an ad of a
 * seeded advertiser, one landing on a confirmed redirector apex (e.g. `*.s.gy`),
 * or one whose landing site or text names a seeded product. The repository also
 * matches words inside unrelated ads.
 */
export function isLead(ad: RepositoryAd, seeds: Pick<XAdsSweepSeeds, "handles" | "words"> & { redirectors?: readonly string[] }): boolean {
	if (seeds.handles.includes(ad.advertiserScreenName.toLowerCase())) return true;
	const landing = ad.landingUrl ? new URL(ad.landingUrl).hostname.toLowerCase() : "";
	if (landing && seeds.redirectors?.length && matchesRedirector(landing, seeds.redirectors)) return true;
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
	const seededQueries = [...seeds.handles, ...seeds.words];
	if (!seededQueries.length) return summary;

	const seenQueries = new Set<string>();
	const queryPlan: Array<{ query: string; broad: boolean }> = [];
	for (const query of seededQueries) {
		const key = query.toLowerCase();
		if (seenQueries.has(key) || queryPlan.length >= MAX_QUERIES) continue;
		seenQueries.add(key);
		queryPlan.push({ query, broad: false });
	}
	for (const query of dependencies.broadQueries ?? BROAD_LURE_QUERIES) {
		const key = query.toLowerCase();
		if (seenQueries.has(key) || queryPlan.length >= MAX_QUERIES) continue;
		seenQueries.add(key);
		queryPlan.push({ query, broad: true });
	}

	const leads = new Map<string, RepositoryAd>();
	const broadCandidates = new Map<string, RepositoryAd>();
	const session = await (dependencies.openSession ?? openRepositorySession)();
	try {
		for (const { query, broad } of queryPlan) {
			summary.queries++;
			try {
				for (let page = 1, pageCount = 1; page <= Math.min(pageCount, MAX_PAGES_PER_QUERY); page++) {
					const result = await session.search(query, page);
					pageCount = result.pageCount;
					for (const ad of result.ads) {
						if (isLead(ad, seeds)) {
							leads.set(ad.adId, ad);
						} else if (broad && ad.status !== "AD_DELETED" && ad.landingUrl) {
							broadCandidates.set(ad.adId, ad);
						}
					}
				}
			} catch (error) {
				summary.errors.push(`${query}: ${errorText(error)}`);
			}
		}

		// Pivot on billing payer names discovered on confirmed leads to catch other hijacked accounts under the same payer.
		const discoveredPayers = new Map<string, string>();
		for (const ad of leads.values()) {
			const payer = ad.payerName?.trim();
			if (!payer) continue;
			const key = payer.toLowerCase();
			if (!seenQueries.has(key) && !discoveredPayers.has(key)) discoveredPayers.set(key, payer);
		}
		for (const [payerKey, payer] of discoveredPayers) {
			if (summary.queries >= MAX_QUERIES) break;
			seenQueries.add(payerKey);
			summary.queries++;
			try {
				for (let page = 1, pageCount = 1; page <= Math.min(pageCount, MAX_PAGES_PER_QUERY); page++) {
					const result = await session.search(payer, page);
					pageCount = result.pageCount;
					for (const ad of result.ads) {
						if (ad.payerName?.trim().toLowerCase() === payerKey) leads.set(ad.adId, ad);
					}
				}
			} catch (error) {
				summary.errors.push(`${payer}: ${errorText(error)}`);
			}
		}
	} finally {
		await session.close();
	}

	const popular = await (dependencies.loadPopularDomains ?? loadPopularDomains)();
	const hasXPost = dependencies.hasXPost ?? SubmissionsEntity.hasXPost;
	const fetchPost = dependencies.fetchPost ?? fetchXPost;

	// Cheap public syndication check on broad-query hits: promote ads whose card spoofs a different vanity domain.
	const orderedBroad = [...broadCandidates.values()].sort((a, b) => (b.lastImpressionDate ?? "").localeCompare(a.lastImpressionDate ?? ""));
	let syndicationProbes = 0;
	for (const ad of orderedBroad) {
		if (syndicationProbes >= MAX_SYNDICATION_PROBES) break;
		if (leads.has(ad.adId) || !ad.landingUrl) continue;
		if (isPopularSite(new URL(ad.landingUrl).hostname, popular) || await hasXPost(ad.adId)) continue;
		syndicationProbes++;
		try {
			const post = await fetchPost(ad.adId);
			if (isSpoofedVanityAd(post)) leads.set(ad.adId, ad);
		} catch {
			// Broad candidate post unavailable or transient syndication error: skip quietly.
		}
	}

	summary.leads = leads.size;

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

function caseUrlsOf(website: WebsiteSubmissionData): string[] {
	const urls = new Set<string>();
	if (website.url) urls.add(website.url);
	if (website.archiveUrl) urls.add(website.archiveUrl);
	for (const walked of websiteRoutes(website)) {
		for (const hop of walked.hops) {
			if (hop.url) urls.add(hop.url);
		}
	}
	return [...urls];
}

/**
 * Whether a confirmed website case shows an X Ads click/tracking signal
 * (`?twclid=` in any chain URL, an `x-pixel:*` resource, or `static.ads-twitter.com/uwt.js`)
 * while still lacking attached `xPosts`.
 */
export function hasXAdsSignal(website: WebsiteSubmissionData): boolean {
	if (website.xPosts?.length) return false;
	for (const rawUrl of caseUrlsOf(website)) {
		try {
			if (new URL(rawUrl).searchParams.get("twclid")?.trim()) return true;
		} catch {
			// Ignore malformed URLs.
		}
	}
	for (const resource of website.kitResources ?? []) {
		if (resource.adPixels?.some((pixel) => pixel.startsWith("x-pixel:"))) return true;
		try {
			const parsed = new URL(resource.url);
			if (parsed.hostname.toLowerCase() === "static.ads-twitter.com" && parsed.pathname === "/uwt.js") return true;
		} catch {
			// Ignore malformed resource URLs.
		}
	}
	return false;
}

/** Distinct product words from a case's submitted URL, redirect hops, and final page. */
export function xAdsCaseLookupQueries(website: WebsiteSubmissionData): string[] {
	const words = new Set<string>();
	for (const rawUrl of caseUrlsOf(website)) {
		const word = productWord(rawUrl);
		if (word) words.add(word);
	}
	return [...words].sort();
}

/** Queue an immediate one-shot X Ads Repository lookup for a confirmed case that has an X Ads signal but no `xPosts`. */
export async function enqueueXAdsCaseLookup(submissionId: bigint, website: WebsiteSubmissionData, now = new Date()): Promise<boolean> {
	if (!hasXAdsSignal(website) || !xAdsCaseLookupQueries(website).length) return false;
	await AbuseRepository.enqueueJobOnce({
		jobType: X_ADS_CASE_LOOKUP_JOB,
		dedupeKey: `x-ads-case-lookup:${submissionId.toString()}`,
		payload: { submissionId: submissionId.toString() },
		nextAttemptAt: now,
	});
	return true;
}

export type XAdsCaseLookupDependencies = {
	loadSubmission?: typeof SubmissionsEntity.get;
	openSession?: () => Promise<RepositorySession>;
	hasXPost?: typeof SubmissionsEntity.hasXPost;
	submit?: typeof createWebsiteSubmission;
	log?: (message: string) => void;
};

export type XAdsCaseLookupSummary = {
	queries: number;
	matched: number;
	attached: number;
	errors: string[];
};

/**
 * Targeted X Ads Repository lookup for one confirmed case: searches its
 * product words, keeps only ads whose landing host/site matches the case's
 * chain, and submits each live post so `createWebsiteSubmission` attaches it
 * to the existing case and files the X DSA report immediately.
 */
export async function lookupXAdsForCase(submissionId: bigint, dependencies: XAdsCaseLookupDependencies = {}): Promise<XAdsCaseLookupSummary> {
	const log = dependencies.log ?? ((message: string) => console.log(`[x-ads-case-lookup] ${message}`));
	const summary: XAdsCaseLookupSummary = { queries: 0, matched: 0, attached: 0, errors: [] };
	const submission = await (dependencies.loadSubmission ?? SubmissionsEntity.get)(submissionId);
	if (submission?.data.kind !== "website" || submission.status !== "reported") return summary;
	const { website } = submission.data;
	if (!hasXAdsSignal(website)) return summary;

	const queries = xAdsCaseLookupQueries(website);
	if (!queries.length) return summary;

	const caseHosts = new Set<string>();
	const caseSites = new Set<string>();
	for (const rawUrl of caseUrlsOf(website)) {
		try {
			caseHosts.add(new URL(rawUrl).hostname.toLowerCase());
			caseSites.add(websiteSite(rawUrl));
		} catch {
			// Ignore malformed URLs.
		}
	}

	const matched = new Map<string, RepositoryAd>();
	const session = await (dependencies.openSession ?? openRepositorySession)();
	try {
		for (const query of queries) {
			summary.queries++;
			try {
				for (let page = 1, pageCount = 1; page <= Math.min(pageCount, MAX_CASE_LOOKUP_PAGES); page++) {
					const result = await session.search(query, page);
					pageCount = result.pageCount;
					for (const ad of result.ads) {
						if (!ad.landingUrl || ad.status === "AD_DELETED") continue;
						try {
							const landingHost = new URL(ad.landingUrl).hostname.toLowerCase();
							if (caseHosts.has(landingHost) || caseSites.has(websiteSite(ad.landingUrl))) {
								matched.set(ad.adId, ad);
							}
						} catch {
							// Ignore malformed landing URLs.
						}
					}
				}
			} catch (error) {
				summary.errors.push(`${query}: ${errorText(error)}`);
			}
		}
	} finally {
		await session.close();
	}

	summary.matched = matched.size;
	const hasXPost = dependencies.hasXPost ?? SubmissionsEntity.hasXPost;
	const submit = dependencies.submit ?? createWebsiteSubmission;
	const ordered = [...matched.values()].sort((a, b) => (b.lastImpressionDate ?? "").localeCompare(a.lastImpressionDate ?? ""));
	for (const ad of ordered) {
		if (summary.attached >= MAX_CASE_LOOKUP_POSTS) break;
		if (await hasXPost(ad.adId)) continue;
		try {
			await submit({
				url: xPostUrl(ad.advertiserScreenName, ad.adId),
				source: `${X_ADS_SWEEP_SOURCE}:case:${submissionId.toString()}`,
				fairKey: `source:${X_ADS_SWEEP_SOURCE}`,
			});
			summary.attached++;
		} catch (error) {
			if (!(error instanceof WebsiteSubmissionInputError)) summary.errors.push(`${ad.adId}: ${errorText(error)}`);
		}
	}

	log(`case ${submissionId.toString()}: ${summary.queries} queries, ${summary.matched} matched, ${summary.attached} attached${summary.errors.length ? `, errors: ${summary.errors.join("; ")}` : ""}`);
	return summary;
}

export async function runXAdsCaseLookupJob(submissionId: bigint, dependencies: XAdsCaseLookupDependencies = {}): Promise<void> {
	await lookupXAdsForCase(submissionId, dependencies);
}
