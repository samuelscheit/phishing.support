import { createHash } from "node:crypto";
import { getDomain } from "tldts";

import { isPopularSite, loadPopularDomains, type PopularDomains } from "../abuse/origin/popular_domains";
import { kitFingerprints, type KitCapture, type KitFingerprint, type KitFingerprintKind } from "../abuse/origin/siblings";
import { normalizeDomain } from "../abuse/security/security";
import { CampaignRepository } from "../campaign/repository";
import { SubmissionsEntity } from "../db/entities/submissions";
import { readResponseBody } from "../network/bounded_fetch";
import { fetchThroughPublicRedirects } from "../network/public_redirects";
import { browserRequestHeaders } from "../network/service_identity";
import { hasPathTenants } from "../website/info/site";
import type { SiteCheckDependencies } from "./check";

const FILE_TIMEOUT_MS = 15_000;
/** Kit files are scripts and frame documents; one larger than this is not one the capture kept. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Captured files compared per check: each is one request to the site. */
const MAX_PROOF_FILES = 5;

/**
 * Files any site may serve: public libraries and frameworks, CMS cores, the
 * scripts of analytics, consent and captcha services. Serving one proves
 * nothing about which site it is.
 */
const LIBRARY_PATH = /(?:^|[/._-])(?:jquery|bootstrap|popper|lodash|underscore|react(?:-dom)?|vue|angular|moment|axios|modernizr|polyfills?|core-js|swiper|slick|owl\.carousel|select2|gsap|three|chart|d3|font-?awesome|fontawesome|aos|wow|lazysizes|recaptcha|hcaptcha|turnstile|gtag|analytics|gtm|fbevents|cookieconsent|wp-emoji|wp-embed)(?:[/._-]|$)|\/(?:wp-includes|wp-content\/plugins|node_modules|vendor|libs?|cdn-cgi)\//i;

/**
 * Well-known public, CDN, analytics, widget and platform domains whose scripts
 * any site (including 404, error, or decoy pages) may load. Checked via
 * `isPopularSite` so path-tenant hosts (`storage.googleapis.com`,
 * `raw.githubusercontent.com`) and PSL private-domain tenants (`*.workers.dev`,
 * `*.cloudfront.net`) are not blindly excluded. Also acts as an offline
 * fallback when Tranco cannot be reached.
 */
const WELL_KNOWN_PUBLIC_DOMAINS: PopularDomains = new Set([
	"gstatic.com",
	"googleapis.com",
	"google.com",
	"googletagmanager.com",
	"google-analytics.com",
	"googlesyndication.com",
	"googleadservices.com",
	"doubleclick.net",
	"recaptcha.net",
	"cloudflare.com",
	"cloudflareinsights.com",
	"jsdelivr.net",
	"unpkg.com",
	"bootstrapcdn.com",
	"fontawesome.com",
	"typekit.net",
	"vimeo.com",
	"youtube.com",
	"ytimg.com",
	"facebook.net",
	"fbcdn.net",
	"twitter.com",
	"twimg.com",
	"microsoft.com",
	"msecnd.net",
	"aspnetcdn.com",
	"akamaihd.net",
	"hcaptcha.com",
	"stripe.com",
	"cookielaw.org",
	"onetrust.com",
	"sentry.io",
	"sentry-cdn.com",
	"hotjar.com",
	"hubspot.com",
	"intercom.io",
	"zendesk.com",
]);

/** A captured file of the reported host that only its own kit serves, to be fetched from wherever the site is now. */
export type KitProofFile = { path: string; sha256: string; kind: KitFingerprintKind };

export type IsSharedKitFile = (sha256: string, reportId: bigint) => Promise<boolean>;

export type DistinctiveKitFilesDependencies = {
	isShared?: IsSharedKitFile;
	loadPopularDomains?: () => Promise<PopularDomains>;
};

/**
 * Whether `hostname` belongs to a well-known public/CDN/third-party domain or
 * a top-ranked site (Tranco), whose scripts prove nothing about whether a
 * reported site still serves its kit.
 */
export function isPublicKitHost(hostname: string, popular?: PopularDomains): boolean {
	const host = normalizeDomain(hostname);
	if (!host || hasPathTenants(host)) return false;
	const icannDomain = getDomain(host);
	if (icannDomain && WELL_KNOWN_PUBLIC_DOMAINS.has(icannDomain)) return true;
	return popular !== undefined && isPopularSite(host, popular);
}

