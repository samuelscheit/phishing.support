import { and, desc, eq, inArray, like, notInArray, sql } from "drizzle-orm";
import { parse } from "node-html-parser";
import { z } from "zod";

import { browserRequestHeaders } from "../../network/service_identity";
import { getDb } from "../../db";
import { ArtifactsEntity } from "../../db/entities/artifacts";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { submissions, type Submission } from "../../db/schema";
import { errorSummary } from "../../util/error_text";
import { readResponseBody } from "../../network/bounded_fetch";
import { classifyBareErrorPage } from "../../network/error_page";
import { fetchThroughPublicRedirects, PublicRedirectError, type PublicRedirectDependencies } from "../../network/public_redirects";
import { createWebsiteSubmission, rotationVisit, websiteSubmissionDedupeKey } from "../../submissions/website";
import { isVisitPending, WebsiteVisitPendingError } from "../../website/visit_queue/queue";
import { siteGroupOf } from "../../network/registered_domain";
import { websiteSite } from "../../website/info/site";
import type { WebsiteNavigationHop, WebsiteRoute, WebsiteSiteAssessment } from "../../website/types";
import { reportedSiteRoute, websiteRoutes } from "../../website/routes";
import { analyzedPage, chainHopBodyFileName, isPageHop, latestArtifactNamed } from "../../website/visit/capture_files";
import { CAMPAIGN_ACTIVE_FOR_MS, CampaignRepository } from "../../campaign/repository";
import { AbuseRepository } from "../repository";
import { abuseReportCases, abuseReports, jobs, type Job } from "../schema";
import { normalizePublicHttpUrl } from "../security/security";
import { throwIfAborted } from "../worker/shared";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../util/date_time";
import { sha256Hex } from "../../util/hash";

/**
 * A redirector is the link a campaign hands out (in its emails, its ads)
 * that sends each visitor on to the kit's current host. The operator swaps
 * that host when it is taken down; the link stays. openanonymity.chat/x/ sent
 * visitors to x-com.email, then to assistdeparments-x.com. A watch visits the
 * redirector every 30 minutes while its campaign or rotation is active, then
 * once a day once quiet, and reports each new host it leads to.
 */
export const REDIRECTOR_WATCH_INTERVAL_MS = DAY_MS;
/** Check cadence while the redirector's campaign or destination rotation is active. */
export const REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS = 30 * MINUTE_MS;
/** How long recent campaign or redirector activity keeps a watch on the 30-minute active cadence. */
export const REDIRECTOR_WATCH_ACTIVE_FOR_MS = CAMPAIGN_ACTIVE_FOR_MS;
/** How soon after a destination goes down its upstream redirector/doorway watches re-check for rotation. */
export const REDIRECTOR_WATCH_TAKEDOWN_DELAY_MS = HOUR_MS;
/** One follow-up re-check after a takedown wake in case the operator rotates a few hours later. */
export const REDIRECTOR_WATCH_TAKEDOWN_RECHECK_MS = 6 * HOUR_MS;
/** Minimum consecutive unreachable checks before a watch can expire. */
const REDIRECTOR_WATCH_MAX_MISSES = 3;
/** Consecutive unreachable duration required before a watch ends (protects 30-min polling from expiring in 90m). */
export const REDIRECTOR_WATCH_MISS_EXPIRY_MS = 3 * DAY_MS;
/** Maximum distinct upstream hops walked backwards from a confirmed destination. */
const MAX_UPSTREAM_FEEDERS = 5;
/** A redirector that leads nowhere new for this long has been abandoned. */
const REDIRECTOR_WATCH_QUIET_MS = 30 * DAY_MS;
/**
 * How often the browser visits even when the cheap check saw a known host
 * or unchanged page: a cloaker may show a plain HTTP client a decoy it
 * never changes and send browsers to the new kit.
 */
export const REDIRECTOR_WATCH_BROWSER_INTERVAL_MS = 7 * DAY_MS;
/**
 * Cooldown before running another full browser visit after consecutive
 * unproductive browser visits (no new destination found) when plain HTTP
 * returns `stays` or `unreachable`. Keeps the first check immediate, then
 * backs off 6h -> 24h -> 7d (`unreachable` caps at 24h so cloaked/Tor
 * redirectors still get a daily browser check within the 3-day miss window).
 */
export const REDIRECTOR_WATCH_BROWSER_BACKOFF_MS = [6 * HOUR_MS, DAY_MS, REDIRECTOR_WATCH_BROWSER_INTERVAL_MS] as const;
/** Shared fair-share bucket for all redirector-watch browser visits so they never fill every visit slot. */
export const REDIRECTOR_WATCH_FAIR_KEY = "source:redirector-watch";

const HTTP_REDIRECTS_PER_PAGE = 5;
/** Pages that send the visitor on by markup or script, followed one after another. */
const MAX_PAGE_REDIRECTS = 5;
const CHECK_TIMEOUT_MS = 15_000;
/** A page that only sends its visitor on is a few hundred bytes; a kit page that big holds no redirect worth reading. */
const MAX_PAGE_BYTES = 512 * 1024;

/** Kept of a page the redirector served, as evidence of how it sends visitors on. */
const MAX_EVIDENCE_PAGE_CHARACTERS = 64 * 1024;

/** The last page the redirector served on its own site: the one that sent the visitor on, or that stayed. */
type RedirectorPage = { url: string; status: number; html: string };

/** Where the cheap check of a redirector ended. */
export type RedirectorCheck = (
	/** The redirector sent the visitor to another site; `url` is the last page reached there. */
	| { kind: "destination"; url: string; urls: string[] }
	/** The redirector answered with a page of its own that sends the visitor nowhere a plain client can follow. */
	| { kind: "stays"; urls: string[] }
	/** The redirector did not answer, and sent the visitor nowhere. */
	| { kind: "unreachable"; reason: string; urls: string[] }
) & { page?: RedirectorPage };

/**
 * The page a document sends its visitor to by itself: a `<meta http-equiv="refresh">`
 * or a script that assigns a string literal to `location`. Anything computed
 * at run time is left to the browser check.
 */
