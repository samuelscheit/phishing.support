import { describe, expect, test } from "bun:test";
import type dns from "node:dns/promises";

import { assertPublicDnsHost } from "../../abuse/security/security";
import { browserUserAgent } from "../../network/service_identity";
import type { DomainRegistration } from "../info/domain_registration";
import type { VisitDataSent, WebsiteSiteClassification } from "../types";
import { brandAffiliationCheck, brandOwnedEndpoints, brandOwnSiteVerdict, withBrandOwnership, type BrandAffiliationCheck, type BrandAffiliationDependencies } from "./brand_affiliation";
import { validateWebsiteSiteClassification } from "./classification";

/**
 * DialogPay as it answered on 2026-11-30, when its own dialogpay.net was
 * reported as a DialogPay lookalike (case 382288122546756522): dialogpay.com's
 * Register button leads to dialogpay.net, both are served from one EC2
 * address, and the API the pages post to, dialog-pay.com, is on another.
 */
const OFFICIAL = "https://dialogpay.com/";
const DIALOGPAY_HOME = `<!doctype html><html><head><title>DialogPay - Payments made simple</title>
<link rel="stylesheet" href="/assets/app.css"><script src="https://dialogpay.com/assets/app.js"></script></head>
<body><header><nav><a href="/">Home</a><a href="/pricing">Pricing</a>
<a class="btn" href="https://dialogpay.net/register">Register</a><a href="https://www.dialogpay.net/register/">Get started</a></nav></header>
<main><h1>Accept payments in minutes</h1><p>DialogPay connects your shop to every major card network.</p></main>
<footer><p>© 2026 DialogPay</p></footer></body></html>`;

const ADDRESSES: Record<string, string[]> = {
	"dialogpay.com": ["100.25.19.69"],
	"dialogpay.net": ["100.25.19.69"],
	"dialog-pay.com": ["52.44.50.162"],
};
const AWS_EC2 = 14618;
const NOW = Date.parse("2026-11-30T09:00:00Z");
/** dialogpay.com, registered at Namecheap on 2022-06-20 behind a privacy service. */
const DIALOGPAY_COM: DomainRegistration = { domain: "dialogpay.com", registrar: "NameCheap, Inc.", brandProtectionRegistrar: false, registered: "2022-06-20" };
/** What every check needs to take the official site's word: its domain's registration, the day, the top list. */
const ESTABLISHED = { domainRegistration: async (host: string) => (host === "dialogpay.com" ? DIALOGPAY_COM : undefined), now: () => NOW, popularDomains: async () => new Set<string>() } satisfies BrandAffiliationDependencies;

type Network = {
	pages?: Record<string, Response | (() => Response | Promise<Response>)>;
	addresses?: Record<string, string[]>;
	asns?: Record<string, number[]>;
	certificates?: Record<string, string[]>;
	registrations?: Record<string, DomainRegistration>;
};

/** The check against a scripted network, recording every request it made. */
function stubbed(network: Network = {}, overrides: BrandAffiliationDependencies = {}) {
	const requests: string[] = [];
	const resolved: string[] = [];
	const probed: string[] = [];
	const pages = network.pages ?? { [OFFICIAL]: () => html(DIALOGPAY_HOME) };
	const check = brandAffiliationCheck({
		assertPublicHost: async () => undefined,
		fetch: async (input, init) => {
			requests.push(String(input));
			// The brand's site is read as a browser reads it.
			expect(new Headers(init?.headers).get("user-agent")).toBe(browserUserAgent);
			const page = pages[String(input)];
			if (!page) throw new Error(`unexpected request to ${String(input)}`);
			return typeof page === "function" ? page() : page;
		},
		resolveAddresses: async (host) => {
			resolved.push(host);
			return (network.addresses ?? ADDRESSES)[host] ?? [];
		},
		ipNetwork: async (ip) => ({ asns: network.asns?.[ip] ?? [AWS_EC2] }),
		certificateNames: async (ip, host) => {
			probed.push(`${ip} ${host}`);
			return network.certificates?.[host];
		},
		now: () => NOW,
		popularDomains: async () => new Set<string>(),
		domainRegistration: async (host) => ({ "dialogpay.com": DIALOGPAY_COM, ...network.registrations })[host],
		...overrides,
	});
	return { check, requests, resolved, probed };
}