/**
 * Whether a captured fingerprint can plausibly be the kit's own code: a script
 * or hidden frame (never a stylesheet), not third-party code (a framework or
 * bundler chunk by its bytes or build name, a library by its path), and not
 * served from a public/popular/CDN host.
 */
export function isDistinctiveKitCandidate(fingerprint: KitFingerprint, popular?: PopularDomains): boolean {
	if (fingerprint.kind === "stylesheet" || fingerprint.thirdParty) return false;
	const url = new URL(fingerprint.url);
	return !LIBRARY_PATH.test(url.pathname) && !isPublicKitHost(url.hostname, popular);
}

/** Load the Tranco top list, falling back to undefined (built-in public domains only) when unavailable. */
export async function safeLoadPopularDomains(load: () => Promise<PopularDomains> = loadPopularDomains): Promise<PopularDomains | undefined> {
	try {
		return await load();
	} catch {
		return undefined;
	}
}

/**
 * The captured files only the reported site's kit has: its scripts and
 * hidden frames from non-public hosts, never a stylesheet (templates share
 * them), a library by its name or path, a script served from a public/CDN or
 * top-ranked domain, or a file many unrelated sites serve (`isSharedKitFile`).
 */
export async function distinctiveKitFiles(capture: KitCapture, reportId: bigint, dependencies: DistinctiveKitFilesDependencies = {}): Promise<KitFingerprint[]> {
	const initial = kitFingerprints(capture).filter((fingerprint) => isDistinctiveKitCandidate(fingerprint));
	if (!initial.length) return [];
	const popular = await safeLoadPopularDomains(dependencies.loadPopularDomains);
	const candidates = popular ? initial.filter((fingerprint) => isDistinctiveKitCandidate(fingerprint, popular)) : initial;
	if (!candidates.length) return [];
	const isShared = dependencies.isShared ?? CampaignRepository.isSharedKitFile;
	const shared = await Promise.all(candidates.map((fingerprint) => isShared(fingerprint.sha256, reportId)));
	return candidates.filter((_, index) => !shared[index]);
}

/** The kit files of `host`, as paths to request from wherever it is hosted now. */
export function proofFilesOn(files: readonly KitFingerprint[], host: string): KitProofFile[] {
	return files
		.map((file) => ({ url: new URL(file.url), file }))
		.filter(({ url }) => url.hostname === host)
		.slice(0, MAX_PROOF_FILES)
		.map(({ url, file }) => ({ path: `${url.pathname}${url.search}`, sha256: file.sha256, kind: file.kind }));
}

/** The distinctive kit files the case captured on the reported host, as paths to request from it. */
export async function kitProofFiles(params: { submissionId: bigint | null; host: string; reportId: bigint }, dependencies: DistinctiveKitFilesDependencies = {}): Promise<KitProofFile[]> {
	if (params.submissionId === null) return [];
	const submission = await SubmissionsEntity.get(params.submissionId);
	if (submission?.data.kind !== "website") return [];
	return proofFilesOn(await distinctiveKitFiles(submission.data.website, params.reportId, dependencies), params.host);
}

/**
 * The proof files the site's current hosting serves byte for byte, requested
 * as the capture's browser did. The hash proves the file under any status but
 * a redirect's.
 */
export async function servedKitFiles(url: string, files: readonly KitProofFile[], dependencies: SiteCheckDependencies): Promise<Array<{ url: string; sha256: string }>> {
	const origin = new URL(url).origin;
	const served: Array<{ url: string; sha256: string }> = [];
	for (const file of files) {
		const fileUrl = `${origin}${file.path}`;
		try {
			const { response } = await fetchThroughPublicRedirects(fileUrl, {
				...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
				...(dependencies.assertPublicHost ? { assertPublicHost: dependencies.assertPublicHost } : {}),
				...(dependencies.signal ? { signal: dependencies.signal } : {}),
				subject: "reported site",
				headers: { ...browserRequestHeaders },
				maxRedirects: 0,
				timeoutMs: FILE_TIMEOUT_MS,
			});
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => undefined);
				continue;
			}
			const sha256 = createHash("sha256").update(await readResponseBody(response, MAX_FILE_BYTES)).digest("hex");
			if (sha256 === file.sha256) served.push({ url: fileUrl, sha256 });
		} catch {
			if (dependencies.signal?.aborted) throw dependencies.signal.reason;
		}
	}
	return served;
}
