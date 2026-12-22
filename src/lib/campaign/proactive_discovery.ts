import { inArray, sql } from "drizzle-orm";
import { parse as parseHtml } from "node-html-parser";
import { getDomain, parse } from "tldts";

import { isKitSiblingSeed } from "../abuse/origin/kit_job";
import { isPopularSite, loadPopularDomains, type PopularDomains } from "../abuse/origin/popular_domains";
import { isDistinctiveKitStylesheet } from "../abuse/origin/siblings";
import { AbuseRepository } from "../abuse/repository";
import { normalizeDomain, normalizePublicHttpUrl } from "../abuse/security/security";
import { throwIfAborted } from "../abuse/worker/shared";
import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { submissions, type SubmissionData } from "../db/schema";
import type { WhoISInfo } from "../website/info/info";
import type { FetchLike } from "../http/fetch";
import { readResponseBody } from "../network/bounded_fetch";
import { isMultiTenantHost, isPlatformHost, isSameOwnedSite } from "../network/registered_domain";
import { browserRequestHeaders, isOwnServiceHost } from "../network/service_identity";
import { websiteSubmissionDedupeKey } from "../submissions/website";
import { sha256Hex } from "../util/hash";
import { searchableKitFingerprints } from "./kit_search";
import { extractSubmissionCloudflareNsPair } from "./ns_pair";
import { CAMPAIGN_ACTIVE_FOR_MS, CampaignRepository, type CampaignMemberView } from "./repository";

/**
 * Reusable proactive discovery and verification for active phishing/malware
 * campaigns. External discovery sources (direct RFC 6962 CT log tailer, NRD /
 * CZDS zone diffs, NS-pair delta) feed candidate domains into
 * `verifyAndEnqueueCandidate`, which confirms an exact SHA-256 match against a
 * campaign's kit files before recording the find and enqueueing analysis.
 */

export type ProactiveDiscoverySource =
	| "ct_log"
	| "nrd"
	| "nrd_feed"
	| "czds"
	| "czds_zone"
	| "ns_delta"
	| "ns_pair_czds"
	| "ns_pair_nrd"
	| (string & {});

export type KitAssetProbeTarget = {
	sha256: string;
	pathname: string;
	url: string;
	size: number;
	scope?: string;
};

export type ActiveCampaignWatch = {
	campaignId: bigint;
	reportId: bigint;
	/** Lowercase registrable SLD labels watched for TLD rotations. */
	sldLabels: string[];
	/** Normalized Cloudflare NS pairs (`"ns1,ns2"`) observed on confirmed campaign members. */
	cloudflareNsPairs: string[];
	/** Lowercase public suffixes / TLDs observed on confirmed campaign members (e.g. `"top"`, `"cc"`). */
	observedTlds: string[];
	/** Normalized hostnames and registrable domains already known for this campaign. */
	knownHosts: Set<string>;
	/** Searchable kit fingerprints with their asset pathnames. */
	fingerprints: KitAssetProbeTarget[];
	/** Fast lookup set of matching SHA-256 hex hashes. */
	fingerprintHashes: Set<string>;
};

export type LoadWatchListDependencies = {
	now?: () => Date;
	/** Set to `false` by callers that only use SLD labels (e.g. CT tailer) to avoid loading WHOIS NS pairs. */
	includeNsPairs?: boolean;
	loadPopularDomains?: () => Promise<PopularDomains>;
	listCampaignIdsSeenSince?: (since: Date) => Promise<bigint[]>;
	listMembersOf?: (campaignIds: readonly bigint[]) => Promise<Map<bigint, CampaignMemberView[]>>;
	getSubmissionsByIds?: (ids: readonly bigint[]) => Promise<Array<{ id: bigint; data: SubmissionData }>>;
	searchableKitFingerprints?: typeof searchableKitFingerprints;
	isKitSiblingSeed?: typeof isKitSiblingSeed;
};

export type VerifyCandidateParams = {
	domain: string;
	campaign: ActiveCampaignWatch;
	source: ProactiveDiscoverySource;
	signal?: AbortSignal;
};