function html(body: string, headers: Record<string, string> = {}): Response {
	return new Response(body, { status: 200, headers: { "content-type": "text/html", server: "nginx/1.30.6", ...headers } });
}

const homeWith = (body: string) => ({ [OFFICIAL]: () => html(`<html><body>${body}</body></html>`) });

describe("a host the brand's official site links to", () => {
	test("dialogpay.net, the target of dialogpay.com's own Register button, is DialogPay's", async () => {
		const { check, requests } = stubbed();
		expect(await check("dialogpay.net", OFFICIAL)).toEqual({ signal: "backlink", evidence: "https://dialogpay.com/ links to it (https://dialogpay.net/register)" });
		// The link decides: nothing else is looked up.
		expect(requests).toEqual([OFFICIAL]);
		expect(await check("www.dialogpay.net", OFFICIAL)).toMatchObject({ signal: "backlink" });
	});

	test("a form that posts to the host and a canonical or alternate address count; a stylesheet link does not", async () => {
		expect(await stubbed({ pages: homeWith(`<form action="https://login.brand-accounts.com/session" method="post"><input name="email"></form>`), addresses: {} }).check("brand-accounts.com", OFFICIAL)).toMatchObject({ signal: "backlink" });
		expect(await stubbed({ pages: { [OFFICIAL]: () => html(`<html><head><link rel="alternate" hreflang="de" href="https://brand.de/"></head></html>`) }, addresses: {} }).check("brand.de", OFFICIAL)).toMatchObject({ signal: "backlink" });
		expect(await stubbed({ pages: { [OFFICIAL]: () => html(`<html><head><link rel="stylesheet" href="https://brand-cdn.com/site.css"></head></html>`) }, addresses: {} }).check("brand-cdn.com", OFFICIAL)).toBeUndefined();
	});

	test("the brand's home page redirecting to the host makes it the brand's", async () => {
		const { check } = stubbed({
			pages: {
				[OFFICIAL]: () => new Response(null, { status: 301, headers: { location: "https://www.dialogpay.net/" } }),
				"https://www.dialogpay.net/": () => html("<html><body>DialogPay</body></html>"),
			},
		});
		expect(await check("dialogpay.net", OFFICIAL)).toEqual({ signal: "backlink", evidence: "https://dialogpay.com/ redirects to it (https://www.dialogpay.net/)" });
	});

	test("a domain the official site names only in its text is not linked", async () => {
		const { check } = stubbed({ pages: homeWith("<p>Our customers also know us as dialogpay.net and https://dialogpay.net/register.</p>"), addresses: {} });
		expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
	});

	test("a link in a warning about fake sites, in any of the brand's languages, is not the brand's", async () => {
		const warnings = [
			`<div class="alert"><p>Beware of fake sites such as <a href="https://dialogpay.net/">dialogpay.net</a>.</p></div>`,
			`<a href="https://dialogpay.net/" title="Known phishing site">dialogpay.net</a>`,
			`<section><h3>Scam websites</h3><ul><li><a href="https://dialogpay.net/">dialogpay.net</a></li><li><a href="https://dialogpay.org/">dialogpay.org</a></li></ul></section>`,
			`<p>Wir sind nicht verbunden mit <a href="https://dialogpay.net/">dialogpay.net</a>.</p>`,
			`<p>Attention aux arnaques : <a href="https://dialogpay.net/">dialogpay.net</a></p>`,
			`<p>Cuidado con sitios falsos: <a href="https://dialogpay.net/">dialogpay.net</a></p>`,
			`<p>Осторожно, мошенники: <a href="https://dialogpay.net/">dialogpay.net</a></p>`,
			`<p>请注意诈骗网站 <a href="https://dialogpay.net/">dialogpay.net</a></p>`,
			`<p>DialogPay is not affiliated with <a href="https://dialogpay.net/">this site</a>.</p>`,
		];
		for (const warning of warnings) {
			const { check } = stubbed({ pages: homeWith(`<nav><a href="/">Home</a></nav><main><h1>DialogPay</h1>${warning}</main>`), addresses: {} });
			expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
		}
	});

	test("a warning elsewhere on a long page does not taint a link far from it", async () => {
		const filler = "<p>" + "DialogPay connects every shop to every card network. ".repeat(20) + "</p>";
		const { check } = stubbed({ pages: homeWith(`<header><a href="https://dialogpay.net/register">Register</a></header><main>${filler}<p>Report phishing to security@dialogpay.com.</p></main>`) });
		expect(await check("dialogpay.net", OFFICIAL)).toMatchObject({ signal: "backlink" });
	});

	test("a link to a platform tenant's neighbour is not a link to the tenant", async () => {
		const { check } = stubbed({ pages: homeWith(`<a href="https://brand.github.io/docs">Docs</a>`) });
		expect(await check("kit.github.io", OFFICIAL)).toBeUndefined();
		expect(await check("brand.github.io", OFFICIAL)).toMatchObject({ signal: "backlink" });
	});
});

