import dns from "node:dns/promises";
import { isIP } from "node:net";
import { parse, type HTMLElement } from "node-html-parser";

import { safeFetch, type SafeResponse } from "../../abuse/resolver/http";
import type { ResolverDependencies } from "../../abuse/resolver/types";
import { isPublicIp } from "../../abuse/security/security";
import { certificateCovers, trustedCertificateNames, type TrustedCertificateProbe } from "../../abuse/origin/sweep";
import { retryWithTimeout, withTimeout } from "../../network/bounded_fetch";
import { platformOfResponse, sharedAddressNetwork } from "../../network/cdn";
import { siteOf } from "../../network/registered_domain";
import { ipNetwork } from "../../network/ripestat";
import { browserUserAgent } from "../../network/service_identity";
import { canonicalHost } from "../../network/url";
import { errorText } from "../../util/error_text";
import { DAY_MS } from "../../util/date_time";
import { isPopularSite, loadPopularDomains, type PopularDomains } from "../../abuse/origin/popular_domains";
import { lookupDomainRegistration, type DomainRegistration, type DomainRegistrationLookup } from "../info/domain_registration";
import { hasPathTenants } from "../info/site";
import type { BrandAffiliation, BrandOwnership, VisitDataSent, WebsiteSiteClassification } from "../types";

/**
 * Whether a host belongs to the brand a page imitates, decided from facts
 * only the brand controls, never from what the page shows: the brand's
 * official home page links to the host, both are served from one address no
 * hosting platform shares, the host presents a publicly trusted certificate
 * that also covers the brand's domain, or both domains are registered to one
 * disclosed organization at one registrar. dialogpay.net, linked from
 * https://dialogpay.com's own Register button and served from its EC2
 * address, was reported as a DialogPay lookalike (case 382288122546756522).
 * A redirect to the brand and files loaded from it prove nothing: kits do
 * both. The official site's word counts only when it is established (a
 * top-ranked site, or a domain registered at least a year ago): the official
 * URL is the classifier's, read off an attacker's page. Every lookup that
 * fails leaves the question open; it never makes a host the brand's.
 */

/** Decides whether `host` is the brand's whose official site is `officialUrl`; undefined when nothing decisive was found. */
export type BrandAffiliationCheck = (host: string, officialUrl: string) => Promise<BrandAffiliation | undefined>;

/** The network boundaries of the check; tests replace them. */
export type BrandAffiliationDependencies = Pick<ResolverDependencies, "fetch" | "assertPublicHost" | "httpTimeoutMs" | "httpRetryAttempts"> & {
	/** The A and AAAA records of a host; a failed lookup answers none. */
	resolveAddresses?: (host: string) => Promise<string[]>;
	/** The networks that announce an address. */
	ipNetwork?: (ip: string) => Promise<{ asns: number[] }>;
	certificateNames?: TrustedCertificateProbe;
	domainRegistration?: DomainRegistrationLookup;
	/** The well-known sites (Tranco top list): a brand whose official site is one is established. */
	popularDomains?: () => Promise<PopularDomains>;
	now?: () => number;
	/** Bounds one whole check; past it, nothing was decided. */
	checkTimeoutMs?: number;
};

/**
 * How long a brand's official domain must have been registered for its own
 * word to count. The official URL comes from a model that read an
 * attacker's page; a kit's other fresh domain named as the brand's must not
 * vouch for the kit.
 */
const ESTABLISHED_DOMAIN_AGE_MS = 365 * DAY_MS;

const MAX_HOME_PAGE_BYTES = 2 * 1024 * 1024;
const HOME_PAGE_TIMEOUT_MS = 10_000;
const TLS_TIMEOUT_MS = 5_000;
const DEFAULT_CHECK_TIMEOUT_MS = 45_000;
/** The official home page is read once per check run for the page and each endpoint it sent data to. */
const HOME_PAGE_TTL_MS = 10 * 60_000;
/** How far around a link its context reaches: the largest enclosing element with at most this much text. */
const MAX_LINK_CONTEXT_CHARACTERS = 300;

/**
 * Words that put a link in a warning: the brand naming a fake site, not
 * using it. Kept simple and conservative across the languages brands warn
 * in; a match only keeps a page what the classifier found it to be.
 */