export type VerifyCandidateDependencies = {
	fetch?: FetchLike;
	loadPopularDomains?: () => Promise<PopularDomains>;
	now?: () => Date;
	probeTimeoutMs?: number;
	maxProbeBytes?: number;
	maxFallbackScripts?: number;
	findSubmissionIdByDedupeKey?: (dedupeKey: string) => Promise<bigint | undefined>;
	hasJob?: (dedupeKey: string) => Promise<boolean>;
	recordKitSiblingFinds?: typeof CampaignRepository.recordKitSiblingFinds;
	appendEvent?: typeof AbuseRepository.appendEvent;
	enqueueJobOnce?: typeof AbuseRepository.enqueueJobOnce;
};

export type VerifyCandidateResult =
	| { status: "skipped"; reason: "invalid_domain" | "own_service" | "popular_site" | "known_host" | "existing_submission" | "already_queued" | "no_fingerprints" }
	| { status: "unmatched"; probedUrls: string[] }
	| { status: "verified"; url: string; matchedHashes: string[]; matchedVia: "direct_asset" | "html_script"; probedUrls: string[] };

const MIN_SLD_LABEL_LENGTH = 4;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_PROBE_BYTES = 512 * 1024;
const DEFAULT_MAX_FALLBACK_SCRIPTS = 5;

const CONFIRMED_MEMBER_STATUSES = new Set<CampaignMemberView["status"]>(["reported", "collected"]);

/**
 * Generic, hosting, and utility SLD labels that collide with thousands of
 * unrelated domains in CT logs and zone files.
 */
const GENERIC_SLD_LABELS = new Set([
	"mail", "webmail", "email", "smtp", "imap",
	"login", "signin", "signon", "auth", "oauth", "sso",
	"account", "accounts", "profile", "user", "users", "client", "clients", "customer",
	"secure", "security", "verify", "verification", "confirm", "update", "recovery",
	"support", "help", "service", "services", "portal", "panel", "admin", "dashboard",
	"cloud", "online", "digital", "global", "world", "network", "system", "systems",
	"home", "site", "sites", "page", "pages", "link", "links", "redirect", "short",
	"server", "servers", "host", "hosts", "hosting", "domain", "domains", "website", "webapp",
	"info", "news", "blog", "docs", "files", "download", "downloads", "media", "static", "assets", "images",
	"shop", "store", "market", "order", "payment", "billing", "invoice", "wallet",
	"test", "testing", "demo", "stage", "staging", "local", "localhost", "example", "invalid", "default",
	"parking", "parked", "expired", "suspended", "blocked",
	"wordpress", "shopify", "weebly", "wixsite", "blogspot", "github", "gitlab",
	"vercel", "netlify", "heroku", "herokuapp", "firebase", "firebaseapp", "cloudflare",
	"amazonaws", "azurewebsites", "googleusercontent", "appspot", "webhostapp", "000webhostapp",
	"duckdns", "ddns", "no-ip", "ngrok", "trycloudflare", "workers", "pages",
]);

const analysisDedupeKey = (site: string) => `analyze-kit-sibling:${site}`;

/**
 * Extract a watchable registrable-domain SLD label (leftmost label of the
 * registrable domain) from a hostname. Returns undefined for IPs, popular
 * Tranco sites, multi-tenant/platform hosts, own-service hosts, short labels
 * (< 4 chars), purely numeric labels, or generic/hosting labels.
 */
export function extractCandidateSldLabel(hostname: string, popular: PopularDomains): string | undefined {
	const domain = normalizeDomain(hostname);
	if (!domain) return undefined;
	if (isOwnServiceHost(domain) || isPopularSite(domain, popular) || isPlatformHost(domain) || isMultiTenantHost(domain)) {
		return undefined;
	}
	const parsed = parse(domain, { allowPrivateDomains: true });
	if (parsed.isIp || !parsed.domain || parsed.isPrivate || !parsed.domainWithoutSuffix) return undefined;
	const label = parsed.domainWithoutSuffix.toLowerCase();
	if (label.length < MIN_SLD_LABEL_LENGTH || /^\d+$/.test(label) || GENERIC_SLD_LABELS.has(label)) return undefined;
	return label;
}

/**
 * Extract the registrable-domain SLD label of any incoming candidate domain
 * (e.g. from CT logs) for O(1) lookup against the active watch-list.
 */