export function documentRedirect(html: string, pageUrl: string): string | undefined {
	const root = parse(html, { comment: false });
	const absolute = (target: string | undefined) => {
		if (!target) return undefined;
		try {
			const url = new URL(target.trim(), pageUrl);
			return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
		} catch {
			return undefined;
		}
	};
	for (const meta of root.querySelectorAll("meta[http-equiv]")) {
		if (meta.getAttribute("http-equiv")?.trim().toLowerCase() !== "refresh") continue;
		const target = /^\s*\d*(?:\.\d+)?\s*[;,]\s*url\s*=\s*(['"]?)(.+?)\1\s*$/i.exec(meta.getAttribute("content") ?? "")?.[2];
		const url = absolute(target);
		if (url) return url;
	}
	const assignment = /\b(?:(?:window|document|top|self|parent)\s*\.\s*)?location(?:\s*\.\s*href)?\s*=\s*(['"`])([^'"`\s]+)\1|\blocation\s*\.\s*(?:replace|assign)\s*\(\s*(['"`])([^'"`\s]+)\3\s*\)/;
	const windowOpenSelf = /\b(?:(?:window|self|top|parent)\s*\.\s*)?open\s*\(\s*(['"`])([^'"`\s]+)\1\s*,\s*(['"`])_(?:self|top|parent)\3\s*\)/;
	const varRedirect = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])(https?:\/\/[^'"`\s]+)\2[\s\S]{0,240}?\b(?:(?:(?:window|document|top|self|parent)\s*\.\s*)?location(?:\s*\.\s*href)?\s*=\s*|location\s*\.\s*(?:replace|assign)\s*\(\s*)\1\b/;
	for (const script of root.querySelectorAll("script")) {
		if (script.getAttribute("src")) continue;
		const text = script.textContent;
		const direct = assignment.exec(text);
		const opened = direct ? undefined : windowOpenSelf.exec(text);
		const viaVar = direct || opened ? undefined : varRedirect.exec(text);
		const url = absolute(direct?.[2] ?? direct?.[4] ?? opened?.[2] ?? viaVar?.[3]);
		if (url) return url;
	}
	return undefined;
}

const MAX_MECHANISM_CHARS = 600;
const BOILERPLATE_SCRIPT = /wp-emoji|cdn-cgi\/challenge-platform|__CF\$cv\$params|yoast/i;

/**
 * Extract a concise verbatim snippet from an HTML page showing how it sends
 * visitors onward (meta refresh, inline redirect/obfuscated script, or a link
 * or form pointing to `nextUrl`). Used as concrete evidence in redirector and
 * doorway abuse reports.
 */
export function extractRedirectMechanism(html: string, nextUrl?: string): string | undefined {
	if (!html.trim()) return undefined;
	const root = parse(html, { comment: false });
	for (const meta of root.querySelectorAll("meta[http-equiv]")) {
		if (meta.getAttribute("http-equiv")?.trim().toLowerCase() === "refresh") {
			return meta.outerHTML.trim().slice(0, MAX_MECHANISM_CHARS);
		}
	}
	let nextHost: string | undefined;
	if (nextUrl) {
		try {
			nextHost = new URL(nextUrl).hostname.toLowerCase();
		} catch {
			nextHost = undefined;
		}
	}
	for (const script of root.querySelectorAll("script")) {
		if (script.getAttribute("src")) continue;
		const type = script.getAttribute("type")?.trim().toLowerCase();
		if (type && type !== "text/javascript" && type !== "application/javascript" && type !== "module") continue;
		const body = script.textContent.trim();
		if (!body || BOILERPLATE_SCRIPT.test(body)) continue;
		const hasSignal = /\blocation\b|\bwindow\.open\b|\batob\s*\(/i.test(body) || (nextHost ? body.toLowerCase().includes(nextHost) : false);
		if (!hasSignal) continue;
		const compact = body.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
		return compact.length <= MAX_MECHANISM_CHARS ? compact : `${compact.slice(0, MAX_MECHANISM_CHARS - 1).trimEnd()}…`;
	}
	if (nextHost) {
		for (const el of root.querySelectorAll("a[href], form[action]")) {
			const target = (el.getAttribute("href") ?? el.getAttribute("action") ?? "").toLowerCase();
			if (target.includes(nextHost)) return el.outerHTML.trim().slice(0, MAX_MECHANISM_CHARS);
		}
	}
	return undefined;
}

export type RedirectorCheckDependencies = PublicRedirectDependencies;

/**
 * Visit the redirector as a plain HTTP client would and follow it as far as
 * it goes without running scripts: HTTP redirects, then meta refreshes and
 * literal `location` assignments. Every hop must be a public host.
 */
export async function checkRedirector(url: string, dependencies: RedirectorCheckDependencies = {}): Promise<RedirectorCheck> {
	const site = websiteSite(url);
	const urls: string[] = [];
	let current = url;
	let failure: string | undefined;
	let page: RedirectorPage | undefined;
	for (let step = 0; step <= MAX_PAGE_REDIRECTS; step++) {
		let response: Response;
		try {
			const answer = await fetchThroughPublicRedirects(current, {
				...dependencies,
				subject: "redirector",
				headers: { ...browserRequestHeaders },
				maxRedirects: HTTP_REDIRECTS_PER_PAGE,
				timeoutMs: CHECK_TIMEOUT_MS,
			});
			urls.push(...answer.urls);
			response = answer.response;
		} catch (error) {
			if (error instanceof PublicRedirectError) urls.push(...error.urls);
			failure = errorSummary(error);
			break;
		}
		const type = response.headers.get("content-type") ?? "text/html";
		const isHtml = /\bhtml\b/i.test(type);
		// A plain-text or JSON answer is read only to tell a server's bare error ("404 page not found") from something else.
		const isText = !isHtml && /^\s*(?:text\/|application\/(?:[\w.+-]+\+)?json)/i.test(type);
		const body = isHtml || isText ? await readResponseBody(response, MAX_PAGE_BYTES).catch(() => undefined) : undefined;
		if (!body) await response.body?.cancel().catch(() => undefined);
		const html = isHtml ? body?.toString("utf8") : undefined;
		// Its redirect is followed under any status; without one, a bare error answer (or an empty or unreadable error answer) is no redirector at work.
		const next = html ? documentRedirect(html, urls.at(-1)!) : undefined;
		if (!next && (isHtml || isText)) {
			const read = body?.toString("utf8") ?? "";
			const headers = Object.fromEntries([...response.headers.entries()].map(([name, value]) => [name.toLowerCase(), value]));
			const bare = read.trim()
				? classifyBareErrorPage(isHtml ? { html: read, headers } : { title: "", text: read, headers }) !== undefined
				: !response.ok;
			if (bare) {
				failure = `HTTP ${response.status} at ${urls.at(-1)}`;
				break;
			}
		}
		if (html !== undefined && websiteSite(urls.at(-1)!) === site) page = { url: urls.at(-1)!, status: response.status, html: html.slice(0, MAX_EVIDENCE_PAGE_CHARACTERS) };
		if (!next || urls.includes(next)) break;
		current = next;
	}
	const away = urls.filter((reached) => websiteSite(reached) !== site);
	const evidence = page ? { page } : {};
	if (away.length) return { kind: "destination", url: away.at(-1)!, urls, ...evidence };
	return failure ? { kind: "unreachable", reason: failure, urls, ...evidence } : { kind: "stays", urls, ...evidence };
}

const watchStateSchema = z.object({
	url: z.string(),
	/** Every site the redirector has led to, the one that started the watch first. */
	sites: z.array(z.string()),
	checks: z.number().int().nonnegative(),
	misses: z.number().int().nonnegative(),
	/** When the redirector last led somewhere new, ISO 8601. */
	lastNewAt: z.string().datetime(),
	/** ISO timestamp of the first miss in the current consecutive unreachable streak. */
	firstMissAt: z.string().datetime().optional(),
	/** ISO timestamp of the most recent browser visit by this watch. */
	lastBrowserCheckAt: z.string().datetime().optional(),
	/** True when the watched URL is a visitor-step doorway page (plain HTTP will return `stays`). */
	doorway: z.boolean().optional(),
	/** SHA-256 of the doorway page's HTML on the last check; a change triggers a browser visit. */
	lastPageSha256: z.string().optional(),
	/** Force a browser visit on the next check (set when a destination is taken down). */
	forceBrowser: z.boolean().optional(),
	/** Schedule one +6h follow-up check after a takedown wake if no rotation is seen yet. */
	takedownRecheck: z.boolean().optional(),
	/** Operator-enrolled standalone watch: runs without a reportId and does not auto-expire. */
	manual: z.boolean().optional(),
	/** Optional operator note describing why this URL is watched. */
	note: z.string().optional(),
	/** Check cadence in hours (defaults to 24h). */
	intervalHours: z.number().int().min(1).max(168).optional(),
	/** ISO timestamp of the most recent completed check. */
	lastCheckedAt: z.string().datetime().optional(),
	/** Destination URL seen on the most recent check, if any. */
	lastDestination: z.string().optional(),
	/** Consecutive browser visits that found no new destination; backs off repeated browser probes. */
	unproductiveBrowserChecks: z.number().int().nonnegative().optional(),
	/** Short summary of the most recent check outcome. */
	lastOutcome: z.string().optional(),
}).refine((state) => Boolean(state.manual) || state.sites.length > 0, {
	message: "Non-manual redirector watch requires at least one known site.",
});
export type RedirectorWatchState = z.infer<typeof watchStateSchema>;

export const watchDedupeKey = (url: string) => `watch-redirector:${url}`;

export type ChainFeederRole = "redirector" | "doorway";

/**
 * Every distinct upstream site leading into `destinationUrl`, walking
 * backwards from `arrival - 1` toward the entry hop. Automatic hops get
 * `role: "redirector"`; interactive hops (`visitorStep`) get `role: "doorway"`.
 * Walking stops on a revisit boundary or a hop without `redirectTo`.
 */
export function upstreamFeederHops(hops: readonly WebsiteNavigationHop[], destinationUrl: string): Array<{ hop: WebsiteNavigationHop; role: ChainFeederRole }> {
	const destination = websiteSite(destinationUrl);
	const arrival = hops.findIndex((hop) => websiteSite(hop.url) === destination);
	if (arrival <= 0) return [];
	const seenSites = new Set<string>([destination]);
	const feeders: Array<{ hop: WebsiteNavigationHop; role: ChainFeederRole }> = [];
	for (let index = arrival - 1; index >= 0 && feeders.length < MAX_UPSTREAM_FEEDERS; index--) {
		const hop = hops[index]!;
		if (hop.revisit || !hop.redirectTo) break;
		const site = websiteSite(hop.url);
		if (seenSites.has(site)) continue;
		seenSites.add(site);
		feeders.push({ hop, role: hop.visitorStep ? "doorway" : "redirector" });
	}
	return feeders;
}

/**
 * The immediate automatic redirector a confirmed page was reached through in
 * its case's chain: the hop just before the chain first arrives on the page's
 * site, when that hop sent the visitor on by itself (an HTTP redirect, a
 * refresh, a script).
 */
export function redirectorHop(hops: readonly WebsiteNavigationHop[], destinationUrl: string): WebsiteNavigationHop | undefined {
	const destination = websiteSite(destinationUrl);
	const arrival = hops.findIndex((hop) => websiteSite(hop.url) === destination);
	const hop = arrival > 0 ? hops[arrival - 1] : undefined;
	if (!hop?.redirectTo || hop.visitorStep || hop.revisit) return undefined;
	return hop;
}

/** An upstream redirector or doorway a confirmed page was reached through, with the case whose chain recorded it. */
export type RedirectorOf = {
	url: string;
	destinationUrl: string;
	/** Whether the hop forwarded automatically (`redirector`) or required a visitor click/action (`doorway`). */
	role?: ChainFeederRole;
	/** Route and hop index within the case's recorded capture, for reading saved hop HTML. */
	route?: number;
	hopIndex?: number;
	redirectTo?: string;
	/** The case whose chain went through the feeder to the confirmed page. */
	recorded: { caseId: bigint; createdAt: Date; hops: WebsiteNavigationHop[] };
	/** The feeder's site is a reportable site of the same chain, reported in its own right. */
	reportedInCase: boolean;
	/** The verdict of the confirmed page's site, which every hop of that site shares. */
	destinationAssessment?: WebsiteSiteAssessment;
};

/**
 * Every upstream feeder (automatic redirectors and interactive doorway
 * candidates) leading into a case's confirmed page, ordered from nearest
 * (`arrival - 1`) to earliest (entry site).
 */
export async function chainFeedersOf(submissionId: bigint, pageUrl: string): Promise<RedirectorOf[]> {
	const submission = await SubmissionsEntity.get(submissionId);
	if (submission?.data.kind !== "website") return [];
	const website = submission.data.website;
	// The route that reached the confirmed page: a rotating link's other routes passed other redirectors.
	const routes = websiteRoutes(website);
	const matchedIndex = reportedSiteRoute(website, websiteSite(pageUrl))?.route ?? routes.findIndex((walked) => walked.hops.some((hop) => hop.url === pageUrl));
	const routeIndex = matchedIndex >= 0 && routes[matchedIndex] ? matchedIndex : (website.analyzedRoute ?? 0);
	const route = routes[routeIndex];
	const { hops = [], siteAssessments = [] } = route ?? {};
	const assessmentOf = (site: string) => siteAssessments.find((assessment) => hops.some((other) => other.index === assessment.hopIndex && websiteSite(other.url) === site));
	const destinationAssessment = assessmentOf(websiteSite(pageUrl));
	const results: RedirectorOf[] = [];
	for (const { hop, role } of upstreamFeederHops(hops, pageUrl)) {
		const url = normalizePublicHttpUrl(hop.url);
		if (!url) continue;
		const feederVerdict = assessmentOf(websiteSite(hop.url));
		results.push({
			url,
			destinationUrl: pageUrl,
			role,
			route: routeIndex,
			hopIndex: hop.index,
			...(hop.redirectTo ? { redirectTo: hop.redirectTo } : {}),
			recorded: { caseId: submission.id, createdAt: submission.createdAt, hops },
			reportedInCase: Boolean(feederVerdict && isReportableAssessment(feederVerdict)),
			...(destinationAssessment ? { destinationAssessment } : {}),
		});
	}
	return results;
}

/** The immediate automatic redirector a case's confirmed page was reached through, from the case's own chain. */
export async function redirectorOf(submissionId: bigint, pageUrl: string): Promise<RedirectorOf | undefined> {
	const [nearest] = await chainFeedersOf(submissionId, pageUrl);
	return nearest?.role === "redirector" ? nearest : undefined;
}

const isReportableAssessment = (assessment: WebsiteSiteAssessment) => assessment.finding === "phishing" || assessment.finding === "malware";

/**
 * Where a redirector's case led: its verdict page when that is on another
 * site (the kit it found), else the first page its analyzed route showed on
 * another site, else where that route ended.
 */
export function chainDestination(website: { routes?: WebsiteRoute[]; analyzedRoute?: number }, redirectorUrl: string): string | undefined {
	const site = websiteSite(redirectorUrl);
	const away = (hop: WebsiteNavigationHop) => websiteSite(hop.url) !== site;
	const hops = websiteRoutes(website)[website.analyzedRoute ?? 0]?.hops ?? [];
	const analyzed = analyzedPage(website)?.hop;
	return (analyzed && away(analyzed) ? analyzed : hops.find((hop) => isPageHop(hop) && away(hop)) ?? hops.filter(away).at(-1))?.url;
}

/** Every site the watch of the redirector at `url` has seen it lead to; none when it was never watched. */
async function watchedSites(url: string): Promise<string[]> {
	const db = await getDb();
	const latest = db.select({ payload: jobs.payload }).from(jobs)
		.where(and(eq(jobs.jobType, "watch_redirector"), eq(jobs.dedupeKey, watchDedupeKey(url))))
		.orderBy(desc(jobs.createdAt))
		.limit(1)
		.get();
	const parsed = watchStateSchema.safeParse(latest?.payload);
	return parsed.success ? parsed.data.sites : [];
}

/**
 * The site a redirector leads to now when its finished case went elsewhere:
 * a short link's owner points it at a new host once the old one is reported
 * (production case 391693791649599531: cleaner.s.gy/pro led to
 * mac-cleaner.pro, the next day to cleanmymacos.net), and a reporter
 * submitting the link again means that new host, whose rotation case the
 * watch may already have opened. Undefined when the case is still visiting,
 * never left the redirector's site, or the redirector leads where the case
 * went or to a site its watch saw without keeping a case for it (a decoy).
 */
/**
 * Canonical site group of a site name or URL: collapses wildcard subdomains of
 * the same registrable domain (e.g. `s1.rbxmulti.pw` and `s2.rbxmulti.pw` ->
 * `rbxmulti.pw`) while keeping distinct platform tenants (`a.pages.dev` vs
 * `b.pages.dev`) separate.
 */
function watchSiteGroup(siteOrUrl: string): string {
	try {
		return siteGroupOf(siteOrUrl.includes("://") ? siteOrUrl : `https://${siteOrUrl}/`).key;
	} catch {
		return siteOrUrl.toLowerCase();
	}
}

export async function redirectorRotation(
	existing: Submission,
	url: string,
	dependencies: Pick<RedirectorWatchDependencies, "checkRedirector"> = {},
): Promise<string | undefined> {
	if (existing.data.kind !== "website" || isVisitPending(existing.status)) return undefined;
	const { website } = existing.data;
	if (!chainDestination(website, website.url)) return undefined;
	const chain = checkedSites(await (dependencies.checkRedirector ?? checkRedirector)(url, {}), url);
	for (const site of chain) {
		const group = watchSiteGroup(site);
		if (await SubmissionsEntity.findIdByDedupeKey(websiteSubmissionDedupeKey(url, rotationVisit(group))) !== undefined) return group;
		if (group !== site && await SubmissionsEntity.findIdByDedupeKey(websiteSubmissionDedupeKey(url, rotationVisit(site))) !== undefined) return site;
	}
	const reached = websiteRoutes(website).flatMap((route) => route.hops.map((hop) => websiteSite(hop.url)));
	const watched = await Promise.all([...new Set([url, website.url])].map(watchedSites));
	const knownGroups = new Set([...reached, ...watched.flat()].map(watchSiteGroup));
	const rotated = chain.find((site) => !knownGroups.has(watchSiteGroup(site)));
	return rotated ? watchSiteGroup(rotated) : undefined;
}

/**
 * The sites a cheap check's chain went through off the redirector's own, in
 * order: the host the redirector itself sends visitors to first, then where
 * that host sends a plain client on. A kit sends such clients on to a decoy
 * (cleanmymacos.net to the real nektony.com download), so the chain's end
 * alone would hide the new host behind a decoy already seen.
 */
export function checkedSites(check: RedirectorCheck, redirectorUrl: string): string[] {
	if (check.kind !== "destination") return [];
	const own = websiteSite(redirectorUrl);
	return [...new Set([...check.urls, check.url].map(websiteSite))].filter((site) => site !== own);
}

const isRecentDestination = (lastNewAt: string, now: Date) =>
	now.getTime() - Date.parse(lastNewAt) < REDIRECTOR_WATCH_ACTIVE_FOR_MS;

function watchIntervalMs(state: RedirectorWatchState, active: boolean): number {
	if (state.manual || state.intervalHours) {
		return (state.intervalHours ?? Math.round(REDIRECTOR_WATCH_INTERVAL_MS / HOUR_MS)) * HOUR_MS;
	}
	return active ? REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS : REDIRECTOR_WATCH_INTERVAL_MS;
}

async function isWatchActive(reportId: bigint | null | undefined, lastNewAt: string, now: Date): Promise<boolean> {
	if (isRecentDestination(lastNewAt, now)) return true;
	if (!reportId) return false;
	const since = new Date(now.getTime() - REDIRECTOR_WATCH_ACTIVE_FOR_MS);
	return (await CampaignRepository.activeCampaignReportIds([reportId], since)).has(reportId);
}

/** Enqueue a watch on one redirector or confirmed doorway URL for `reportId`. */
export async function enqueueFeederWatch(params: {
	reportId: bigint;
	url: string;
	destinationUrl: string;
	doorway?: boolean;
	pageSha256?: string;
	now?: Date;
}): Promise<void> {
	const now = params.now ?? new Date();
	const state: RedirectorWatchState = {
		url: params.url,
		sites: [websiteSite(params.destinationUrl)],
		checks: 0,
		misses: 0,
		lastNewAt: now.toISOString(),
		lastBrowserCheckAt: now.toISOString(),
		...(params.doorway ? { doorway: true } : {}),
		...(params.pageSha256 ? { lastPageSha256: params.pageSha256 } : {}),
	};
	await AbuseRepository.enqueueJob({
		jobType: "watch_redirector",
		reportId: params.reportId,
		payload: state,
		dedupeKey: watchDedupeKey(params.url),
		nextAttemptAt: new Date(now.getTime() + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS),
	});
}

/**
 * Start watching the redirector a confirmed page was reached through.
 * One watch runs per redirector URL; a report for a host the watch itself
 * found finds that watch still running and adds nothing.
 */
export async function enqueueRedirectorWatch(reportId: bigint, submissionId: bigint, pageUrl: string, now = new Date()): Promise<void> {
	const redirector = await redirectorOf(submissionId, pageUrl);
	if (!redirector) return;
	await enqueueFeederWatch({ reportId, url: redirector.url, destinationUrl: redirector.destinationUrl, now });
}

/**
 * Bring every queued redirector/doorway watch for `reportId` forward when the
 * reported destination is taken down — the exact moment operators rotate to a
 * new host. Forces a browser visit on the woken check and schedules one +6h
 * follow-up if the operator has not rotated yet.
 */
export async function wakeRedirectorWatchesForReport(
	reportId: bigint,
	now = new Date(),
	options: { delayMs?: number } = {},
): Promise<number> {
	const by = new Date(now.getTime() + (options.delayMs ?? REDIRECTOR_WATCH_TAKEDOWN_DELAY_MS));
	return AbuseRepository.advanceQueuedJobsForReport(reportId, "watch_redirector", by, (payload) => ({
		...payload,
		forceBrowser: true,
		takedownRecheck: true,
	}));
}

/** What a browser visit of the redirector found, read back from the case it opened. */
/** What a browser visit of the redirector found; `bareError` when it ended on the redirector's own bare not-found or server error page. */
type RedirectorVisit = { submissionId: bigint; status: string; destination?: string; bareError?: "not_found" | "server_error" };

export type RedirectorWatchDependencies = {
	checkRedirector?: (url: string, dependencies: RedirectorCheckDependencies) => Promise<RedirectorCheck>;
	now?: () => Date;
};

const WATCH_SOURCE_PREFIX = "redirector-watch:";
const WATCH_DEDUPE_JOB_PATTERN = /#watch-(\d+)$/;

/** The case this check's browser visit opened: one per check (`visit: watch-<job>`). */
const redirectorVisitKey = (job: Job, state: RedirectorWatchState) => websiteSubmissionDedupeKey(state.url, `watch-${job.id.toString()}`);

/**
 * The redirector's case for its rotation to `site`: the one this watch opens
 * when its cheap check sees the new site, or a reporter's submission of the
 * redirector already opened (`redirectorRotation`).
 */
const rotationVisitKey = (state: RedirectorWatchState, site: string) => websiteSubmissionDedupeKey(state.url, rotationVisit(site));

/** Whether a failed website visit still has an automatic retry scheduled (e.g. browser outage). */
const hasPendingAutoRetry = (submission: Submission | undefined): boolean =>
	submission?.status === "failed" && submission.data.kind === "website" && Boolean(submission.data.website.autoRetry);

/** Whether `submissionId` joined an existing abuse report (`abuse_report_cases`). */
async function hasJoinedReport(submissionId: bigint): Promise<boolean> {
	const db = await getDb();
	return Boolean(
		db.select({ id: abuseReportCases.id })
			.from(abuseReportCases)
			.where(eq(abuseReportCases.submissionId, submissionId))
			.limit(1)
			.get(),
	);
}

/**
 * Remove a redirector-watch probe submission that found no new reported
 * destination, owns no abuse reports of its own, and has no active joined-case
 * investigation waiting on its evidence. The watch's own
 * `redirector_watch.checked` event keeps the audit trail while the public
 * submission list and status counts stay free of failed, empty, or
 * same-destination watch probes.
 */
async function discardUnproductiveWatchSubmission(submissionId: bigint): Promise<boolean> {
	const db = await getDb();
	return db.transaction((tx) => {
		// A rotation case a reporter opened is theirs, whatever it found.
		const opened = tx.select({ source: submissions.source }).from(submissions).where(eq(submissions.id, submissionId)).get();
		if (!opened?.source?.startsWith(WATCH_SOURCE_PREFIX)) return false;
		const ownsReport = tx
			.select({ id: abuseReports.id })
			.from(abuseReports)
			.where(eq(abuseReports.submissionId, submissionId))
			.limit(1)
			.get();
		if (ownsReport) return false;
		const idText = submissionId.toString();
		const activeJoinedInvestigation = tx
			.select({ id: jobs.id })
			.from(jobs)
			.where(and(
				eq(jobs.jobType, "investigate_joined_case"),
				inArray(jobs.status, ["queued", "running", "unknown_external_state"]),
				sql`json_extract(${jobs.payload}, '$.submissionId') = ${idText}`,
			))
			.limit(1)
			.get();
		if (activeJoinedInvestigation) return false;
		tx.delete(jobs)
			.where(and(
				eq(jobs.status, "queued"),
				inArray(jobs.jobType, ["visit_website", "link_campaign", "probe_collected_host"]),
				sql`json_extract(${jobs.payload}, '$.submissionId') = ${idText}`,
			))
			.run();
		return tx.delete(submissions).where(eq(submissions.id, submissionId)).returning({ id: submissions.id }).get() !== undefined;
	}, { behavior: "immediate" });
}

/**
 * Remove finished `redirector-watch:*` probe submissions left over from checks
 * that failed, found nothing, or only re-visited the parent report's already
 * known site without filing any report of their own. Active visits, checks
 * whose watch job has not finished reading them, operator-retracted cases, and
 * confirmed rotations to a new site are left untouched. Idempotent.
 */
export async function cleanupUnproductiveWatchSubmissions(): Promise<number> {
	const db = await getDb();
	const candidates = db
		.select()
		.from(submissions)
		.where(and(
			eq(submissions.kind, "website"),
			like(submissions.source, `${WATCH_SOURCE_PREFIX}%`),
			notInArray(submissions.status, ["queued", "running", "retracted"]),
		))
		.all();
	if (!candidates.length) return 0;

	const activeWatchJobs = new Set(
		db
			.select({ id: jobs.id })
			.from(jobs)
			.where(and(eq(jobs.jobType, "watch_redirector"), inArray(jobs.status, ["queued", "running", "unknown_external_state"])))
			.all()
			.map((row) => row.id),
	);

	const reportSitesCache = new Map<bigint, Set<string>>();
	const knownSitesOf = async (sourceReportId: bigint): Promise<Set<string>> => {
		let known = reportSitesCache.get(sourceReportId);
		if (known) return known;
		known = new Set<string>();
		for (const target of await AbuseRepository.listTargets(sourceReportId)) {
			const url = target.observedUrls[0] ?? `https://${target.normalizedTarget}/`;
			try {
				known.add(websiteSite(url));
			} catch {
				known.add(target.normalizedTarget.toLowerCase());
			}
		}
		reportSitesCache.set(sourceReportId, known);
		return known;
	};

	let removed = 0;
	for (const candidate of candidates) {
		if (candidate.data.kind !== "website") continue;
		if (hasPendingAutoRetry(candidate)) continue;
		const watchJobMatch = WATCH_DEDUPE_JOB_PATTERN.exec(candidate.dedupeKey);
		if (watchJobMatch && activeWatchJobs.has(BigInt(watchJobMatch[1]!))) continue;

		if (candidate.status === "reported") {
			const sourceIdText = candidate.source?.slice(WATCH_SOURCE_PREFIX.length);
			if (!sourceIdText || !/^\d+$/.test(sourceIdText)) continue;
			const knownSites = await knownSitesOf(BigInt(sourceIdText));
			const knownGroups = new Set([...knownSites].map(watchSiteGroup));
			const destUrl = chainDestination(candidate.data.website, candidate.data.website.url);
			const destSite = destUrl ? websiteSite(destUrl) : undefined;
			// Keep confirmed rotations to a new destination site group, and keep
			// confirmed joined cases on a distinct host (they may carry registrar
			// host evidence or exfiltration investigation results).
			if (destSite && (!knownGroups.size || !knownGroups.has(watchSiteGroup(destSite)))) continue;
			if (destSite && !knownSites.has(destSite) && await hasJoinedReport(candidate.id)) continue;
		}

		if (await discardUnproductiveWatchSubmission(candidate.id)) removed++;
	}
	return removed;
}

/**
 * What this check's visit found, read back from its case. The visit runs in
 * the visit queue; until it is done the check waits (`WebsiteVisitPendingError`)
 * without holding a worker slot, and runs again to read it.
 */
async function readRedirectorVisit(submissionId: bigint, state: RedirectorWatchState): Promise<RedirectorVisit> {
	const visited = await SubmissionsEntity.get(submissionId);
	if (isVisitPending(visited?.status) || hasPendingAutoRetry(visited)) throw new WebsiteVisitPendingError(submissionId);
	const website = visited?.data.kind === "website" ? visited.data.website : undefined;
	const destination = website ? chainDestination(website, state.url) : undefined;
	const bareError = website && !destination ? await capturedBareError(submissionId, website, state.url) : undefined;
	return { submissionId, status: visited?.status ?? "missing", ...(destination ? { destination } : {}), ...(bareError ? { bareError } : {}) };
}

/**
 * Whether the page the browser ended on at the redirector's own site is a
 * server's bare not-found or error page, by its raw body: a dead redirector,
 * not one answering.
 */
async function capturedBareError(submissionId: bigint, website: { routes?: WebsiteRoute[]; analyzedRoute?: number }, redirectorUrl: string): Promise<RedirectorVisit["bareError"]> {
	const route = website.analyzedRoute ?? 0;
	const page = websiteRoutes(website)[route]?.hops.findLast((hop) => hop.contentCaptured && hop.bodyCaptured && websiteSite(hop.url) === websiteSite(redirectorUrl));
	if (!page) return undefined;
	const meta = latestArtifactNamed(await ArtifactsEntity.listForSubmission(submissionId), chainHopBodyFileName(route, page.index));
	const artifact = meta ? await ArtifactsEntity.get(BigInt(meta.id)) : undefined;
	if (!artifact) return undefined;
	const bare = classifyBareErrorPage({ html: Buffer.from(artifact.blob).toString("utf8") });
	return bare === "not_found" || bare === "server_error" ? bare : undefined;
}

/**
 * Visit the redirector in the browser as a new case, dated by this check: the
 * site's earlier cases stay as they were. The full analysis runs, cloaking
 * routes and verification gates included; the case follows the redirector's
 * chain to wherever it leads and reports each reportable site of it. All watch
 * visits share one fair-share bucket (`REDIRECTOR_WATCH_FAIR_KEY`) so they
 * never starve user-submitted visits.
 */
async function visitRedirector(job: Job, state: RedirectorWatchState, visit: string): Promise<RedirectorVisit> {
	const report = job.reportId ? await AbuseRepository.getReport(job.reportId) : undefined;
	const { id } = await createWebsiteSubmission({
		url: state.url,
		source: job.reportId ? `redirector-watch:${job.reportId.toString()}` : "redirector-watch:manual",
		visit,
		reporterIp: report?.requesterIp ?? undefined,
		reporterCountry: report?.requesterCountry ?? undefined,
		reporterHeaders: report?.requesterHeaders ?? undefined,
		fairKey: REDIRECTOR_WATCH_FAIR_KEY,
	});
	return readRedirectorVisit(id, state);
}

function browserCooldownMs(checkKind: RedirectorCheck["kind"], unproductiveBrowserChecks: number): number {
	if (unproductiveBrowserChecks <= 0 || checkKind === "destination") return 0;
	const maxIndex = checkKind === "unreachable" ? 1 : REDIRECTOR_WATCH_BROWSER_BACKOFF_MS.length - 1;
	return REDIRECTOR_WATCH_BROWSER_BACKOFF_MS[Math.min(unproductiveBrowserChecks - 1, maxIndex)]!;
}

/**
 * One check of a watched redirector. The cheap check runs first; the browser
 * visits when it saw a new host, could not follow the redirector, or could not
 * reach it (a cloaker may refuse the server's own address), and once every
 * seven days regardless. The watch queues its next check (30 minutes while its
 * campaign or rotation is active, 24 hours once quiet), or ends after three
 * days and at least three checks on which nothing reached the redirector, or
 * thirty days without a new host (manual watches keep running until removed).
 */
export async function watchRedirector(
	params: { job: Job; signal?: AbortSignal },
	dependencies: RedirectorWatchDependencies = {},
): Promise<void> {
	const { job, signal } = params;
	const parsed = watchStateSchema.safeParse(job.payload);
	if (!parsed.success || (!job.reportId && !parsed.data.manual)) throw new Error("Redirector watch job has an invalid state.");
	const state = parsed.data;
	const now = (dependencies.now ?? (() => new Date()))();
	const checks = state.checks + 1;

	const check = await (dependencies.checkRedirector ?? checkRedirector)(state.url, { signal });
	throwIfAborted(signal);
	const chainSites = checkedSites(check, state.url);
	const checkedSite = check.kind === "destination" ? websiteSite(check.url) : undefined;
	const knownGroups = new Set(state.sites.map(watchSiteGroup));
	// The first site of the chain whose site group the watch has not seen: the
	// redirector's new host, ahead of any decoy it sends a plain client on to,
	// while ignoring subdomain churn within an already-known destination domain.
	const newSite = chainSites.find((site) => !knownGroups.has(watchSiteGroup(site)));
	const newSiteGroup = newSite ? watchSiteGroup(newSite) : undefined;
	const pageSha256 = check.page?.html ? sha256Hex(check.page.html) : undefined;
	const pageUnchanged = Boolean(
		check.kind === "stays"
		&& pageSha256
		&& state.lastPageSha256 === pageSha256,
	);
	const lastBrowserAnchor = state.lastBrowserCheckAt ?? state.lastNewAt;
	const periodicBrowserDue = now.getTime() - Date.parse(lastBrowserAnchor) >= REDIRECTOR_WATCH_BROWSER_INTERVAL_MS;
	const unproductiveCount = state.unproductiveBrowserChecks ?? 0;
	const cooldownMs = browserCooldownMs(check.kind, unproductiveCount);
	const browserInCooldown = cooldownMs > 0
		&& state.lastBrowserCheckAt !== undefined
		&& now.getTime() - Date.parse(state.lastBrowserCheckAt) < cooldownMs;
	const skipBrowser = !state.forceBrowser
		&& !periodicBrowserDue
		&& ((check.kind === "destination" && !newSite) || pageUnchanged || browserInCooldown);
	// A new destination site group the cheap check sees has one case, whether this watch or a reporter's submission opens it.
	const rotation = newSiteGroup ? rotationVisit(newSiteGroup) : undefined;
	// A check that already opened its visit (it waited for it) reads that visit, whatever the cheap check says now.
	const opened = await SubmissionsEntity.findIdByDedupeKey(redirectorVisitKey(job, state))
		?? (newSiteGroup ? await SubmissionsEntity.findIdByDedupeKey(rotationVisitKey(state, newSiteGroup)) : undefined)
		?? (newSite && newSite !== newSiteGroup ? await SubmissionsEntity.findIdByDedupeKey(rotationVisitKey(state, newSite)) : undefined);
	const visit = opened !== undefined
		? await readRedirectorVisit(opened, state)
		: skipBrowser
			? undefined
			: await visitRedirector(job, state, rotation ?? `watch-${job.id.toString()}`);
	throwIfAborted(signal);

	const reached = [...chainSites, ...(visit?.destination ? [websiteSite(visit.destination)] : [])];
	const unseenSites = [...new Set(reached.filter((site) => !state.sites.includes(site)))];
	const foundNewGroup = unseenSites.some((site) => !knownGroups.has(watchSiteGroup(site)));
	// Only treat a check as having found a new destination when at least one
	// reached host belongs to an unseen site group (prevents subdomain rotation
	// on an already-known domain from resetting browser backoff / active cadence).
	const found = foundNewGroup ? unseenSites : [];
	// The browser reaching the redirector at all (its own page, a decoy) is an answer; its server's bare not-found or error page is none.
	const answered = check.kind !== "unreachable" || (visit !== undefined && visit.status !== "failed" && !visit.bareError);
	const misses = answered ? 0 : state.misses + 1;
	const firstMissAt = answered
		? undefined
		: state.firstMissAt ?? (state.misses === 0 ? now.toISOString() : (state.lastCheckedAt ?? now.toISOString()));
	const lastBrowserCheckAt = visit !== undefined ? now.toISOString() : state.lastBrowserCheckAt;
	const scheduleFollowUp = Boolean(state.takedownRecheck && found.length === 0 && answered);
	const lastDestination = visit?.destination ?? (check.kind === "destination" ? check.url : undefined);
	const lastOutcome = found.length
		? `new destination: ${found.join(", ")}`
		: check.kind === "destination"
			? `known destination (${checkedSite})`
			: check.kind === "unreachable"
				? answered
					? `browser answered (${visit?.status ?? "ok"})`
					: `unreachable (${check.reason})`
				: visit
					? `stayed (${visit.status})`
					: "unchanged";
	const nextUnproductiveBrowserChecks = found.length > 0
		? 0
		: visit !== undefined
			? unproductiveCount + 1
			: unproductiveCount;
	const next: RedirectorWatchState = {
		url: state.url,
		sites: [...state.sites, ...found],
		checks,
		misses,
		lastNewAt: found.length ? now.toISOString() : state.lastNewAt,
		...(firstMissAt ? { firstMissAt } : {}),
		...(lastBrowserCheckAt ? { lastBrowserCheckAt } : {}),
		...(nextUnproductiveBrowserChecks > 0 ? { unproductiveBrowserChecks: nextUnproductiveBrowserChecks } : {}),
		...(state.doorway ? { doorway: true } : {}),
		...(state.manual ? { manual: true } : {}),
		...(state.note ? { note: state.note } : {}),
		...(state.intervalHours ? { intervalHours: state.intervalHours } : {}),
		...(pageSha256 ? { lastPageSha256: pageSha256 } : state.lastPageSha256 ? { lastPageSha256: state.lastPageSha256 } : {}),
		...(scheduleFollowUp && state.doorway ? { forceBrowser: true } : {}),
		lastCheckedAt: now.toISOString(),
		...(lastDestination ? { lastDestination } : state.lastDestination ? { lastDestination: state.lastDestination } : {}),
		lastOutcome,
	};
	const missDurationExpired = firstMissAt !== undefined
		&& now.getTime() - Date.parse(firstMissAt) >= REDIRECTOR_WATCH_MISS_EXPIRY_MS;
	const ended = state.manual
		? undefined
		: next.misses >= REDIRECTOR_WATCH_MAX_MISSES && missDurationExpired
			? `nothing reached the redirector for ${Math.round(REDIRECTOR_WATCH_MISS_EXPIRY_MS / DAY_MS)} days (${next.misses} checks in a row)`
			: now.getTime() - Date.parse(next.lastNewAt) >= REDIRECTOR_WATCH_QUIET_MS
				? `the redirector led nowhere new in ${Math.round(REDIRECTOR_WATCH_QUIET_MS / DAY_MS)} days`
				: undefined;

	if (job.reportId) {
		await AbuseRepository.appendEvent({
			reportId: job.reportId,
			jobId: job.id,
			eventType: "redirector_watch.checked",
			data: {
				url: state.url,
				check: check.kind === "destination" ? { kind: check.kind, url: check.url } : check.kind === "unreachable" ? { kind: check.kind, reason: check.reason } : { kind: check.kind },
				...(visit ? { visit: { submissionId: visit.submissionId.toString(), status: visit.status, ...(visit.destination ? { destination: visit.destination } : {}), ...(visit.bareError ? { bareError: visit.bareError } : {}) } } : {}),
				newSites: found,
				checks,
				...(ended ? { ended } : {}),
			},
		});
	}
	if (!ended) {
		const active = state.manual || state.intervalHours
			? false
			: await isWatchActive(job.reportId, next.lastNewAt, now);
		const intervalMs = watchIntervalMs(state, active);
		const nextDelay = scheduleFollowUp ? REDIRECTOR_WATCH_TAKEDOWN_RECHECK_MS : intervalMs;
		await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			...(job.reportId ? { reportId: job.reportId } : {}),
			payload: next,
			dedupeKey: watchDedupeKey(state.url),
			nextAttemptAt: new Date(now.getTime() + nextDelay),
			successorOf: job.id,
		});
	}
	if (visit) {
		const visitSite = visit.destination ? websiteSite(visit.destination) : undefined;
		const confirmedNewHostJoined = visit.status === "reported"
			&& Boolean(visitSite && !state.sites.includes(visitSite))
			&& await hasJoinedReport(visit.submissionId);
		const keepVisit = (visit.status === "reported" && Boolean(visitSite && !knownGroups.has(watchSiteGroup(visitSite))))
			|| confirmedNewHostJoined;
		if (!keepVisit) await discardUnproductiveWatchSubmission(visit.submissionId);
	}
}

export type RedirectorWatchListItem = {
	id: string;
	status: "queued" | "running" | "failed";
	reportId: string | null;
	url: string;
	sites: string[];
	checks: number;
	misses: number;
	manual: boolean;
	doorway: boolean;
	note: string | null;
	intervalHours: number;
	intervalMinutes: number;
	lastNewAt: string;
	lastCheckedAt: string | null;
	lastDestination: string | null;
	lastOutcome: string | null;
	nextAttemptAt: string;
	createdAt: string;
	lastError: string | null;
};

/**
 * Re-queue redirector watches that failed because a probe visit timed out
 * waiting (>24 h) and have no active replacement, so a temporary queue stall
 * does not silently kill a watch forever.
 */
export async function ensureRedirectorWatches(now = new Date()): Promise<number> {
	const db = await getDb();
	const activeKeys = new Set(
		db.select({ dedupeKey: jobs.dedupeKey })
			.from(jobs)
			.where(and(eq(jobs.jobType, "watch_redirector"), inArray(jobs.status, ["queued", "running"])))
			.all()
			.map((row) => row.dedupeKey)
			.filter((key): key is string => Boolean(key)),
	);
	const failed = db.select()
		.from(jobs)
		.where(and(eq(jobs.jobType, "watch_redirector"), eq(jobs.status, "failed")))
		.orderBy(desc(jobs.createdAt))
		.all();
	let recovered = 0;
	for (const job of failed) {
		if (!job.dedupeKey || activeKeys.has(job.dedupeKey)) continue;
		if (!job.lastError || !/has not finished yet/i.test(job.lastError)) continue;
		const parsed = watchStateSchema.safeParse(job.payload);
		if (!parsed.success) continue;
		const state = parsed.data;
		if (!state.manual && now.getTime() - Date.parse(state.lastNewAt) >= REDIRECTOR_WATCH_QUIET_MS) continue;
		const stuck = await SubmissionsEntity.findIdByDedupeKey(redirectorVisitKey(job, state));
		if (stuck !== undefined) await discardUnproductiveWatchSubmission(stuck);
		await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			...(job.reportId ? { reportId: job.reportId } : {}),
			payload: { ...state, forceBrowser: true },
			dedupeKey: job.dedupeKey,
			nextAttemptAt: new Date(now.getTime() + 5 * 60_000),
		});
		activeKeys.add(job.dedupeKey);
		recovered++;
	}
	return recovered;
}