describe("a host served from the brand's own address", () => {
	const noLink = homeWith("<h1>DialogPay</h1>");

	test("one dedicated EC2 address for both makes the host the brand's", async () => {
		const { check } = stubbed({ pages: noLink });
		expect(await check("dialogpay.net", OFFICIAL)).toEqual({ signal: "shared_address", evidence: "it is served from 100.25.19.69 (AS14618), the same address as dialogpay.com, which no hosting platform shares" });
		// The API host on another address is not shown to be the brand's by its address.
		expect(await check("dialog-pay.com", OFFICIAL)).toBeUndefined();
	});

	test("an address of a CDN, a site builder or a shared host proves nothing", async () => {
		for (const [ip, asn] of [["104.21.32.1", 13335], ["185.230.63.107", 58182], ["198.185.159.144", 53831], ["185.199.108.153", 54113], ["145.14.144.1", 47583]] as const) {
			const { check } = stubbed({ pages: noLink, addresses: { "dialogpay.com": [ip], "dialogpay.net": [ip] }, asns: { [ip]: [asn] } });
			expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
		}
	});

	test("Vercel's and Netlify's anycast addresses in Amazon's network prove nothing", async () => {
		for (const ip of ["76.76.21.21", "66.33.60.193", "75.2.60.5"]) {
			const { check } = stubbed({ pages: noLink, addresses: { "dialogpay.com": [ip], "dialogpay.net": [ip] }, asns: { [ip]: [16509] } });
			expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
		}
	});

	test("a brand site a platform answers for, by its headers, shares its address with the platform's other customers", async () => {
		for (const headers of <Array<Record<string, string>>>[{ server: "Vercel" }, { "x-nf-request-id": "01M8" }, { "x-wf-page-id": "aGKU" }, { server: "Squarespace" }, { server: "cloudflare" }, { "x-amz-cf-id": "abc" }]) {
			const { check, resolved } = stubbed({ pages: { [OFFICIAL]: () => html("<h1>DialogPay</h1>", headers) } });
			expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
			expect(resolved).toEqual([]);
		}
	});

	test("a private address both resolve to is no evidence", async () => {
		const { check } = stubbed({ pages: noLink, addresses: { "dialogpay.com": ["10.0.0.5"], "dialogpay.net": ["10.0.0.5"] } });
		expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
	});

	test("an address whose network cannot be looked up is no evidence", async () => {
		const { check } = stubbed({ pages: noLink }, { ipNetwork: async () => { throw new Error("RIPEstat is down"); } });
		expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
	});

	test("without the brand's home page nothing tells a platform's address from a dedicated one", async () => {
		const { check, resolved } = stubbed({ pages: { [OFFICIAL]: () => new Response("busy", { status: 503 }) } });
		expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
		expect(resolved).toEqual([]);
	});
});