export function candidateSldLabel(hostname: string): string | undefined {
	const domain = normalizeDomain(hostname);
	if (!domain) return undefined;
	const parsed = parse(domain, { allowPrivateDomains: true });
	if (parsed.isIp || !parsed.domain || parsed.isPrivate || !parsed.domainWithoutSuffix) return undefined;
	return parsed.domainWithoutSuffix.toLowerCase();
}

/** Build an O(1) SLD label -> active campaigns index. */
export function buildSldWatchIndex(watches: readonly ActiveCampaignWatch[]): Map<string, ActiveCampaignWatch[]> {
	const index = new Map<string, ActiveCampaignWatch[]>();
	for (const watch of watches) {
		for (const label of watch.sldLabels) {
			let list = index.get(label);
			if (!list) {
				list = [];
				index.set(label, list);
			}
			list.push(watch);
		}
	}
	return index;
}

/** Build an O(1) normalized Cloudflare NS pair (`"ns1,ns2"`) -> active campaigns index. */
export function buildNsPairWatchIndex(watches: readonly ActiveCampaignWatch[]): Map<string, ActiveCampaignWatch[]> {
	const index = new Map<string, ActiveCampaignWatch[]>();
	for (const watch of watches) {
		for (const pair of watch.cloudflareNsPairs) {
			let list = index.get(pair);
			if (!list) {
				list = [];
				index.set(pair, list);
			}
			list.push(watch);
		}
	}
	return index;
}

function extractObservedTld(hostname: string): string | undefined {
	const domain = normalizeDomain(hostname);
	if (!domain) return undefined;
	const parsed = parse(domain, { allowPrivateDomains: true });
	if (parsed.isIp || !parsed.publicSuffix) return undefined;
	return parsed.publicSuffix.toLowerCase();
}

function safeHostname(url: string): string | undefined {
	try {
		return new URL(url).hostname;
	} catch {
		return undefined;
	}
}

function safePathname(url: string): string {
	try {
		return new URL(url).pathname;
	} catch {
		return "/";
	}
}

function addKnownHost(set: Set<string>, hostname: string | undefined): void {
	if (!hostname) return;
	const normalized = normalizeDomain(hostname);
	if (!normalized) return;
	set.add(normalized);
	const registrable = getDomain(normalized, { allowPrivateDomains: false });
	if (registrable) set.add(registrable.toLowerCase());
}

async function seedReportId(members: readonly CampaignMemberView[], checkSeed: typeof isKitSiblingSeed): Promise<bigint | undefined> {
	for (const member of members) {
		if (await checkSeed(member.submissionId)) return member.reportId;
	}
	return members[0]?.reportId;
}

async function loadCloudflareNsPairsBySubmissionId(ids: readonly bigint[]): Promise<Map<bigint, string>> {
	if (ids.length === 0) return new Map();
	const db = await getDb();
	// Extract only the stored WHOIS sub-object in SQLite rather than deserializing
	// the entire multi-hundred-KB `submissions.data` JSON row for every active member.
	const rows = db
		.select({
			id: submissions.id,
			whoisJson: sql<string | null>`json_extract(${submissions.data}, '$.website.whois')`,
		})
		.from(submissions)
		.where(inArray(submissions.id, [...ids]))
		.all();
	const pairs = new Map<bigint, string>();
	for (const row of rows) {
		if (!row.whoisJson) continue;
		try {
			const whois = JSON.parse(row.whoisJson) as WhoISInfo;
			const nsPair = extractSubmissionCloudflareNsPair({ whois });
			if (nsPair) pairs.set(row.id, nsPair);
		} catch {
			// Ignore malformed WHOIS JSON rows.
		}
	}
	return pairs;
}

/**
 * Build the active campaign watch-list: non-merged campaigns with a confirmed
 * member seen within `CAMPAIGN_ACTIVE_FOR_MS` (14 days) and at least one
 * searchable kit fingerprint.
 */
