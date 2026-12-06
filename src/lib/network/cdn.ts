import ipaddr from "ipaddr.js";

/**
 * Networks whose addresses serve many unrelated customers' sites, by what
 * they are:
 * - `cdn`: proxies sites rather than hosting them; an address there says
 *   nothing about where the site's server is.
 * - `cloud_edge`: a cloud's front ends that share their networks with the
 *   company's own hosting; an address there names the company, which also hosts.
 * - `shared_hosting`: site builders and shared web hosts that serve their
 *   customers' sites from common addresses; the address is the host's, and two
 *   sites on it need not have anything else in common.
 * - `cloud`: virtual servers and app platforms whose addresses are often
 *   shared behind one customer's or the provider's own proxy.
 * Amazon CloudFront shares AS16509 with EC2 and is told apart by its answer
 * instead (`platformOfResponse`), as are Vercel, Netlify and Webflow, which
 * serve from such shared networks too.
 */
type SharedNetworkKind = "cdn" | "cloud_edge" | "shared_hosting" | "cloud";

const SHARED_NETWORKS: ReadonlyArray<{ name: string; asns: readonly number[]; kind: SharedNetworkKind }> = [
	{ name: "Cloudflare", asns: [13335, 209242], kind: "cdn" },
	// Fastly also fronts GitHub Pages (185.199.108.0/22).
	{ name: "Fastly", asns: [54113], kind: "cdn" },
	// Akamai announces its edge from many networks (Akamai Technologies, Akamai International, its regional networks).
	{ name: "Akamai", asns: [12222, 16625, 16702, 17204, 18680, 18717, 20189, 20940, 21342, 21357, 21399, 22207, 22452, 23454, 23455, 23903, 24319, 26008, 30675, 31107, 31108, 31109, 31110, 31377, 33047, 33905, 34164, 34850, 35204, 35993, 35994, 36183, 39836, 43639, 55409, 55770], kind: "cdn" },
	// Google's and Microsoft's front ends (Firebase Hosting, Cloud CDN, Blogger, Sites; Azure Front Door, Azure CDN).
	{ name: "Google", asns: [15169, 396982], kind: "cloud_edge" },
	{ name: "Microsoft", asns: [8075], kind: "cloud_edge" },
	{ name: "bunny.net", asns: [200325], kind: "cdn" },
	{ name: "DDoS-Guard", asns: [57724], kind: "cdn" },
	{ name: "Qrator", asns: [200449], kind: "cdn" },
	{ name: "StormWall", asns: [59796], kind: "cdn" },
	{ name: "Imperva", asns: [19551], kind: "cdn" },
	{ name: "Sucuri", asns: [30148], kind: "cdn" },
	{ name: "StackPath", asns: [20446, 33438], kind: "cdn" },
	// Site builders (Shopify serves from Cloudflare's network).
	{ name: "Wix", asns: [58182], kind: "shared_hosting" },
	{ name: "Squarespace", asns: [53831], kind: "shared_hosting" },
	{ name: "WordPress.com", asns: [2635], kind: "shared_hosting" },
	// Shared web hosts, whose cheapest plans put thousands of sites on one address.
	{ name: "Hostinger", asns: [47583], kind: "shared_hosting" },
	{ name: "Namecheap", asns: [22612], kind: "shared_hosting" },
	{ name: "GoDaddy", asns: [26496, 398101], kind: "shared_hosting" },
	{ name: "Newfold Digital", asns: [46606, 19871], kind: "shared_hosting" },
	{ name: "IONOS", asns: [8560], kind: "shared_hosting" },
	{ name: "DreamHost", asns: [26347], kind: "shared_hosting" },
	{ name: "A2 Hosting", asns: [55293], kind: "shared_hosting" },
	{ name: "OVHcloud", asns: [16276], kind: "cloud" },
	{ name: "Hetzner", asns: [24940, 213230, 212317], kind: "cloud" },
	{ name: "DigitalOcean", asns: [14061], kind: "cloud" },
	{ name: "Linode", asns: [63949], kind: "cloud" },
	{ name: "Contabo", asns: [51167, 40021, 141995], kind: "cloud" },
	{ name: "Fly.io", asns: [40509], kind: "cloud" },
];

const NETWORK_BY_ASN: ReadonlyMap<number, { name: string; kind: SharedNetworkKind }> = new Map(SHARED_NETWORKS.flatMap(({ name, asns, kind }) => asns.map((asn) => [asn, { name, kind }] as const)));

/** The CDN an autonomous system belongs to, when the network only proxies: its address says nothing about where the origin is. */
export function cdnOfAsn(asn: number | undefined): string | undefined {
	const network = asn === undefined ? undefined : NETWORK_BY_ASN.get(asn);
	return network?.kind === "cdn" ? network.name : undefined;
}