/** List all active (`queued` / `running`) and unrecovered `failed` redirector watches for the operator subpage. */
export async function listRedirectorWatches(now = new Date()): Promise<RedirectorWatchListItem[]> {
	const db = await getDb();
	const rows = db.select()
		.from(jobs)
		.where(and(eq(jobs.jobType, "watch_redirector"), inArray(jobs.status, ["queued", "running", "failed"])))
		.orderBy(desc(jobs.createdAt))
		.all();
	const activeKeys = new Set(
		rows.filter((row) => row.status === "queued" || row.status === "running").map((row) => row.dedupeKey).filter((k): k is string => Boolean(k)),
	);
	const seenFailed = new Set<string>();
	const valid: Array<{ row: typeof rows[number]; state: RedirectorWatchState }> = [];
	const campaignCheckReportIds: bigint[] = [];
	for (const row of rows) {
		if (row.status === "failed") {
			if (!row.dedupeKey || activeKeys.has(row.dedupeKey) || seenFailed.has(row.dedupeKey)) continue;
			seenFailed.add(row.dedupeKey);
		}
		const parsed = watchStateSchema.safeParse(row.payload);
		if (!parsed.success) continue;
		const state = parsed.data;
		valid.push({ row, state });
		if (!state.manual && !state.intervalHours && row.reportId && !isRecentDestination(state.lastNewAt, now)) {
			campaignCheckReportIds.push(row.reportId);
		}
	}
	const activeCampaignReports = campaignCheckReportIds.length
		? await CampaignRepository.activeCampaignReportIds(
			campaignCheckReportIds,
			new Date(now.getTime() - REDIRECTOR_WATCH_ACTIVE_FOR_MS),
		)
		: new Set<bigint>();
	const items: RedirectorWatchListItem[] = [];
	for (const { row, state } of valid) {
		const active = !state.manual
			&& !state.intervalHours
			&& (isRecentDestination(state.lastNewAt, now) || Boolean(row.reportId && activeCampaignReports.has(row.reportId)));
		const intervalMs = watchIntervalMs(state, active);
		items.push({
			id: row.id.toString(),
			status: row.status as "queued" | "running" | "failed",
			reportId: row.reportId ? row.reportId.toString() : null,
			url: state.url,
			sites: state.sites,
			checks: state.checks,
			misses: state.misses,
			manual: Boolean(state.manual),
			doorway: Boolean(state.doorway),
			note: state.note ?? null,
			intervalHours: intervalMs / HOUR_MS,
			intervalMinutes: Math.round(intervalMs / MINUTE_MS),
			lastNewAt: state.lastNewAt,
			lastCheckedAt: state.lastCheckedAt ?? null,
			lastDestination: state.lastDestination ?? null,
			lastOutcome: state.lastOutcome ?? null,
			nextAttemptAt: row.nextAttemptAt.toISOString(),
			createdAt: row.createdAt.toISOString(),
			lastError: row.lastError ?? null,
		});
	}
	return items;
}