export async function loadActiveCampaignWatches(dependencies: LoadWatchListDependencies = {}): Promise<ActiveCampaignWatch[]> {
	const now = (dependencies.now ?? (() => new Date()))();
	const since = new Date(now.getTime() - CAMPAIGN_ACTIVE_FOR_MS);
	const includeNsPairs = dependencies.includeNsPairs !== false;
	const listCampaignIds = dependencies.listCampaignIdsSeenSince ?? ((d: Date) => CampaignRepository.listCampaignIdsSeenSince(d));
	const listMembersOf = dependencies.listMembersOf ?? ((ids: readonly bigint[]) => CampaignRepository.listMembersOf(ids));
	const getFingerprints = dependencies.searchableKitFingerprints ?? searchableKitFingerprints;
	const checkSeed = dependencies.isKitSiblingSeed ?? isKitSiblingSeed;

	const campaignIds = await listCampaignIds(since);
	if (!campaignIds.length) return [];

	const [membersByCampaign, popular] = await Promise.all([
		listMembersOf(campaignIds),
		(dependencies.loadPopularDomains ?? loadPopularDomains)(),
	]);

	// Only load WHOIS NS pairs when requested (NRD/CZDS watcher needs them; CT tailer does not).
	const nsPairsBySubmissionId = new Map<bigint, string>();
	if (includeNsPairs) {
		const confirmedSubmissionIds = new Set<bigint>();
		for (const campaignId of campaignIds) {
			const members = membersByCampaign.get(campaignId) ?? [];
			for (const member of members) {
				if (CONFIRMED_MEMBER_STATUSES.has(member.status)) {
					confirmedSubmissionIds.add(member.submissionId);
				}
			}
		}
		if (confirmedSubmissionIds.size > 0) {
			if (dependencies.getSubmissionsByIds) {
				const loaded = await dependencies.getSubmissionsByIds([...confirmedSubmissionIds]);
				for (const sub of loaded) {
					if (sub.data.kind !== "website") continue;
					const nsPair = extractSubmissionCloudflareNsPair(sub.data.website);
					if (nsPair) nsPairsBySubmissionId.set(sub.id, nsPair);
				}
			} else {
				for (const [id, pair] of await loadCloudflareNsPairsBySubmissionId([...confirmedSubmissionIds])) {
					nsPairsBySubmissionId.set(id, pair);
				}
			}
		}
	}

	const watches: ActiveCampaignWatch[] = [];
	for (const campaignId of campaignIds) {
		const members = membersByCampaign.get(campaignId) ?? [];
		const confirmedMembers = members.filter((member) => CONFIRMED_MEMBER_STATUSES.has(member.status));
		const hasRecentConfirmed = confirmedMembers.some((member) => member.createdAt.getTime() >= since.getTime() || member.joinedAt.getTime() >= since.getTime());
		if (!hasRecentConfirmed) continue;

		const rawFingerprints = await getFingerprints(members);
		if (!rawFingerprints.length) continue;

		const reportId = await seedReportId(members, checkSeed);
		if (reportId === undefined) continue;

		const knownHosts = new Set<string>();
		const sldSet = new Set<string>();
		const nsPairSet = new Set<string>();
		const tldSet = new Set<string>();

		for (const member of members) {
			addKnownHost(knownHosts, member.site);
			addKnownHost(knownHosts, safeHostname(member.url));
		}

		for (const member of confirmedMembers) {
			const hosts = [member.site, safeHostname(member.url)];
			for (const host of hosts) {
				if (!host) continue;
				const label = extractCandidateSldLabel(host, popular);
				if (label) sldSet.add(label);
				const tld = extractObservedTld(host);
				if (tld) tldSet.add(tld);
			}
			const nsPair = nsPairsBySubmissionId.get(member.submissionId);
			if (nsPair) nsPairSet.add(nsPair);
		}

		const fingerprints: KitAssetProbeTarget[] = rawFingerprints.map((fp) => ({
			sha256: fp.sha256,
			pathname: safePathname(fp.url),
			url: fp.url,
			size: fp.size,
			...(fp.scope ? { scope: fp.scope } : {}),
		}));

		watches.push({
			campaignId,
			reportId,
			sldLabels: [...sldSet].sort(),
			cloudflareNsPairs: [...nsPairSet].sort(),
			observedTlds: [...tldSet].sort(),
			knownHosts,
			fingerprints,
			fingerprintHashes: new Set(fingerprints.map((fp) => fp.sha256)),
		});
	}

	return watches;
}

/**
 * Bounded single-attempt HTTP GET with desktop macOS Chrome headers, strict
 * deadline, and response byte cap. Returns `{ body, finalUrl }` on HTTP 2xx,
 * or `undefined` on non-2xx, network error, timeout, or size overflow.
 * Rethrows if the caller's `signal` was aborted.
 */