const WARNING_WORDS = /\b(?:fakes?|scam|phish|fraud|counterfeit|impersonat|spoof|beware|not affiliated|unaffiliated|unofficial|malicious|warning)|gefälscht|fälschung|betrug|warnung|nicht verbunden|faux|fausse|arnaque|frauduleu|hameçonnage|escroquer|falso|falsa|estafa|fraude|suplant|golpe|truffa|contraffatt|oszust|fałszyw|podróbk|sahte|dolandırıc|мошен|фейк|поддел|фишинг|осторожно|诈骗|钓鱼|假冒|仿冒|詐騙|偽|詐欺|フィッシング|사기|피싱|احتيال|مزيف|תרמית|מזויף/iu;

/** Elements through which a site sends its visitors to another address, with the attribute that names it. */
const LINKING_ELEMENTS: ReadonlyArray<[selector: string, attribute: string]> = [
	["a[href]", "href"],
	["area[href]", "href"],
	["form[action]", "action"],
	["link[href]", "href"],
];
/** `<link>` relations that say the other address is the same site's: another version of it, or its canonical address. */
const SAME_SITE_RELATIONS = new Set(["alternate", "canonical"]);

/** The text a link is read in: its own text and labels and the nearest text around it. */
function linkContext(element: HTMLElement): string {
	const own = [element.structuredText, element.getAttribute("title"), element.getAttribute("aria-label")].filter(Boolean).join(" ");
	let context = own;
	for (let node = element.parentNode; node && node.tagName; node = node.parentNode) {
		// Block elements' texts stay apart, so a heading's last word keeps its word boundary.
		const text = node.structuredText.replace(/\s+/g, " ").trim();
		if (text.length > MAX_LINK_CONTEXT_CHARACTERS) break;
		context = `${own} ${text}`;
	}
	return context;
}

/** The first address on the page that sends its visitors to `site`, outside any warning; undefined when there is none. */
function linkTo(page: SafeResponse, site: string): string | undefined {
	const root = parse(page.body.toString("utf-8"), { comment: false });
	for (const [selector, attribute] of LINKING_ELEMENTS) {
		for (const element of root.querySelectorAll(selector)) {
			if (element.tagName === "LINK" && !(element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/).some((relation) => SAME_SITE_RELATIONS.has(relation))) continue;
			let target: URL;
			try {
				target = new URL(element.getAttribute(attribute)!.trim(), page.url);
			} catch {
				continue;
			}
			if (target.protocol !== "https:" && target.protocol !== "http:") continue;
			if (siteOf(target.hostname).site !== site || WARNING_WORDS.test(linkContext(element))) continue;
			return target.toString();
		}
	}
	return undefined;
}

async function resolvedAddresses(host: string): Promise<string[]> {
	if (isIP(host)) return [host];
	const lookup = (resolve: () => Promise<string[]>) => retryWithTimeout(resolve, { label: `DNS lookup for ${host}`, timeoutMs: 5_000, attempts: 2, retryDelayMs: 200 }).catch(() => []);
	return (await Promise.all([lookup(() => dns.resolve4(host)), lookup(() => dns.resolve6(host))])).flat();
}

/** A registration's disclosed holder, comparable across records. */
function holderKey(registration: DomainRegistration | undefined): { registrant: string; registrar: string; key: string } | undefined {
	if (!registration || "platformTenant" in registration || !registration.registrant || !registration.registrar) return undefined;
	const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
	return { registrant: registration.registrant, registrar: registration.registrar, key: `${normalize(registration.registrant)}\n${normalize(registration.registrar)}` };
}

