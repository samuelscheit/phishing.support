import { isIP } from "node:net";
import { parse, type HTMLElement } from "node-html-parser";
import { parse as parseDomain } from "tldts";

import { HttpStatusError, safeFetch, type SafeResponse } from "../../abuse/resolver/http";
import type { ResolverDependencies } from "../../abuse/resolver/types";
import { isPublicIp } from "../../abuse/security/security";
import { certificateCovers, trustedCertificateNames, type TrustedCertificateProbe } from "../../abuse/origin/sweep";
import { isPopularSite, loadPopularDomains, type PopularDomains } from "../../abuse/origin/popular_domains";
import { platformOfResponse, sharedAddressNetwork } from "../../network/cdn";
import { resolveHostAddresses } from "../../network/host_addresses";
import { isMultiTenantHost, isSameOwnedSite, siteOf } from "../../network/registered_domain";
import { ipNetwork } from "../../network/ripestat";
import { thirdPartyServiceOf } from "../../network/third_party_services";
import { browserUserAgent } from "../../network/service_identity";
import { canonicalHost } from "../../network/url";
import { DAY_MS } from "../../util/date_time";
import { errorText } from "../../util/error_text";
import { readInBrowser } from "../archive/browser_read";
import { edgeBarrierOf } from "../archive/interstitial";
import { lookupDomainRegistration, type DomainRegistration, type DomainRegistrationLookup } from "../info/domain_registration";
import { CHALLENGE_EGRESS } from "../../browser/fabric";
import type { BrandAffiliation, BrandOwnership, VisitDataSent, WebsiteSiteClassification } from "../types";

/**
 * Whether a host belongs to the brand a page imitates, decided from facts
 * only the brand controls, never from what the page shows. dialogpay.net,
 * linked from https://dialogpay.com's own Register button and served from
 * its EC2 address, was reported as a DialogPay lookalike (case
 * 382288122546756522).
 *
 * The brand and its official site are the classifier's, read off an
 * attacker's page, so the official site's word counts only when something
 * outside the page corroborates it: a top-ranked site, or a domain named
 * after the brand (what it is aside: spinpanda.io for SpinPanda Casino) and
 * registered at least a year ago. Its word is then one of these, about
 * exactly the reported host:
 * - its home page links to the host (not in a warning, not as a nofollow,
 *   sponsored or user-generated link) or names it as another version of
 *   itself (a mirror for a language: www.spinpanda17.com, SpinPanda's German
 *   site, reported as a SpinPanda phishing page in case 387671090689743857),
 *   or its own first answer redirects there (read in a browser when a bot
 *   check answers the plain request: rollingslots.com sends a browser from
 *   Germany to its mirror rollingslots97.com, case 387304365628592244);
 * - both domains disclose one registrant, named after the brand, at one registrar;
 * - both are served from one address that is the brand's alone: the
 *   certificate it serves to a client naming no site covers the official domain;
 * - the host presents a publicly trusted certificate that also covers the
 *   official domain, from an address no platform shares.
 * A redirect to the brand and files loaded from it prove nothing: kits do
 * both. A host or official site on a host that serves many owners' sites
 * (docs.google.com, kit.github.io, linktr.ee) is never vouched for. Every
 * lookup that fails or runs out of time leaves the question open.
 */

/** The brand a verdict names: as its visitors know it, and its official site (an origin). */
export type Brand = { name: string; officialUrl: string };

type BrandAffiliationCheckOptions = {
	/** Ends the check and every request it has open. */
	signal?: AbortSignal;
	/**
	 * The host is where a page sent data, not the page: a host of the brand's
	 * own registrable site is the brand's. A page there is `isSameOwnedSite`'s
	 * and never asked about.
	 */
	endpoint?: boolean;
};

/** A completed check with no decisive link is distinct from one that could not run. */
export type BrandAffiliationResult = BrandAffiliation | "unavailable" | undefined;
export type BrandAffiliationCheck = (host: string, brand: Brand, options?: BrandAffiliationCheckOptions) => Promise<BrandAffiliationResult>;