describe("a host whose certificate or registration is the brand's", () => {
	const noLink = homeWith("<h1>Brand</h1>");
	const apart = { "dialogpay.com": ["100.25.19.69"], "dialogpay.net": ["3.3.3.3"] };

	test("a publicly trusted certificate covering both domains makes the host the brand's", async () => {
		const { check, probed } = stubbed({ pages: noLink, addresses: apart, certificates: { "dialogpay.net": ["dialogpay.net", "www.dialogpay.net", "*.dialogpay.com", "dialogpay.com"] } });
		expect(await check("dialogpay.net", OFFICIAL)).toEqual({ signal: "shared_certificate", evidence: "the publicly trusted certificate it presents at 3.3.3.3 also covers dialogpay.com" });
		expect(probed).toEqual(["3.3.3.3 dialogpay.net"]);
	});

	test("a certificate of the host alone, an untrusted one, or one on a CDN proves nothing", async () => {
		expect(await stubbed({ pages: noLink, addresses: apart, certificates: { "dialogpay.net": ["dialogpay.net", "www.dialogpay.net"] } }).check("dialogpay.net", OFFICIAL)).toBeUndefined();
		// A self-signed certificate can name anything: the probe returns nothing for it.
		expect(await stubbed({ pages: noLink, addresses: apart }).check("dialogpay.net", OFFICIAL)).toBeUndefined();
		const onCloudflare = stubbed({ pages: noLink, addresses: { "dialogpay.com": ["100.25.19.69"], "dialogpay.net": ["104.21.32.1"] }, asns: { "104.21.32.1": [13335] }, certificates: { "dialogpay.net": ["dialogpay.net", "dialogpay.com"] } });
		expect(await onCloudflare.check("dialogpay.net", OFFICIAL)).toBeUndefined();
		expect(onCloudflare.probed).toEqual([]);
	});

	test("one disclosed registrant at one registrar for both domains makes the host the brand's", async () => {
		const amazon = { domain: "", registrar: "MarkMonitor", brandProtectionRegistrar: true, registrant: "Amazon Technologies, Inc.", registered: "1994-11-01" };
		const { check } = stubbed({ pages: { "https://aws.amazon.com/": () => html("<h1>AWS</h1>") }, addresses: {}, registrations: { "signin.amazonaws-us-gov.com": { ...amazon, domain: "amazonaws-us-gov.com" }, "aws.amazon.com": { ...amazon, registrant: "Amazon Technologies Inc", domain: "amazon.com" } } });
		expect(await check("signin.amazonaws-us-gov.com", "https://aws.amazon.com/")).toEqual({ signal: "same_registrant", evidence: "its domain and amazon.com are both registered to Amazon Technologies Inc at MarkMonitor" });
	});

	test("a registrant name alone, at another registrar, or a tenant of a platform proves nothing", async () => {
		const registration = (registrar: string, registrant?: string): DomainRegistration => ({ domain: "x", registrar, brandProtectionRegistrar: false, registered: "2022-06-20", ...(registrant ? { registrant } : {}) });
		const noAddresses = { pages: noLink, addresses: {} };
		expect(await stubbed({ ...noAddresses, registrations: { "dialogpay.net": registration("GoDaddy.com, LLC", "DialogPay Inc"), "dialogpay.com": registration("NameCheap, Inc.", "DialogPay Inc") } }).check("dialogpay.net", OFFICIAL)).toBeUndefined();
		expect(await stubbed({ ...noAddresses, registrations: { "dialogpay.net": registration("GoDaddy.com, LLC"), "dialogpay.com": registration("GoDaddy.com, LLC") } }).check("dialogpay.net", OFFICIAL)).toBeUndefined();
		// A platform's tenant shares the platform's registration, addresses and certificate with every other tenant.
		const tenant = stubbed({ pages: { "https://github.com/": () => html("<h1>GitHub</h1>") }, addresses: { "kit.github.io": ["185.199.108.153"], "github.com": ["185.199.108.153"] }, asns: { "185.199.108.153": [36459] }, registrations: { "kit.github.io": { platformTenant: "kit.github.io" }, "github.com": { domain: "github.com", registrar: "MarkMonitor", brandProtectionRegistrar: true, registrant: "GitHub, Inc.", registered: "2007-10-09" } } });
		expect(await tenant.check("kit.github.io", "https://github.com/")).toBeUndefined();
		expect(tenant.resolved).toEqual([]);
	});
});