/** Enroll a URL into continuous monitoring without requiring a prior phishing report. */
export async function addManualRedirectorWatch(params: {
	url: string;
	note?: string;
	intervalHours?: number;
	doorway?: boolean;
	now?: Date;
}): Promise<{ id: string; url: string; created: boolean }> {
	const url = normalizePublicHttpUrl(params.url.trim());
	if (!url) throw new Error("Enter a valid public http(s) URL to watch.");
	const now = params.now ?? new Date();
	const intervalHours = params.intervalHours !== undefined
		? Math.max(1, Math.min(168, Math.round(params.intervalHours)))
		: 24;
	const note = params.note?.trim() || undefined;
	const key = watchDedupeKey(url);
	const db = await getDb();
	const existing = db.select()
		.from(jobs)
		.where(and(eq(jobs.jobType, "watch_redirector"), eq(jobs.dedupeKey, key), inArray(jobs.status, ["queued", "running"])))
		.limit(1)
		.get();
	if (existing) {
		if (existing.status === "queued") {
			const parsed = watchStateSchema.safeParse(existing.payload);
			const nextPayload: RedirectorWatchState = parsed.success
				? {
					...parsed.data,
					manual: true,
					forceBrowser: true,
					intervalHours,
					...(note !== undefined ? { note } : {}),
					...(params.doorway !== undefined ? (params.doorway ? { doorway: true } : { doorway: undefined }) : {}),
				}
				: {
					url,
					sites: [],
					checks: 0,
					misses: 0,
					lastNewAt: now.toISOString(),
					manual: true,
					forceBrowser: true,
					intervalHours,
					...(note ? { note } : {}),
					...(params.doorway ? { doorway: true } : {}),
				};
			db.update(jobs)
				.set({ payload: nextPayload, nextAttemptAt: now, updatedAt: now })
				.where(eq(jobs.id, existing.id))
				.run();
		}
		return { id: existing.id.toString(), url, created: false };
	}
	const state: RedirectorWatchState = {
		url,
		sites: [],
		checks: 0,
		misses: 0,
		lastNewAt: now.toISOString(),
		manual: true,
		forceBrowser: true,
		intervalHours,
		...(note ? { note } : {}),
		...(params.doorway ? { doorway: true } : {}),
	};
	const job = await AbuseRepository.enqueueJob({
		jobType: "watch_redirector",
		payload: state,
		dedupeKey: key,
		nextAttemptAt: now,
	});
	return { id: job.id.toString(), url, created: true };
}