/** The check, with its network boundaries; production uses `checkBrandAffiliation`. */
export function brandAffiliationCheck(dependencies: BrandAffiliationDependencies = {}): BrandAffiliationCheck {
	const resolve = dependencies.resolveAddresses ?? resolvedAddresses;
	const networkOf = dependencies.ipNetwork ?? ipNetwork;
	const certificateNames = dependencies.certificateNames ?? trustedCertificateNames;
	const registrationOf = (host: string) => (dependencies.domainRegistration ?? lookupDomainRegistration)(host).catch(() => undefined);
	const popularDomains = dependencies.popularDomains ?? loadPopularDomains;
	const now = dependencies.now ?? Date.now;

	/** Whether the brand's official site is a well-known one, or its domain was registered long enough ago to be no kit's. */
	const established = async (officialHost: string, registration: DomainRegistration | undefined): Promise<boolean> => {
		if (isPopularSite(officialHost, await popularDomains().catch(() => new Set<string>()))) return true;
		const registered = registration && !("platformTenant" in registration) && registration.registered ? Date.parse(registration.registered) : Number.NaN;
		return Number.isFinite(registered) && now() - registered >= ESTABLISHED_DOMAIN_AGE_MS;
	};
	const homePages = new Map<string, { at: number; page: Promise<SafeResponse | undefined> }>();

	/** The official site's home page as it answers now; undefined when it cannot be read safely. */
	const homePage = (officialUrl: string): Promise<SafeResponse | undefined> => {
		const now = Date.now();
		for (const [url, entry] of homePages) if (now - entry.at > HOME_PAGE_TTL_MS) homePages.delete(url);
		const cached = homePages.get(officialUrl);
		if (cached) return cached.page;
		const page = safeFetch(officialUrl, { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", maxBytes: MAX_HOME_PAGE_BYTES, userAgent: browserUserAgent }, {
			...dependencies,
			httpTimeoutMs: dependencies.httpTimeoutMs ?? HOME_PAGE_TIMEOUT_MS,
			httpRetryAttempts: dependencies.httpRetryAttempts ?? 1,
		}).then((response) => (response.status === 404 ? undefined : response)).catch((error: unknown) => {
			homePages.delete(officialUrl);
			console.warn(`Reading the official site ${officialUrl} failed: ${errorText(error)}`);
			return undefined;
		});
		homePages.set(officialUrl, { at: now, page });
		return page;
	};

	/** The address's network when it may be one customer's own server; undefined for a shared one or when it cannot be told. */
	const dedicatedNetwork = async (ip: string): Promise<number[] | undefined> => {
		if (!isPublicIp(ip)) return undefined;
		const { asns } = await networkOf(ip).catch(() => ({ asns: [] as number[] }));
		return asns.length && !sharedAddressNetwork(ip, asns) ? asns : undefined;
	};

	const decide = async (host: string, officialUrl: string): Promise<BrandAffiliation | undefined> => {
		const officialHost = canonicalHost(new URL(officialUrl).hostname);
		const reported = siteOf(host);
		const official = siteOf(officialHost);
		const officialRegistration = await registrationOf(officialHost);
		if (!await established(officialHost, officialRegistration)) return undefined;
		if (reported.site === official.site) return { signal: "same_site", evidence: `it is on ${official.site}, the brand's own domain` };

		const page = await homePage(officialUrl);
		// The brand's own site sending its visitors to the host, by a redirect or a link outside any warning.
		if (page && siteOf(new URL(page.url).hostname).site === reported.site) return { signal: "backlink", evidence: `${officialUrl} redirects to it (${page.url})` };
		const link = page ? linkTo(page, reported.site) : undefined;
		if (link) return { signal: "backlink", evidence: `${page!.url} links to it (${link})` };

		// A platform's tenant shares the platform's addresses, certificates and registration with every other tenant.
		if (reported.platform) return undefined;
		const hostHolder = holderKey(await registrationOf(host));
		const officialHolder = holderKey(officialRegistration);
		if (hostHolder && officialHolder && hostHolder.key === officialHolder.key) {
			return { signal: "same_registrant", evidence: `its domain and ${official.site} are both registered to ${officialHolder.registrant} at ${officialHolder.registrar}` };
		}

		// Addresses and certificates say who runs a server only when no platform answers for the brand's site.
		if (!page || platformOfResponse(page.headers)) return undefined;
		const [hostAddresses, officialAddresses] = await Promise.all([resolve(host), resolve(officialHost)]);
		for (const ip of hostAddresses.filter((address) => officialAddresses.includes(address))) {
			const asns = await dedicatedNetwork(ip);
			if (asns) return { signal: "shared_address", evidence: `it is served from ${ip} (AS${asns.join(", AS")}), the same address as ${officialHost}, which no hosting platform shares` };
		}
		if (isIP(host)) return undefined;
		for (const ip of hostAddresses.slice(0, 2)) {
			if (!await dedicatedNetwork(ip)) continue;
			const names = await certificateNames(ip, host, TLS_TIMEOUT_MS).catch(() => undefined);
			if (names && certificateCovers(names, host) && (certificateCovers(names, officialHost) || certificateCovers(names, official.site))) {
				return { signal: "shared_certificate", evidence: `the publicly trusted certificate it presents at ${ip} also covers ${official.site}` };
			}
		}
		return undefined;
	};

	return async (rawHost, officialUrl) => {
		const host = canonicalHost(rawHost);
		try {
			return await withTimeout(() => decide(host, officialUrl), dependencies.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, `Brand affiliation check of ${host}`);
		} catch (error) {
			console.warn(`Checking whether ${host} belongs to ${officialUrl} failed: ${errorText(error)}`);
			return undefined;
		}
	};
}