describe("only an established official site vouches for a host", () => {
	test("an official domain registered less than a year ago, or whose registration is unknown, vouches for nothing: a kit's other domain may have been named as the brand's", async () => {
		const fresh = stubbed({ registrations: { "dialogpay.com": { ...DIALOGPAY_COM, registered: "2026-10-02" } } });
		expect(await fresh.check("dialogpay.net", OFFICIAL)).toBeUndefined();
		expect(fresh.requests).toEqual([]);
		expect(await fresh.check("api.dialogpay.com", OFFICIAL)).toBeUndefined();
		expect(await stubbed({}, { domainRegistration: async () => undefined }).check("dialogpay.net", OFFICIAL)).toBeUndefined();
		expect(await stubbed({}, { domainRegistration: async () => { throw new Error("RDAP is down"); } }).check("dialogpay.net", OFFICIAL)).toBeUndefined();
		// A year to the day is long enough.
		expect(await stubbed({ registrations: { "dialogpay.com": { ...DIALOGPAY_COM, registered: "2025-11-30" } } }).check("dialogpay.net", OFFICIAL)).toMatchObject({ signal: "backlink" });
	});

	test("a well-known official site needs no registration date", async () => {
		const { check } = stubbed({}, { domainRegistration: async () => undefined, popularDomains: async () => new Set(["dialogpay.com"]) });
		expect(await check("dialogpay.net", OFFICIAL)).toMatchObject({ signal: "backlink" });
		// The top list failing to load leaves only the registration to go by.
		expect(await stubbed({}, { domainRegistration: async () => undefined, popularDomains: async () => { throw new Error("Tranco is down"); } }).check("dialogpay.net", OFFICIAL)).toBeUndefined();
	});
});

