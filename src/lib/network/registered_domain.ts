import { getPublicSuffix, parse } from "tldts";

import { registrableDomain } from "../abuse/security/security";
import { hasPathTenants, websiteSite } from "../website/info/site";
import { canonicalHost } from "./url";

/**
 * Platforms whose customers' sites are hosts under the platform's own domain
 * but which the public suffix list's private section does not name. Their
 * registrar holds the platform's domain, never a customer's site. Add one
 * when a reported host turns out to be such a tenant.
 */
const UNLISTED_PLATFORMS = [
	// Site builders and blog hosts.
	"flazio.online", // 21 reported hosts by 2026-11-24 (microsoftoutlook.flazio.online, …)
	"weebly.com",
	"weeblysite.com",
	"godaddysites.com",
	"jimdosite.com",
	"mystrikingly.com",
	"wordpress.com",
	"site123.me",
	"tilda.ws",
	"ukit.me",
	"webnode.page",
	"glitch.me",
	// Canva's published sites (<site>.my.canva.site) and Surge's static sites (<site>.surge.sh); `my.canva.site` first, so a site is not taken for `my`.
	"my.canva.site",
	"canva.site",
	"surge.sh",
	// Branded subdomain link shorteners (Short.io `*.s.gy`, `*.short.gy`): each subdomain is an independent tenant.
	"s.gy",
	"short.gy",
	// Hosting: Host.it's free development sites (<site>.sviluppo.host), Contabo's VPS/object storage endpoints, Cloudways app hosts.
	"sviluppo.host",
	"contabostorage.com",
	"contaboserver.net",
	"cloudwaysapps.com",
	// Microsoft 365 tenants' SharePoint and OneDrive.
	"sharepoint.com",
	// SendGrid's per-customer click-tracking hosts (u<id>.ct.sendgrid.net).
	"ct.sendgrid.net",
	// Data stores and request endpoints kits send their data to: a Firebase Realtime Database (<project>-default-rtdb.firebaseio.com), a Pipedream workflow (eo<id>.m.pipedream.net).
	"firebaseio.com",
	"m.pipedream.net",
];

/**
 * The site a host belongs to: its registrable domain, where a platform's
 * tenant (`kit.pages.dev`, `kit.weebly.com`) counts as a site of its own,
 * with the platform named. An IP or a name under no public suffix is its own site.
 */
export function siteOf(hostname: string): { site: string; platform?: string } {
	const host = canonicalHost(hostname);
	const unlisted = UNLISTED_PLATFORMS.find((platform) => host.endsWith(`.${platform}`));
	if (unlisted) return { site: `${host.slice(0, -unlisted.length - 1).split(".").pop()}.${unlisted}`, platform: unlisted };
	const parsed = parse(host, { allowPrivateDomains: true });
	if (parsed.isIp || !parsed.domain) return { site: host };
	return parsed.isPrivate && parsed.publicSuffix ? { site: parsed.domain, platform: parsed.publicSuffix } : { site: parsed.domain };
}

/**
 * Which registration answers for a host. A registry holds only registered
 * domains (`.vip`'s RDAP answers 404 for trustwallet.com-info.vip and names
 * West263 for com-info.vip), so a host is looked up by its registered domain.
 * A platform's tenant (kit.github.io, bucket.s3.amazonaws.com, kit.weebly.com,
 * a sites.google.com site) is the tenant's site: the platform's registration
 * says nothing about who made it, and its registrar never takes it down.
 */
export type HostRegistration = { domain: string } | { platformTenant: string };

/** A host whose sites belong to many owners: a platform's tenant (kit.github.io) or a host whose tenants sit under a path (sites.google.com). */
export function isMultiTenantHost(hostname: string): boolean {
	const host = canonicalHost(hostname);
	return hasPathTenants(host) || siteOf(host).platform !== undefined;
}

/**
 * Two hosts are one owner's site: the same registrable site (a platform's
 * tenant with its own subdomains), and neither a host whose tenants sit
 * under a path: a form someone made on docs.google.com is not Google's own
 * site, though both are under google.com.
 */