/** Trigger an immediate browser check for a queued watch, or re-queue a failed watch. */
export async function triggerRedirectorWatchNow(jobId: bigint, now = new Date()): Promise<{ id: string }> {
	const db = await getDb();
	const job = db.select().from(jobs).where(and(eq(jobs.id, jobId), eq(jobs.jobType, "watch_redirector"))).limit(1).get();
	if (!job) throw new Error("Watch not found.");
	const parsed = watchStateSchema.safeParse(job.payload);
	if (!parsed.success) throw new Error("Watch has an invalid state.");
	if (job.status === "running") return { id: job.id.toString() };
	if (job.status === "queued") {
		db.update(jobs)
			.set({ payload: { ...parsed.data, forceBrowser: true }, nextAttemptAt: now, updatedAt: now })
			.where(eq(jobs.id, job.id))
			.run();
		return { id: job.id.toString() };
	}
	if (job.status === "failed") {
		const stuck = await SubmissionsEntity.findIdByDedupeKey(redirectorVisitKey(job, parsed.data));
		if (stuck !== undefined) await discardUnproductiveWatchSubmission(stuck);
		const queued = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			...(job.reportId ? { reportId: job.reportId } : {}),
			payload: { ...parsed.data, forceBrowser: true },
			dedupeKey: watchDedupeKey(parsed.data.url),
			nextAttemptAt: now,
		});
		return { id: queued.id.toString() };
	}
	throw new Error(`Watch cannot be triggered from status "${job.status}".`);
}

/** Stop and remove a queued or failed watch. */
export async function removeRedirectorWatch(jobId: bigint): Promise<boolean> {
	const db = await getDb();
	const deleted = db.delete(jobs)
		.where(and(eq(jobs.id, jobId), eq(jobs.jobType, "watch_redirector"), inArray(jobs.status, ["queued", "failed"])))
		.returning({ id: jobs.id })
		.all();
	return deleted.length > 0;
}