describe("the check never decides on what it could not read", () => {
	test("an official site that fails or times out leaves the question open", async () => {
		expect(await stubbed({ pages: { [OFFICIAL]: () => { throw new Error("connection reset"); } } }).check("dialogpay.net", OFFICIAL)).toBeUndefined();
		const stalled = stubbed({ pages: { [OFFICIAL]: () => new Promise<Response>(() => undefined) } }, { httpTimeoutMs: 20 });
		expect(await stalled.check("dialogpay.net", OFFICIAL)).toBeUndefined();
		expect(stalled.resolved).toEqual([]);
	});

	test("a check that runs past its budget decides nothing", async () => {
		const { check } = stubbed({}, { checkTimeoutMs: 20, domainRegistration: () => new Promise(() => undefined), fetch: async () => html("<h1>DialogPay</h1>") });
		expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
	});

	test("an official address that resolves to a private network is never requested", async () => {
		const requests: string[] = [];
		const privateLookup = (async () => [{ address: "10.0.0.7", family: 4 }]) as unknown as typeof dns.lookup;
		const check = brandAffiliationCheck({
			...ESTABLISHED,
			assertPublicHost: (host) => assertPublicDnsHost(host, privateLookup),
			fetch: async (input) => {
				requests.push(String(input));
				return html(DIALOGPAY_HOME);
			},
			resolveAddresses: async () => ["10.0.0.7"],
			ipNetwork: async () => ({ asns: [AWS_EC2] }),
			certificateNames: async () => ["dialogpay.net", "dialogpay.com"],
		});
		expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
		expect(requests).toEqual([]);
	});

	test("a redirect of the official site to a private or plain-http address is not followed", async () => {
		for (const location of ["https://internal.dialogpay.com/", "http://dialogpay.com/", "https://dialogpay.com:8443/"]) {
			const requests: string[] = [];
			const check = brandAffiliationCheck({
				...ESTABLISHED,
				assertPublicHost: async (host) => {
					if (host === "internal.dialogpay.com") throw new Error("The destination resolves to a non-public network address.");
				},
				fetch: async (input) => {
					requests.push(String(input));
					return new Response(null, { status: 302, headers: { location } });
				},
				resolveAddresses: async () => [],
			});
			expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
			expect(requests).toEqual([OFFICIAL]);
		}
	});

	test("an oversized home page is not read", async () => {
		const { check } = stubbed({ pages: { [OFFICIAL]: () => html(`<a href="https://dialogpay.net/">x</a>${" ".repeat(2 * 1024 * 1024)}`) }, addresses: {} });
		expect(await check("dialogpay.net", OFFICIAL)).toBeUndefined();
	});

	test("the official home page is read once for the page and every endpoint it is checked for", async () => {
		const { check, requests } = stubbed({ pages: homeWith("<h1>DialogPay</h1>"), addresses: {} });
		await check("dialogpay.net", OFFICIAL);
		await check("dialog-pay.com", OFFICIAL);
		expect(requests).toEqual([OFFICIAL]);
	});
});