/** The network boundaries of the check; tests replace them. */
export type BrandAffiliationDependencies = Pick<ResolverDependencies, "fetch" | "assertPublicHost" | "httpTimeoutMs" | "httpRetryAttempts"> & {
	/** The A and AAAA records of a host; a failed lookup answers none. */
	resolveAddresses?: (host: string, signal: AbortSignal) => Promise<string[]>;
	/** The networks that announce an address. */
	ipNetwork?: (ip: string, signal: AbortSignal) => Promise<{ asns: number[] }>;
	certificateNames?: TrustedCertificateProbe;
	domainRegistration?: DomainRegistrationLookup;
	/** The well-known sites (Tranco top list). */
	popularDomains?: () => Promise<PopularDomains>;
	now?: () => number;
	/** Bounds one whole check; past it, nothing was decided. */
	checkTimeoutMs?: number;
	/** The official site's home page as a browser loads it, when a bot check refused the plain request (`readInBrowser`). */
	readInBrowser?: (url: string, signal: AbortSignal) => Promise<SafeResponse | undefined>;
};

const MAX_HOME_PAGE_BYTES = 2 * 1024 * 1024;
const HOME_PAGE_TIMEOUT_MS = 10_000;
const TLS_TIMEOUT_MS = 5_000;
/** Room for an official site read through a browser: a lease, its bot check waited out, the page. */
const DEFAULT_CHECK_TIMEOUT_MS = 60_000;
/**
 * Bounds a browser read of an official site on its own, not by the check
 * that asked: the answer is kept for every check of the brand.
 */
const BROWSER_READ_TIMEOUT_MS = 50_000;
/** What is known of an official site is kept this long, for this many sites. */
const OFFICIAL_SITE_TTL_MS = 10 * 60_000;
const MAX_OFFICIAL_SITES = 64;
/** How old an official domain named after its brand must be to vouch for anything. */
const ESTABLISHED_DOMAIN_AGE_MS = 365 * DAY_MS;
/** How far around a link its context reaches: the largest enclosing element with at most this much text. */
const MAX_LINK_CONTEXT_CHARACTERS = 300;
/** Endpoints of one page that are checked, all at once, within one deadline; the rest stay unknown. */
const MAX_CHECKED_ENDPOINTS = 8;
const ENDPOINTS_TIMEOUT_MS = 30_000;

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
/** Link relations by which a site says it does not vouch for the target: paid, untrusted, or posted by its users. */
const UNVOUCHED_RELATIONS = new Set(["nofollow", "sponsored", "ugc"]);