/** The production check. */
export const checkBrandAffiliation: BrandAffiliationCheck = brandAffiliationCheck();

/**
 * A phishing verdict on a page whose domain turns out to be the imitated
 * brand's own becomes benign, with why; any other verdict stays.
 */
export async function brandOwnSiteVerdict(classification: WebsiteSiteClassification, pageUrl: string, check: BrandAffiliationCheck): Promise<WebsiteSiteClassification> {
	const brand = classification.finding === "phishing" ? classification.impersonatedBrand : undefined;
	if (!brand) return classification;
	const affiliation = await check(new URL(pageUrl).hostname, brand.officialUrl);
	return affiliation ? { finding: "benign", brandOwnSite: { ...affiliation, brand: brand.name, officialUrl: brand.officialUrl } } : classification;
}

/**
 * Endpoints anyone can create on a platform (a Telegram bot, a Discord or
 * Slack webhook, a form or script under a shared host): one on the brand's
 * own platform is still the kit's.
 */
const TENANT_APIS = new Set(["api.telegram.org", "discord.com", "discordapp.com", "hooks.slack.com"]);

function isTenantEndpoint(url: URL): boolean {
	return TENANT_APIS.has(canonicalHost(url.hostname)) || hasPathTenants(url.hostname) || siteOf(url.hostname).platform !== undefined;
}

/** The brand a site's verdict names and the addresses that are the brand's: its official site, and the page's own when the page is the brand's. */
function brandReferences(classification: WebsiteSiteClassification, pageUrl: string): { brand: string; references: string[] } | undefined {
	if (classification.brandOwnSite) return { brand: classification.brandOwnSite.brand, references: [classification.brandOwnSite.officialUrl, new URL(pageUrl).origin] };
	if (classification.finding === "phishing" && classification.impersonatedBrand) return { brand: classification.impersonatedBrand.name, references: [classification.impersonatedBrand.officialUrl] };
	return undefined;
}

/**
 * The other hosts the site's pages sent the visit's synthetic values to that
 * belong to the brand its verdict names, by host: a kit relaying to the
 * brand's real API, or the brand's own page posting to its own backend.
 * Neither is the kit's data drop.
 */
export async function brandOwnedEndpoints(classification: WebsiteSiteClassification, pageUrl: string, sent: readonly VisitDataSent[], check: BrandAffiliationCheck): Promise<Map<string, BrandOwnership>> {
	const owned = new Map<string, BrandOwnership>();
	const brand = brandReferences(classification, pageUrl);
	if (!brand) return owned;
	const hosts = [...new Set(sent.filter((each) => !each.sameSite).flatMap((each) => {
		try {
			const url = new URL(each.url);
			return isTenantEndpoint(url) ? [] : [canonicalHost(url.hostname)];
		} catch {
			return [];
		}
	}))];
	for (const host of hosts) {
		for (const reference of brand.references) {
			const affiliation = await check(host, reference);
			if (!affiliation) continue;
			owned.set(host, { ...affiliation, brand: brand.brand, officialUrl: reference });
			break;
		}
	}
	return owned;
}

/** The request marked with the brand that owns its host, when it does. */
export function withBrandOwnership(sent: VisitDataSent, owned: ReadonlyMap<string, BrandOwnership>): VisitDataSent {
	try {
		const ownership = owned.get(canonicalHost(new URL(sent.url).hostname));
		return ownership ? { ...sent, brandOwned: ownership } : sent;
	} catch {
		return sent;
	}
}