const PHISHING: WebsiteSiteClassification = { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to DialogPay", impersonatedBrand: { name: "DialogPay", officialUrl: OFFICIAL } };

/** A check that answers from a table and records what it was asked. */
function scripted(owned: Record<string, string> = {}) {
	const calls: string[] = [];
	const check: BrandAffiliationCheck = async (host, officialUrl) => {
		calls.push(`${host} ${officialUrl}`);
		const evidence = owned[`${host} ${officialUrl}`];
		return evidence ? { signal: "backlink", evidence } : undefined;
	};
	return { check, calls };
}

describe("a phishing verdict on the brand's own domain", () => {
	test("becomes benign with why", async () => {
		const { check } = scripted({ [`dialogpay.net ${OFFICIAL}`]: "https://dialogpay.com/ links to it (https://dialogpay.net/register)" });
		expect(await brandOwnSiteVerdict(PHISHING, "https://dialogpay.net/login", check)).toEqual({
			finding: "benign",
			brandOwnSite: { signal: "backlink", evidence: "https://dialogpay.com/ links to it (https://dialogpay.net/register)", brand: "DialogPay", officialUrl: OFFICIAL },
		});
	});

	test("stays phishing when nothing decides, and other verdicts or brandless phishing are never checked", async () => {
		const { check, calls } = scripted();
		expect(await brandOwnSiteVerdict(PHISHING, "https://dialogpay-verify.com/login", check)).toBe(PHISHING);
		const { impersonatedBrand: _, ...brandless } = PHISHING;
		expect(await brandOwnSiteVerdict(brandless, "https://dialogpay-verify.com/login", check)).toBe(brandless);
		expect(await brandOwnSiteVerdict({ finding: "malware", evidenceQuote: "curl x | sh" }, "https://dialogpay-verify.com/", check)).toMatchObject({ finding: "malware" });
		expect(calls).toEqual([`dialogpay-verify.com ${OFFICIAL}`]);
	});

	test("a subdomain of the brand's own domain never reaches the check: the validated finding names no brand for it", async () => {
		const answer = { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to DialogPay", collectionFieldRefs: [], hiddenFrameRef: "", mobileHandoff: false, impersonatedBrand: "DialogPay", brandOfficialUrl: "https://www.dialogpay.com" };
		const validated = validateWebsiteSiteClassification(answer, { text: "Sign in to DialogPay", html: "<p>Sign in to DialogPay</p>", url: "https://login.dialogpay.com/" });
		expect(validated.impersonatedBrand).toBeUndefined();
		const { check, calls } = scripted();
		expect(await brandOwnSiteVerdict(validated, "https://login.dialogpay.com/", check)).toBe(validated);
		expect(calls).toEqual([]);
	});
});

describe("where a site sent the synthetic values", () => {
	const sent = (url: string, sameSite = false): VisitDataSent => ({ url, method: "POST", fields: ["email", "password"], sameSite });

	test("a host of the brand a phishing kit relays to is the brand's, never the kit's drop; the kit's own drops stay", async () => {
		const { check, calls } = scripted({ [`dialog-pay.com ${OFFICIAL}`]: "https://dialogpay.com/ links to it (https://dialog-pay.com/docs)" });
		const requests = [sent("https://dialog-pay.com/api/auth"), sent("https://dialog-pay.com/api/otp"), sent("https://collector.kit.example/p.php"), sent("https://dialogpay-verify.com/next.php", true)];
		const owned = await brandOwnedEndpoints(PHISHING, "https://dialogpay-verify.com/login", requests, check);
		expect([...owned.keys()]).toEqual(["dialog-pay.com"]);
		// Each host is checked once; the site's own requests are not.
		expect(calls).toEqual([`dialog-pay.com ${OFFICIAL}`, `collector.kit.example ${OFFICIAL}`]);
		expect(requests.map((request) => withBrandOwnership(request, owned).brandOwned?.signal)).toEqual(["backlink", "backlink", undefined, undefined]);
	});

	test("a page found to be the brand's own has its endpoints checked against its own address too", async () => {
		const ownSite: WebsiteSiteClassification = { finding: "benign", brandOwnSite: { signal: "backlink", evidence: "linked", brand: "DialogPay", officialUrl: OFFICIAL } };
		const { check, calls } = scripted({ "dialog-pay.com https://dialogpay.net": "https://dialogpay.net/ links to it" });
		const owned = await brandOwnedEndpoints(ownSite, "https://dialogpay.net/login", [sent("https://dialog-pay.com/api/auth")], check);
		expect(owned.get("dialog-pay.com")).toEqual({ signal: "backlink", evidence: "https://dialogpay.net/ links to it", brand: "DialogPay", officialUrl: "https://dialogpay.net" });
		expect(calls).toEqual([`dialog-pay.com ${OFFICIAL}`, "dialog-pay.com https://dialogpay.net"]);
	});

	test("an endpoint anyone can create on the brand's own platform is never the brand's", async () => {
		const telegram: WebsiteSiteClassification = { ...PHISHING, impersonatedBrand: { name: "Telegram", officialUrl: "https://telegram.org/" } };
		const { check, calls } = scripted();
		const owned = await brandOwnedEndpoints(telegram, "https://telegram-login.example/", [sent("https://api.telegram.org/bot1:x/sendMessage"), sent("https://docs.google.com/forms/d/e/1/formResponse"), sent("https://kit-123.web.app/save"), sent("https://discord.com/api/webhooks/1/x")], check);
		expect(owned.size).toBe(0);
		expect(calls).toEqual([]);
	});

	test("a verdict that names no brand checks nothing", async () => {
		const { check, calls } = scripted();
		expect((await brandOwnedEndpoints({ finding: "insufficient_evidence" }, "https://x.example/", [sent("https://y.example/")], check)).size).toBe(0);
		expect(calls).toEqual([]);
	});
});