/** A name as a domain label would spell it: "DialogPay" and "dialog-pay" are both "dialogpay". */
function nameKey(value: string): string {
	return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Words a brand is often named with but its domain leaves out: what it is
 * ("SpinPanda Casino" on spinpanda.io) or its legal form ("DialogPay Inc.").
 */
const DESCRIPTOR_WORDS = new Set(["casino", "bank", "app", "official", "online", "group", "inc", "ltd", "llc", "gmbh", "ag", "sa", "plc", "corp", "corporation", "company", "co", "limited"]);

/** The keys a brand's domain may spell its name as: the whole name, and the name without the descriptors it ends with. */
function brandKeys(brandName: string): string[] {
	const words = brandName.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	while (words.length > 1 && DESCRIPTOR_WORDS.has(words.at(-1)!)) words.pop();
	return [...new Set([nameKey(brandName), words.join("")])].filter((key) => key.length >= 3);
}

/** Whether a host's registrable domain is the brand's name ("dialog-pay.com" for DialogPay, "spinpanda.io" for SpinPanda Casino). */
export function isNamedAfterBrand(host: string, brandName: string): boolean {
	const label = parseDomain(host).domainWithoutSuffix;
	return Boolean(label && brandKeys(brandName).includes(nameKey(label)));
}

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

/**
 * How the page names exactly `host`, outside any warning and vouched for: a
 * link or form it sends its visitors to, or another version of itself (a
 * language's, by `hreflang`); undefined when it does not.
 */
function linkTo(page: SafeResponse, host: string): string | undefined {
	const root = parse(page.body.toString("utf-8"), { comment: false });
	for (const [selector, attribute] of LINKING_ELEMENTS) {
		for (const element of root.querySelectorAll(selector)) {
			const relations = (element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
			if (element.tagName === "LINK" && !relations.some((relation) => SAME_SITE_RELATIONS.has(relation))) continue;
			if (relations.some((relation) => UNVOUCHED_RELATIONS.has(relation))) continue;
			let target: URL;
			try {
				target = new URL(element.getAttribute(attribute)!.trim(), page.url);
			} catch {
				continue;
			}
			if (target.protocol !== "https:" && target.protocol !== "http:") continue;
			if (canonicalHost(target.hostname) !== host || WARNING_WORDS.test(linkContext(element))) continue;
			if (element.tagName !== "LINK") return `links to it (${target.toString()})`;
			const language = element.getAttribute("hreflang")?.trim();
			return `names it as ${language ? `its version for ${language}` : "another address of itself"} (${target.toString()})`;
		}
	}
	return undefined;
}

/** A registration's disclosed holder at its registrar, comparable across records. */
function holderKey(registration: DomainRegistration | undefined): { registrant: string; registrar: string; key: string } | undefined {
	if (!registration || "platformTenant" in registration || !registration.registrant || !registration.registrar) return undefined;
	return { registrant: registration.registrant, registrar: registration.registrar, key: `${nameKey(registration.registrant)}\n${nameKey(registration.registrar)}` };
}

/** Promises kept for a while, the oldest dropped once there are too many; a failed one is not kept. */
class ExpiringCache<V> {
	private readonly entries = new Map<string, { at: number; value: Promise<V> }>();

	constructor(private readonly ttlMs: number, private readonly maxEntries: number, private readonly now: () => number) {}

	get(key: string, make: () => Promise<V>): Promise<V> {
		const now = this.now();
		const cached = this.entries.get(key);
		if (cached && now - cached.at <= this.ttlMs) return cached.value;
		this.entries.delete(key);
		const value = make();
		this.entries.set(key, { at: now, value });
		value.catch(() => {
			if (this.entries.get(key)?.value === value) this.entries.delete(key);
		});
		while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
		return value;
	}
}

/** A promise that settles with undefined once `signal` aborts. */
function untilAborted(signal: AbortSignal): Promise<undefined> {
	return new Promise((resolve) => {
		if (signal.aborted) resolve(undefined);
		else signal.addEventListener("abort", () => resolve(undefined), { once: true });
	});
}

/** The check, with its network boundaries; production uses `checkBrandAffiliation`. */
export function brandAffiliationCheck(dependencies: BrandAffiliationDependencies = {}): BrandAffiliationCheck {
	const now = dependencies.now ?? Date.now;
	const resolve = dependencies.resolveAddresses ?? ((host, signal) => resolveHostAddresses(host, { signal }));
	const networkOf = dependencies.ipNetwork ?? ((ip, signal) => ipNetwork(ip, { signal }));
	const certificateNames = dependencies.certificateNames ?? trustedCertificateNames;
	const lookupRegistration = dependencies.domainRegistration ?? lookupDomainRegistration;
	const popularDomains = dependencies.popularDomains ?? loadPopularDomains;
	const registrations = new ExpiringCache<DomainRegistration | undefined>(OFFICIAL_SITE_TTL_MS, MAX_OFFICIAL_SITES, now);
	const homePages = new ExpiringCache<SafeResponse | undefined>(OFFICIAL_SITE_TTL_MS, MAX_OFFICIAL_SITES, now);

	const browserRead = dependencies.readInBrowser ?? ((url: string, signal: AbortSignal) => readInBrowser(url, { signal, egress: CHALLENGE_EGRESS, maxBytes: MAX_HOME_PAGE_BYTES }));

	/**
	 * The official site's home page as it answers now. A failed read rejects
	 * so the cache cannot retain the outage for the next check. A CDN answering the plain request instead of the
	 * site, with a bot check (`cf-mitigated: challenge` with a 403, AWS WAF's
	 * `x-amzn-waf-action: challenge` with a 202) or a block of our network
	 * (Cloudflare's "Attention Required" 403), is passed in a browser from
	 * the network CDNs trust most: the page, its redirects and links are the
	 * official site's own word all the same.
	 */
	const homePage = (officialUrl: string, signal: AbortSignal): Promise<SafeResponse | undefined> => homePages.get(officialUrl, async () => {
		let barrier: string | undefined;
		try {
			const response = await safeFetch(officialUrl, { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", maxBytes: MAX_HOME_PAGE_BYTES, userAgent: browserUserAgent, signal }, {
				...dependencies,
				httpTimeoutMs: dependencies.httpTimeoutMs ?? HOME_PAGE_TIMEOUT_MS,
				httpRetryAttempts: dependencies.httpRetryAttempts ?? 1,
			});
			barrier = edgeBarrierOf(response.status, response.headers);
			if (!barrier) return response.status === 404 ? undefined : response;
		} catch (error) {
			barrier = error instanceof HttpStatusError ? edgeBarrierOf(error.status, error.headers) : undefined;
			if (!barrier) throw error;
		}
		const read = await browserRead(officialUrl, AbortSignal.timeout(BROWSER_READ_TIMEOUT_MS));
		if (!read) throw new Error(`The official site ${officialUrl} stayed behind its ${barrier}.`);
		return read.status !== 404 ? read : undefined;
	});

	/** A year-old domain whose name matches the brand can corroborate an official address. */
	const established = (brand: Brand, officialHost: string, registration: DomainRegistration | undefined): boolean => {
		if (!isNamedAfterBrand(officialHost, brand.name)) return false;
		const registered = registration && !("platformTenant" in registration) && registration.registered ? Date.parse(registration.registered) : Number.NaN;
		return Number.isFinite(registered) && now() - registered >= ESTABLISHED_DOMAIN_AGE_MS;
	};

	/** The address's networks when it may be one customer's own server; undefined for a shared one or when it cannot be told. */
	const dedicatedNetwork = async (ip: string, signal: AbortSignal): Promise<number[] | undefined> => {
		if (!isPublicIp(ip)) return undefined;
		const { asns } = await networkOf(ip, signal);
		return asns.length && !sharedAddressNetwork(ip, asns) ? asns : undefined;
	};

	const decide = async (host: string, brand: Brand, endpoint: boolean, signal: AbortSignal): Promise<BrandAffiliationResult> => {
		const official = new URL(brand.officialUrl);
		const officialHost = canonicalHost(official.hostname);
		// Someone's page on a host of many owners' sites is never the brand's by what the host says, nor can such a host vouch.
		if (isMultiTenantHost(host) || isMultiTenantHost(officialHost)) return undefined;
		const sameSite = isSameOwnedSite(host, officialHost);
		if (sameSite && !endpoint) return undefined;
		// A completed proof wins over a failing source. If none settles the question,
		// preserve the difference between unavailable evidence and a negative check.
		let unavailable = false;
		const read = async <T>(work: Promise<T>): Promise<T | undefined> => work.catch(() => {
			unavailable = true;
			return undefined;
		});
		const noProof = () => unavailable ? "unavailable" as const : undefined;
		const officialRegistration = await read(registrations.get(official.origin, () => lookupRegistration(officialHost)));
		if (!established(brand, officialHost, officialRegistration)) {
			const popular = await read(popularDomains());
			if (!popular || !isPopularSite(officialHost, popular)) return noProof();
		}
		if (sameSite) return { signal: "same_site", evidence: `it is on ${siteOf(officialHost).site}, the brand's own domain` };

		// A disclosed common registrant can still settle ownership during a site outage.
		const page = await read(homePage(`${official.origin}/`, signal));
		if (page) {
			// The official site's own first answer sending its visitors to the host; a later hop may be anyone's open redirect.
			const [first, next] = page.hops;
			if (first === `${official.origin}/` && next && canonicalHost(new URL(next).hostname) === host) return { signal: "backlink", evidence: `${first} redirects to it (${next})` };
			// Links count only on the official site's own page.
			const link = page.hops.every((hop) => isSameOwnedSite(new URL(hop).hostname, officialHost)) ? linkTo(page, host) : undefined;
			if (link) return { signal: "backlink", evidence: `${page.url} ${link}` };
		}

		const officialHolder = holderKey(officialRegistration);
		const hostHolder = officialHolder && holderKey(await read(lookupRegistration(host)));
		if (hostHolder && officialHolder && hostHolder.key === officialHolder.key && nameKey(officialHolder.registrant).includes(nameKey(brand.name))) {
			return { signal: "same_registrant", evidence: `its domain and ${siteOf(officialHost).site} are both registered to ${officialHolder.registrant} at ${officialHolder.registrar}` };
		}

		// Addresses and certificates say who runs a server only when no platform answers for the brand's site.
		if (!page || platformOfResponse(page.headers) || isIP(host)) return noProof();
		const covers = (names: string[] | undefined, name: string) => Boolean(names && certificateCovers(names, name));
		const [hostAddresses, officialAddresses] = await Promise.all([resolve(host, signal), resolve(officialHost, signal)]);
		for (const ip of hostAddresses.filter((address) => officialAddresses.includes(address))) {
			const asns = await read(dedicatedNetwork(ip, signal));
			if (!asns) continue;
			// An address whose default certificate is the brand's serves the brand first: no shared host answers with one customer's.
			const defaultNames = await read(certificateNames(ip, undefined, TLS_TIMEOUT_MS, { signal }));
			if (covers(defaultNames, officialHost)) {
				return { signal: "shared_address", evidence: `it is served from ${ip} (AS${asns.join(", AS")}), ${officialHost}'s own address, whose default certificate is ${officialHost}'s` };
			}
		}
		for (const ip of hostAddresses.slice(0, 2)) {
			if (!await read(dedicatedNetwork(ip, signal))) continue;
			const names = await read(certificateNames(ip, host, TLS_TIMEOUT_MS, { signal }));
			if (covers(names, host) && covers(names, officialHost)) {
				return { signal: "shared_certificate", evidence: `the publicly trusted certificate it presents at ${ip} also covers ${officialHost}` };
			}
		}
		return noProof();
	};

	return async (rawHost, brand, options = {}) => {
		const host = canonicalHost(rawHost);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error(`Brand affiliation check of ${host} timed out.`)), dependencies.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
		const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
		try {
			return await Promise.race([decide(host, brand, options.endpoint === true, signal), untilAborted(signal).then(() => "unavailable" as const)]);
		} catch (error) {
			console.warn(`Checking whether ${host} belongs to ${brand.officialUrl} failed: ${errorText(error)}`);
			return "unavailable";
		} finally {
			clearTimeout(timer);
			// Whatever is still open (a lookup that lost the race) is not waited for.
			controller.abort();
		}
	};
}

/** The production check. */
export const checkBrandAffiliation: BrandAffiliationCheck = brandAffiliationCheck();

/**
 * Endpoints anyone can create on a platform (a Telegram bot, a Discord or
 * Slack webhook, a form or script under a shared host): one on the brand's
 * own platform is still the kit's.
 */
const TENANT_APIS = new Set(["api.telegram.org", "discord.com", "discordapp.com", "hooks.slack.com"]);

export function isTenantEndpoint(host: string): boolean {
	const canonical = canonicalHost(host);
	return TENANT_APIS.has(canonical) || isMultiTenantHost(canonical);
}

/**
 * Where the brand's own page may send what visitors enter besides the brand's
 * hosts: its own domain's other hosts (spinpanda17.com's API for the page on
 * www.spinpanda17.com), and the third-party services it uses (Customer.io,
 * Stripe, Sentry, hCaptcha), which keep it in the brand's own account.
 */
function isNoStranger(host: string, pageHost: string): boolean {
	return isSameOwnedSite(host, pageHost) || thirdPartyServiceOf(host) !== undefined;
}

/** The distinct other hosts requests went to, as canonical names. */
function offSiteHosts(sent: readonly VisitDataSent[]): string[] {
	return [...new Set(sent.filter((each) => !each.sameSite).flatMap((each) => {
		try {
			return [canonicalHost(new URL(each.url).hostname)];
		} catch {
			return [];
		}
	}))];
}

/** The brand a site's verdict names and the addresses that are the brand's: its official site, and the page's own when the page is the brand's. */
function brandReferences(classification: WebsiteSiteClassification, pageUrl: string): Brand[] {
	if (classification.brandOwnSite) {
		const { brand, officialUrl } = classification.brandOwnSite;
		return [{ name: brand, officialUrl }, { name: brand, officialUrl: `${new URL(pageUrl).origin}/` }];
	}
	return classification.finding === "phishing" && classification.impersonatedBrand ? [classification.impersonatedBrand] : [];
}

/**
 * The other hosts the site's pages sent the visit's synthetic values to that
 * belong to the brand its verdict names, by host: a kit relaying to the
 * brand's real API, or the brand's own page posting to its own backend.
 * Neither is the kit's data drop. At most `MAX_CHECKED_ENDPOINTS` hosts are
 * checked, all at once and within one deadline.
 */
export async function brandOwnedEndpoints(classification: WebsiteSiteClassification, pageUrl: string, sent: readonly VisitDataSent[], check: BrandAffiliationCheck, options: { timeoutMs?: number } = {}): Promise<Map<string, BrandOwnership>> {
	const references = brandReferences(classification, pageUrl);
	const owned = new Map<string, BrandOwnership>();
	const pageHost = canonicalHost(new URL(pageUrl).hostname);
	// The brand's own page is vouched for: every host of its own domain is the brand's too.
	const ownPage = classification.brandOwnSite;
	const onOwnDomain = (host: string) => Boolean(ownPage) && isSameOwnedSite(host, pageHost);
	if (ownPage) {
		for (const host of offSiteHosts(sent).filter(onOwnDomain)) {
			owned.set(host, { signal: "same_site", evidence: `it is on ${siteOf(pageHost).site}, the domain of ${ownPage.brand}'s own page ${pageHost}`, brand: ownPage.brand, officialUrl: `${new URL(pageUrl).origin}/` });
		}
	}
	// A shared third-party service's collector or API is the vendor's, shared by all its customers: never the brand's own host.
	const hosts = references.length ? offSiteHosts(sent).filter((host) => !isTenantEndpoint(host) && !thirdPartyServiceOf(host) && !onOwnDomain(host)).slice(0, MAX_CHECKED_ENDPOINTS) : [];
	if (!hosts.length) return owned;
	const signal = AbortSignal.timeout(options.timeoutMs ?? ENDPOINTS_TIMEOUT_MS);
	const found = await Promise.all(hosts.map((host) => Promise.race([(async () => {
		for (const brand of references) {
			const affiliation = await check(host, brand, { signal, endpoint: true });
			if (affiliation && affiliation !== "unavailable") return [host, { ...affiliation, brand: brand.name, officialUrl: brand.officialUrl }] as const;
		}
		return undefined;
	})(), untilAborted(signal)])));
	for (const entry of found) if (entry) owned.set(...entry);
	return owned;
}

/**
 * A phishing verdict on a page whose domain turns out to be the imitated
 * brand's own becomes benign, with why; any other verdict stays. A page that
 * sent the visit's values to a bot, a webhook, or a host neither named
 * after the brand nor shown to be the brand's stays what the classifier
 * found: the brand's own page does not hand sign-ins to strangers. Its own
 * domain's other hosts and the data services it uses are not strangers.
 */
export async function brandOwnSiteVerdict(classification: WebsiteSiteClassification, pageUrl: string, sent: readonly VisitDataSent[], check: BrandAffiliationCheck): Promise<WebsiteSiteClassification> {
	const brand = classification.finding === "phishing" ? classification.impersonatedBrand : undefined;
	if (!brand) return classification;
	const pageHost = canonicalHost(new URL(pageUrl).hostname);
	const affiliation = await check(pageHost, brand);
	if (!affiliation) return classification;
	if (affiliation === "unavailable") return { ...classification, ownershipCheck: "unavailable" };
	const ownSite: WebsiteSiteClassification = { finding: "benign", brandOwnSite: { ...affiliation, brand: brand.name, officialUrl: brand.officialUrl } };
	const others = offSiteHosts(sent);
	if (others.some(isTenantEndpoint)) return classification;
	const unnamed = others.filter((host) => !isNamedAfterBrand(host, brand.name) && !isNoStranger(host, pageHost));
	if (!unnamed.length) return ownSite;
	const owned = await brandOwnedEndpoints(ownSite, pageUrl, sent.filter((each) => unnamed.includes(offSiteHosts([each])[0]!)), check);
	return unnamed.every((host) => owned.has(host)) ? ownSite : classification;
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