export function isSameOwnedSite(a: string, b: string): boolean {
	const [first, second] = [canonicalHost(a), canonicalHost(b)];
	if (first === second) return true;
	return !hasPathTenants(first) && !hasPathTenants(second) && siteOf(first).site === siteOf(second).site;
}

/**
 * A host that is a platform itself rather than one business: a host whose
 * tenants sit under a path (`sites.google.com`), a private suffix of the
 * public suffix list (`myshopify.com`, `pages.dev`, `onrender.com`,
 * `up.railway.app`), or a platform the list misses (`weebly.com`). It never
 * is a party, and its registration is never an operator's.
 */
export function isPlatformHost(hostname: string): boolean {
	const host = canonicalHost(hostname);
	return hasPathTenants(host) || UNLISTED_PLATFORMS.includes(host) || getPublicSuffix(host, { allowPrivateDomains: true }) === host;
}

/**
 * Undefined for an IP or a name under no public suffix. `domain` is the one
 * answer to "a registrable domain some operator registered": a platform's
 * tenant and a platform host itself are `platformTenant`, never a domain.
 */
export function hostRegistration(hostname: string): HostRegistration | undefined {
	const host = canonicalHost(hostname);
	if (hasPathTenants(host)) return { platformTenant: host };
	const domain = registrableDomain(host);
	if (!domain) return undefined;
	// `up.railway.app` is registered under railway.app, `onrender.com` is Render's own: neither is an operator's domain.
	if (isPlatformHost(host)) return { platformTenant: host };
	const { site, platform } = siteOf(host);
	return platform ? { platformTenant: site } : { domain };
}

/**
 * The group of sites one registration answers for, which one takedown at the
 * registrar ends: a host's registrable domain (every subdomain of slon10.to
 * is slon10.to's). A platform's tenant (kit.pages.dev, a sites.google.com
 * site, kit.weebly.com) is a group of its own, its own subdomains with it,
 * and so is an IP or a name under no public suffix. `domain` is set only for
 * a registrable domain.
 */
export type SiteGroup = { key: string; domain?: string };

/**
 * Open-redirector URLs on major platforms whose destination sits in a query
 * parameter rather than the path (e.g. `apis.google.com/additnow/l?__lu=…`,
 * `google.com/url?q=…`, `google.com/share.google?q=…`). Grouping these by
 * `google.com` would serialize and merge completely unrelated phishing cases.
 */
function openRedirectorGroupKey(parsed: URL): string | undefined {
	const host = canonicalHost(parsed.hostname);
	const path = parsed.pathname.toLowerCase();
	let param: string | null = null;
	if (host === "apis.google.com" && path === "/additnow/l") {
		param = parsed.searchParams.get("__lu");
	} else if ((host === "google.com" || host === "www.google.com") && (path === "/url" || path === "/share.google")) {
		param = parsed.searchParams.get("q") ?? parsed.searchParams.get("url");
	} else {
		return undefined;
	}
	const trimmed = param?.trim();
	if (!trimmed) return undefined;
	try {
		const target = new URL(trimmed);
		if (target.protocol === "http:" || target.protocol === "https:") {
			return `${host}${path}->${siteGroupOf(target).key}`;
		}
	} catch {
		// Fall through to query token key (e.g. google.com/share.google?q=<token>).
	}
	return `${host}${path}?${trimmed.slice(0, 120)}`;
}

export function siteGroupOf(url: string | URL): SiteGroup {
	const parsed = typeof url === "string" ? new URL(url) : url;
	const redirectorKey = openRedirectorGroupKey(parsed);
	if (redirectorKey) return { key: redirectorKey };
	const registration = hostRegistration(parsed.hostname);
	if (!registration) return { key: websiteSite(parsed) };
	if ("domain" in registration) return { key: registration.domain, domain: registration.domain };
	return { key: hasPathTenants(canonicalHost(parsed.hostname)) ? websiteSite(parsed) : registration.platformTenant };
}
