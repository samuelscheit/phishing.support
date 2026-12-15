/**
 * Hosts that serve many unrelated sites under one hostname. Each site is owned
 * by whoever controls a leading path prefix, so the hostname alone would merge
 * every tenant into one case. Subdomain-based platforms (github.io, pages.dev,
 * …) need no entry: their tenants already have their own hostnames.
 */
type PathTenantRule = {
	/** Leading path segments that name one tenant. */
	segments: number | ((path: readonly string[]) => number);
	/** Whether the platform treats the tenant path case-insensitively. */
	caseInsensitive?: boolean;
	/** Where the platform serves its own code and pages, a path no tenant controls: a URL there is no tenant's. */
	platform?: RegExp;
};

/** Google's own frontend files: `/static/…` (Apps Script's runtime `/static/macros/client/js/…`, Docs' and Forms' clients) and `/_/…`. */
const GOOGLE_FRONTEND: RegExp = /^\/(?:static|_)\//;

/** One opaque code per link: `/<code>`. */
const SHORT_LINK: PathTenantRule = { segments: 1 };

const PATH_TENANT_HOSTS: Record<string, PathTenantRule> = {
	// `/view/<site>`, `/<workspace-domain>/<site>`, `/site/<site>`.
	"sites.google.com": { segments: 2, caseInsensitive: true, platform: GOOGLE_FRONTEND },
	// `/forms/d/<id>`, `/document/d/<id>`, and published `/forms/d/e/<id>`.
	"docs.google.com": { segments: (path) => (path[1] === "d" ? (path[2] === "e" ? 4 : 3) : 1), platform: GOOGLE_FRONTEND },
	// `/file/d/<id>`, `/drive/folders/<id>`.
	"drive.google.com": { segments: 3, platform: GOOGLE_FRONTEND },
	// `/macros/s/<deployment>`.
	"script.google.com": { segments: 3, platform: GOOGLE_FRONTEND },
	// `/<bucket>` and `/v0/b/<bucket>`.
	"storage.googleapis.com": { segments: 1 },
	"firebasestorage.googleapis.com": { segments: 3 },
	"s3.amazonaws.com": { segments: 1 },
	// `/<user>`.
	"github.com": { segments: 1, caseInsensitive: true },
	"gist.github.com": { segments: 1, caseInsensitive: true },
	"raw.githubusercontent.com": { segments: 1, caseInsensitive: true },
	"gitlab.com": { segments: 1, caseInsensitive: true },
	// `/ipfs/<cid>`.
	"ipfs.io": { segments: 2 },
	"cloudflare-ipfs.com": { segments: 2 },
	"t.me": { segments: 1, caseInsensitive: true },
	"linktr.ee": { segments: 1, caseInsensitive: true },
	"telegra.ph": { segments: 1 },
	// Request bins, form backends, and webhook catchers kits post their data to: `/<token>`, `/f/<form>`, `/hooks/catch/<account>/<hook>`.
	"webhook.site": { segments: 1 },
	"formspree.io": { segments: 2 },
	"formsubmit.co": { segments: 1 },
	"getform.io": { segments: 2 },
	"usebasin.com": { segments: 2 },
	"hooks.zapier.com": { segments: 4 },
	"bit.ly": SHORT_LINK,
	"tinyurl.com": SHORT_LINK,
	"t.co": SHORT_LINK,
	"goo.gl": SHORT_LINK,
	"maps.app.goo.gl": SHORT_LINK,
	"share.google": SHORT_LINK,
	"g.co": SHORT_LINK,
	"forms.gle": SHORT_LINK,
	"lnkd.in": SHORT_LINK,
	"rebrand.ly": SHORT_LINK,
	"buff.ly": SHORT_LINK,
	"v.gd": SHORT_LINK,
	"clck.ru": SHORT_LINK,
	"surl.li": SHORT_LINK,
	"is.gd": SHORT_LINK,
	"cutt.ly": SHORT_LINK,
	"rb.gy": SHORT_LINK,
	"t.ly": SHORT_LINK,
	"ow.ly": SHORT_LINK,
	"tiny.cc": SHORT_LINK,
	"shorturl.at": SHORT_LINK,
	"s.id": SHORT_LINK,
	"qrco.de": SHORT_LINK,
};

const TRUSTPILOT_REVIEW_RULE: PathTenantRule = {
	segments: (path) => (path[0]?.toLowerCase() === "review" && path[1] ? 2 : 0),
	caseInsensitive: true,
};

function pathTenantRuleFor(hostname: string): PathTenantRule | undefined {
	if (Object.hasOwn(PATH_TENANT_HOSTS, hostname)) return PATH_TENANT_HOSTS[hostname];
	if (hostname === "trustpilot.com" || hostname.endsWith(".trustpilot.com")) return TRUSTPILOT_REVIEW_RULE;
	return undefined;
}

export function hasPathTenants(hostname: string): boolean {
	return pathTenantRuleFor(hostname) !== undefined;
}

/**
 * The site a URL belongs to: its hostname, extended by the owning path prefix
 * on a shared host (`sites.google.com/view/<site>`). One site is one case and
 * one reported target; two sites never share either.
 */
export function websiteSite(url: string | URL): string {
	const parsed = typeof url === "string" ? new URL(url) : url;
	const rule = pathTenantRuleFor(parsed.hostname);
	if (!rule || rule.platform?.test(parsed.pathname)) return parsed.hostname;
	const path = parsed.pathname.split("/").filter(Boolean);
	const count = typeof rule.segments === "number" ? rule.segments : rule.segments(path);
	if (count <= 0) return parsed.hostname;
	const tenant = path.slice(0, count).join("/");
	if (!tenant) return parsed.hostname;
	return `${parsed.hostname}/${rule.caseInsensitive ? tenant.toLowerCase() : tenant}`;
}

/**
 * Whether a URL is a path-tenant platform's own (`websiteSite` names no
 * tenant): Apps Script's runtime on script.google.com, which every Apps
 * Script app loads. No tenant made it, so it says nothing about who runs a site.
 */
export function isPlatformOwnUrl(url: string | URL): boolean {
	const parsed = typeof url === "string" ? new URL(url) : url;
	return hasPathTenants(parsed.hostname) && websiteSite(parsed) === parsed.hostname;
}

export function isSameWebsite(a: string | URL, b: string | URL): boolean {
	return websiteSite(a) === websiteSite(b);
}

/** The site of a stored URL for display, or null when it does not parse. */
export function websiteSiteName(rawUrl: string | undefined): string | null {
	if (!rawUrl) return null;
	try {
		return websiteSite(rawUrl);
	} catch {
		return null;
	}
}