/** The edge network a site is served through, by name: a CDN, or a cloud's front ends that also host. */
export function edgeOfAsn(asn: number | undefined): string | undefined {
	const network = asn === undefined ? undefined : NETWORK_BY_ASN.get(asn);
	return network && (network.kind === "cdn" || network.kind === "cloud_edge") ? network.name : undefined;
}

/**
 * Platforms' anycast addresses inside networks they share with others
 * (Amazon's AS16509 announces them): Vercel's A records and the addresses
 * `cname.vercel-dns.com` answers with, Netlify's apex load balancer.
 */
const PLATFORM_PREFIXES: ReadonlyArray<[string, string]> = [
	["76.76.21.0/24", "Vercel"],
	["66.33.60.0/24", "Vercel"],
	["75.2.60.0/24", "Netlify"],
];

const parsedPlatformPrefixes = PLATFORM_PREFIXES.map(([prefix, name]) => [ipaddr.parseCIDR(prefix), name] as const);

/**
 * The network or platform by name when an address serves many unrelated
 * customers' sites (a CDN, a cloud's front ends, a site builder or shared
 * web host, a platform's anycast address): two sites on it share nothing
 * else. Undefined for an address that may be one customer's own server.
 */
export function sharedAddressNetwork(ip: string, asns: readonly number[]): string | undefined {
	const byAsn = asns.map((asn) => NETWORK_BY_ASN.get(asn)?.name).find(Boolean);
	if (byAsn) return byAsn;
	if (!ipaddr.isValid(ip)) return undefined;
	const address = ipaddr.process(ip);
	return parsedPlatformPrefixes.find(([range]) => address.kind() === range[0].kind() && address.match(range))?.[1];
}

/** Platforms that front sites from networks they share with others, named by the `Server` header they answer with. */
const CDN_SERVERS: ReadonlyArray<[RegExp, string]> = [
	[/^cloudfront$/i, "Amazon CloudFront"],
	[/^vercel$/i, "Vercel"],
	[/^netlify$/i, "Netlify"],
];

/** The platform that answered for a site, by its `Server` header; undefined for an origin server. */
export function cdnOfServer(server: string | undefined): string | undefined {
	const name = server?.trim();
	return name ? CDN_SERVERS.find(([pattern]) => pattern.test(name))?.[1] : undefined;
}

/** Reverse proxies that hide a site's server, by the `Server` header they answer with. */
const PROXY_SERVERS: ReadonlyArray<[RegExp, string]> = [
	[/^cloudflare$/i, "Cloudflare"],
	[/^qrator/i, "Qrator"],
	[/^ddos-guard/i, "DDoS-Guard"],
	[/^stormwall/i, "StormWall"],
	[/^cloudfront$/i, "Amazon CloudFront"],
];

/**
 * The reverse proxy that answered instead of a site's own server: its
 * `cf-ray` header or `Server` name. A request sent straight to an address
 * that comes back through a proxy did not reach an origin.
 */
export function proxyOfResponse(headers: Headers): string | undefined {
	if (headers.has("cf-ray")) return "Cloudflare";
	const server = headers.get("server")?.trim();
	return server ? PROXY_SERVERS.find(([pattern]) => pattern.test(server))?.[1] : undefined;
}

/** Headers only a hosting platform's front end sets on the sites it serves. */
const PLATFORM_HEADERS: ReadonlyArray<[string, string]> = [
	["x-vercel-id", "Vercel"],
	["x-nf-request-id", "Netlify"],
	["x-wf-page-id", "Webflow"],
	["x-wix-request-id", "Wix"],
	["x-shopid", "Shopify"],
	["x-github-request-id", "GitHub Pages"],
	["x-amz-cf-id", "Amazon CloudFront"],
	["fly-request-id", "Fly.io"],
];

/** Headers whose value names the platform that routed the request. */
const PLATFORM_HEADER_VALUES: ReadonlyArray<[string, RegExp, string]> = [
	["via", /\bvegur\b/i, "Heroku"],
];

/** Platforms that answer with a `Server` header of their own beyond those CDNs. */
const PLATFORM_SERVERS: ReadonlyArray<[RegExp, string]> = [
	[/^squarespace$/i, "Squarespace"],
	[/^github\.com$/i, "GitHub Pages"],
	[/^pepyaka/i, "Wix"],
	[/^cloudflare$/i, "Cloudflare"],
	[/^fly\//i, "Fly.io"],
	[/^heroku/i, "Heroku"],
];

/** The hosting platform or CDN that answered a request for a site, by the headers it set; undefined for a site's own server. */
export function platformOfResponse(headers: Headers): string | undefined {
	const server = headers.get("server")?.trim();
	return cdnOfServer(server)
		?? (server ? PLATFORM_SERVERS.find(([pattern]) => pattern.test(server))?.[1] : undefined)
		?? PLATFORM_HEADERS.find(([name]) => headers.has(name))?.[1]
		?? PLATFORM_HEADER_VALUES.find(([name, pattern]) => pattern.test(headers.get(name) ?? ""))?.[2];
}