async function fetchBoundedBytes(
	url: string,
	options: { fetch: FetchLike; timeoutMs: number; maxBytes: number; signal?: AbortSignal },
): Promise<{ body: Buffer; finalUrl: string } | undefined> {
	throwIfAborted(options.signal);
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error(`Probe to ${url} timed out after ${options.timeoutMs}ms.`));
		}, options.timeoutMs);
	});
	const combinedSignal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;

	try {
		const result = await Promise.race([
			(async () => {
				const response = await options.fetch(url, {
					method: "GET",
					headers: browserRequestHeaders,
					redirect: "follow",
					signal: combinedSignal,
				});
				if (!response.ok) {
					void response.body?.cancel();
					return undefined;
				}
				const body = await readResponseBody(response, options.maxBytes);
				return { body, finalUrl: response.url || url };
			})(),
			timeout,
		]);
		return result;
	} catch (error) {
		if (options.signal?.aborted) throw error;
		return undefined;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Extract up to `limit` unique same-site `<script src>` and distinctive kit `<link rel="stylesheet">` URLs from an HTML page. */
function extractSameSiteScriptUrls(html: string, baseUrl: string, domain: string, alreadyProbed: ReadonlySet<string>, limit: number): string[] {
	let root: ReturnType<typeof parseHtml>;
	try {
		root = parseHtml(html);
	} catch {
		return [];
	}
	const urls: string[] = [];
	const seen = new Set<string>(alreadyProbed);
	const consider = (rawRef: string | undefined, requireDistinctiveCss: boolean) => {
		if (urls.length >= limit || !rawRef) return;
		const trimmed = rawRef.trim();
		if (!trimmed) return;
		let resolved: string;
		try {
			resolved = new URL(trimmed, baseUrl).toString();
		} catch {
			return;
		}
		const publicUrl = normalizePublicHttpUrl(resolved);
		if (!publicUrl || seen.has(publicUrl)) return;
		const host = safeHostname(publicUrl);
		if (!host || !isSameOwnedSite(host, domain) || isOwnServiceHost(host)) return;
		if (requireDistinctiveCss && !isDistinctiveKitStylesheet(publicUrl, domain)) return;
		seen.add(publicUrl);
		urls.push(publicUrl);
	};
	for (const scriptEl of root.querySelectorAll("script[src]")) {
		consider(scriptEl.getAttribute("src"), false);
	}
	for (const linkEl of root.querySelectorAll('link[rel~="stylesheet"][href]')) {
		consider(linkEl.getAttribute("href"), true);
	}
	return urls;
}

/**
 * Verify whether a candidate domain serves an exact SHA-256 match of an active
 * campaign's kit asset, and if so record the find, log an abuse event, and
 * enqueue `analyze_kit_sibling`.
 *
 * Designed to be reused by CT log tailing, NRD/CZDS diffs, and NS-pair delta.
 */
export async function verifyAndEnqueueCandidate(
	params: VerifyCandidateParams,
	dependencies: VerifyCandidateDependencies = {},
): Promise<VerifyCandidateResult> {
	const { campaign, source, signal } = params;
	throwIfAborted(signal);

	const domain = normalizeDomain(params.domain);
	if (!domain) return { status: "skipped", reason: "invalid_domain" };
	if (campaign.fingerprintHashes.size === 0) return { status: "skipped", reason: "no_fingerprints" };
	if (isOwnServiceHost(domain)) return { status: "skipped", reason: "own_service" };

	const registrable = getDomain(domain, { allowPrivateDomains: false })?.toLowerCase();
	if (campaign.knownHosts.has(domain) || (registrable && campaign.knownHosts.has(registrable))) {
		return { status: "skipped", reason: "known_host" };
	}

	const popular = await (dependencies.loadPopularDomains ?? loadPopularDomains)();
	if (isPopularSite(domain, popular)) return { status: "skipped", reason: "popular_site" };

	const candidateUrl = `https://${domain}/`;
	const site = websiteSubmissionDedupeKey(candidateUrl);
	const dedupeKey = analysisDedupeKey(site);

	const findSubmission = dependencies.findSubmissionIdByDedupeKey ?? ((key: string) => SubmissionsEntity.findIdByDedupeKey(key));
	const hasJob = dependencies.hasJob ?? ((key: string) => AbuseRepository.hasJob(key));

	if ((await findSubmission(site)) !== undefined) return { status: "skipped", reason: "existing_submission" };
	if (await hasJob(dedupeKey)) return { status: "skipped", reason: "already_queued" };

	const fetchImpl: FetchLike = dependencies.fetch ?? (globalThis.fetch as unknown as FetchLike);
	const timeoutMs = dependencies.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const maxBytes = dependencies.maxProbeBytes ?? DEFAULT_MAX_PROBE_BYTES;
	const maxFallbackScripts = dependencies.maxFallbackScripts ?? DEFAULT_MAX_FALLBACK_SCRIPTS;

	const probedUrls: string[] = [];
	const probedSet = new Set<string>();
	const matchedHashes = new Set<string>();
	let matchedVia: "direct_asset" | "html_script" | undefined;

	// 1. Direct probe of known kit asset pathnames (bypasses HTML UA cloaking).
	const uniquePathnames = [...new Set(campaign.fingerprints.map((fp) => fp.pathname).filter((pathname) => pathname && pathname !== "/"))];
	for (const pathname of uniquePathnames) {
		throwIfAborted(signal);
		const probeUrl = `https://${domain}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
		if (probedSet.has(probeUrl)) continue;
		probedSet.add(probeUrl);
		probedUrls.push(probeUrl);

		const response = await fetchBoundedBytes(probeUrl, { fetch: fetchImpl, timeoutMs, maxBytes, signal });
		if (!response) continue;
		const hash = sha256Hex(response.body);
		if (campaign.fingerprintHashes.has(hash)) {
			matchedHashes.add(hash);
			matchedVia = "direct_asset";
			break;
		}
	}

	// 2. Fallback: fetch homepage HTML and hash up to N same-site <script src> assets.
	if (!matchedVia) {
		throwIfAborted(signal);
		probedSet.add(candidateUrl);
		probedUrls.push(candidateUrl);
		const pageResponse = await fetchBoundedBytes(candidateUrl, { fetch: fetchImpl, timeoutMs, maxBytes, signal });
		if (pageResponse) {
			const scriptUrls = extractSameSiteScriptUrls(
				pageResponse.body.toString("utf8"),
				pageResponse.finalUrl,
				domain,
				probedSet,
				maxFallbackScripts,
			);
			for (const scriptUrl of scriptUrls) {
				throwIfAborted(signal);
				probedSet.add(scriptUrl);
				probedUrls.push(scriptUrl);
				const scriptResponse = await fetchBoundedBytes(scriptUrl, { fetch: fetchImpl, timeoutMs, maxBytes, signal });
				if (!scriptResponse) continue;
				const hash = sha256Hex(scriptResponse.body);
				if (campaign.fingerprintHashes.has(hash)) {
					matchedHashes.add(hash);
					matchedVia = "html_script";
					break;
				}
			}
		}
	}

	if (!matchedVia || matchedHashes.size === 0) {
		return { status: "unmatched", probedUrls };
	}

	throwIfAborted(signal);
	const hashes = [...matchedHashes];
	const now = (dependencies.now ?? (() => new Date()))();
	const recordFinds = dependencies.recordKitSiblingFinds ?? ((reportId, finds, at) => CampaignRepository.recordKitSiblingFinds(reportId, finds, at));
	const appendEvent = dependencies.appendEvent ?? ((event) => AbuseRepository.appendEvent(event));
	const enqueueJobOnce = dependencies.enqueueJobOnce ?? ((job) => AbuseRepository.enqueueJobOnce(job));

	await recordFinds(campaign.reportId, [{ site, hashes }], now);
	await appendEvent({
		reportId: campaign.reportId,
		eventType: "kit_siblings.discovered",
		data: {
			campaignId: campaign.campaignId.toString(),
			discoverySource: source,
			matchedVia,
			candidates: [domain],
			matchedHashes: hashes,
		},
	});
	await enqueueJobOnce({
		jobType: "analyze_kit_sibling",
		reportId: campaign.reportId,
		payload: { url: candidateUrl, hashes },
		dedupeKey,
		nextAttemptAt: now,
	});

	return { status: "verified", url: candidateUrl, matchedHashes: hashes, matchedVia, probedUrls };
}
