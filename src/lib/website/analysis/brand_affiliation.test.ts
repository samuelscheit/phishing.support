import { describe, expect, test } from "bun:test";
import type dns from "node:dns/promises";

import type { SafeResponse } from "../../abuse/resolver/http";
import { assertPublicDnsHost } from "../../abuse/security/security";
import { browserUserAgent } from "../../network/service_identity";
import type { DomainRegistration } from "../info/domain_registration";
import type { VisitDataSent, WebsiteSiteClassification } from "../types";
import { brandAffiliationCheck, brandOwnedEndpoints, brandOwnSiteVerdict, isNamedAfterBrand, withBrandOwnership, type Brand, type BrandAffiliationCheck, type BrandAffiliationDependencies } from "./brand_affiliation";
import { validateWebsiteSiteClassification } from "./classification";

/**
 * DialogPay as it answered on 2026-11-30, when its own dialogpay.net was
 * reported as a DialogPay lookalike (case 382288122546756522): dialogpay.com
 * (registered 2022) links to dialogpay.net from its Register button, both
 * are served from one EC2 address whose default certificate is
 * dialogpay.com's, and the API its pages post to, dialog-pay.com, is on
 * another.
 */
const OFFICIAL = "https://dialogpay.com/";
const DIALOGPAY: Brand = { name: "DialogPay", officialUrl: OFFICIAL };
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

type Network = {
	pages?: Record<string, Response | (() => Response | Promise<Response>)>;
	addresses?: Record<string, string[]>;
	asns?: Record<string, number[]>;
	/** By `<ip> <server name>`; `<ip> -` is what the address serves a client naming no site. */
	certificates?: Record<string, string[]>;
	registrations?: Record<string, DomainRegistration>;
	popular?: string[];
};

/** The check against a scripted network, recording every request it made. */
function stubbed(network: Network = {}, overrides: BrandAffiliationDependencies = {}) {
	const requests: string[] = [];
	const resolved: string[] = [];
	const probed: string[] = [];
	const registrationLookups: string[] = [];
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
			probed.push(`${ip} ${host ?? "-"}`);
			const certificates: Record<string, string[]> = { "100.25.19.69 -": ["*.dialogpay.com", "dialogpay.com"], ...network.certificates };
			return certificates[`${ip} ${host ?? "-"}`];
		},
		domainRegistration: async (host) => {
			registrationLookups.push(host);
			return ({ "dialogpay.com": DIALOGPAY_COM, ...network.registrations })[host];
		},
		popularDomains: async () => new Set(network.popular ?? []),
		now: () => NOW,
		...overrides,
	});
	return { check, requests, resolved, probed, registrationLookups };
}

function html(body: string, headers: Record<string, string> = {}): Response {
	return new Response(body, { status: 200, headers: { "content-type": "text/html", server: "nginx/1.30.6", ...headers } });
}

const homeWith = (body: string, url = OFFICIAL) => ({ [url]: () => html(`<html><body>${body}</body></html>`) });
/** What decides nothing by address or certificate. */
const NO_ADDRESSES = { addresses: {} };

describe("a host the brand's official site links to", () => {
	test("dialogpay.net, the target of dialogpay.com's own Register button, is DialogPay's", async () => {
		const { check, requests } = stubbed();
		expect(await check("dialogpay.net", DIALOGPAY)).toEqual({ signal: "backlink", evidence: "https://dialogpay.com/ links to it (https://dialogpay.net/register)" });
		// The link decides: nothing else is looked up.
		expect(requests).toEqual([OFFICIAL]);
	});

	test("a link names exactly one host: a link to www.dialogpay.net vouches for that host alone", async () => {
		const { check } = stubbed({ pages: homeWith(`<a href="https://www.dialogpay.net/register/">Get started</a>`), ...NO_ADDRESSES });
		expect(await check("www.dialogpay.net", DIALOGPAY)).toMatchObject({ signal: "backlink" });
		expect(await check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		expect(await check("login.dialogpay.net", DIALOGPAY)).toBeUndefined();
	});

	test("a form that posts to the host and a canonical or alternate address count; a stylesheet link does not", async () => {
		expect(await stubbed({ pages: homeWith(`<form action="https://login.dialogpay-accounts.com/session" method="post"><input name="email"></form>`), ...NO_ADDRESSES }).check("login.dialogpay-accounts.com", DIALOGPAY)).toMatchObject({ signal: "backlink" });
		expect(await stubbed({ pages: { [OFFICIAL]: () => html(`<html><head><link rel="alternate" hreflang="de" href="https://dialogpay.de/"></head></html>`) }, ...NO_ADDRESSES }).check("dialogpay.de", DIALOGPAY)).toMatchObject({ signal: "backlink" });
		expect(await stubbed({ pages: { [OFFICIAL]: () => html(`<html><head><link rel="stylesheet" href="https://dialogpay-cdn.com/site.css"></head></html>`) }, ...NO_ADDRESSES }).check("dialogpay-cdn.com", DIALOGPAY)).toBeUndefined();
	});

	test("a link the site marks as not vouched for (nofollow, sponsored, user-generated) is not the brand's", async () => {
		for (const rel of ["nofollow", "sponsored", "ugc", "noopener ugc"]) {
			const { check } = stubbed({ pages: homeWith(`<a rel="${rel}" href="https://dialogpay.net/register">Register</a>`), ...NO_ADDRESSES });
			expect(await check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		}
	});

	test("the official site's own first answer redirecting to the host makes it the brand's", async () => {
		const { check } = stubbed({
			pages: {
				[OFFICIAL]: () => new Response(null, { status: 301, headers: { location: "https://dialogpay.net/" } }),
				"https://dialogpay.net/": () => html("<html><body>DialogPay</body></html>"),
			},
		});
		expect(await check("dialogpay.net", DIALOGPAY)).toEqual({ signal: "backlink", evidence: "https://dialogpay.com/ redirects to it (https://dialogpay.net/)" });
	});

	test("a later hop is anyone's open redirect, and a page reached through another site is not the official site's word", async () => {
		const openRedirect = stubbed({
			pages: {
				[OFFICIAL]: () => new Response(null, { status: 301, headers: { location: "https://www.dialogpay.com/out?to=https://dialogpay-verify.com/" } }),
				"https://www.dialogpay.com/out?to=https://dialogpay-verify.com/": () => new Response(null, { status: 302, headers: { location: "https://dialogpay-verify.com/" } }),
				"https://dialogpay-verify.com/": () => html(`<a href="https://dialogpay-verify.com/login">Sign in</a>`),
			},
			...NO_ADDRESSES,
		});
		expect(await openRedirect.check("dialogpay-verify.com", DIALOGPAY)).toBeUndefined();
		const elsewhere = stubbed({
			pages: {
				[OFFICIAL]: () => new Response(null, { status: 302, headers: { location: "https://parked.example/" } }),
				"https://parked.example/": () => html(`<a href="https://dialogpay-verify.com/">DialogPay</a>`),
			},
			...NO_ADDRESSES,
		});
		expect(await elsewhere.check("dialogpay-verify.com", DIALOGPAY)).toBeUndefined();
	});

	test("a domain the official site names only in its text is not linked", async () => {
		const { check } = stubbed({ pages: homeWith("<p>Our customers also know us as dialogpay.net and https://dialogpay.net/register.</p>"), ...NO_ADDRESSES });
		expect(await check("dialogpay.net", DIALOGPAY)).toBeUndefined();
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
			const { check } = stubbed({ pages: homeWith(`<nav><a href="/">Home</a></nav><main><h1>DialogPay</h1>${warning}</main>`), ...NO_ADDRESSES });
			expect(await check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		}
	});

	test("a warning elsewhere on a long page does not taint a link far from it", async () => {
		const filler = "<p>" + "DialogPay connects every shop to every card network. ".repeat(20) + "</p>";
		const { check } = stubbed({ pages: homeWith(`<header><a href="https://dialogpay.net/register">Register</a></header><main>${filler}<p>Report phishing to security@dialogpay.com.</p></main>`) });
		expect(await check("dialogpay.net", DIALOGPAY)).toMatchObject({ signal: "backlink" });
	});
});

describe("hosts of many owners' sites are never vouched for", () => {
	const GOOGLE: Brand = { name: "Google", officialUrl: "https://www.google.com/" };
	const googleHome = homeWith(`<a href="https://play.google.com/store/apps/details?id=com.dialog">Get it on Google Play</a>
<a href="https://sites.google.com/view/kit">Our site</a><a href="https://docs.google.com/forms/d/e/1/viewform">Survey</a>
<a href="https://t.me/kit">Telegram</a><a href="https://linktr.ee/kit">Links</a><a href="https://kit.github.io/">Docs</a><a href="https://kit.pages.dev/">Blog</a>`, "https://www.google.com/");

	test("a brand's badge or link to a shared host clears no kit on that host", async () => {
		for (const brand of [GOOGLE, DIALOGPAY]) {
			const { check, requests } = stubbed({ pages: googleHome, popular: ["google.com"] });
			for (const host of ["sites.google.com", "docs.google.com", "t.me", "linktr.ee", "kit.github.io", "kit.pages.dev", "github.com"]) {
				expect(await check(host, brand)).toBeUndefined();
			}
			// None of them got as far as the brand's site.
			expect(requests).toEqual([]);
		}
	});

	test("a page on the brand's own registrable domain is the classifier's own-site rule's, never a same-site clearance: docs.google.com is not Google's sign-in", async () => {
		const { check } = stubbed({ popular: ["google.com"], pages: {} });
		expect(await check("docs.google.com", { name: "Google", officialUrl: "https://accounts.google.com/" })).toBeUndefined();
		expect(await check("login.dialogpay.com", DIALOGPAY)).toBeUndefined();
	});

	test("an official site on a shared host vouches for nothing, whatever its page links to", async () => {
		const { check, requests } = stubbed({ popular: ["github.com", "linktr.ee"], pages: { ...homeWith(`<a href="https://dialogpay-verify.com/">x</a>`, "https://github.com/"), ...homeWith(`<a href="https://dialogpay-verify.com/">x</a>`, "https://linktr.ee/") } });
		expect(await check("dialogpay-verify.com", { name: "DialogPay", officialUrl: "https://github.com/" })).toBeUndefined();
		expect(await check("dialogpay-verify.com", { name: "DialogPay", officialUrl: "https://linktr.ee/" })).toBeUndefined();
		expect(requests).toEqual([]);
	});

	test("the classifier's official URL keeps only its origin: github.com/<attacker> is github.com", () => {
		const answer = (url: string) => validateWebsiteSiteClassification({ finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to DialogPay", collectionFieldRefs: [], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false, impersonatedBrand: "DialogPay", brandOfficialUrl: url, brandEvidenceSource: "page_text", brandEvidenceQuote: "DialogPay" }, { text: "Sign in to DialogPay", html: "", url: "https://dialogpay-verify.com/login" }).impersonatedBrand;
		expect(answer("https://github.com/attacker/dialogpay")).toEqual({ name: "DialogPay", officialUrl: "https://github.com/" });
		expect(answer("https://linktr.ee/dialogpay?x=1#y")).toEqual({ name: "DialogPay", officialUrl: "https://linktr.ee/" });
		expect(answer("https://www.dialogpay.com/en/home")).toEqual({ name: "DialogPay", officialUrl: "https://www.dialogpay.com/" });
	});
});

describe("a host served from the brand's own address", () => {
	const noLink = homeWith("<h1>DialogPay</h1>");

	test("one dedicated EC2 address whose default certificate is dialogpay.com's makes the host DialogPay's", async () => {
		const { check, probed } = stubbed({ pages: noLink });
		expect(await check("dialogpay.net", DIALOGPAY)).toEqual({ signal: "shared_address", evidence: "it is served from 100.25.19.69 (AS14618), dialogpay.com's own address, whose default certificate is dialogpay.com's" });
		expect(probed).toEqual(["100.25.19.69 -"]);
		// The API host on another address is not shown to be the brand's by its address.
		expect(await check("dialog-pay.com", DIALOGPAY)).toBeUndefined();
	});

	test("a shared address alone proves nothing: a host that answers clients naming no site with someone else's certificate, or none, is anyone's", async () => {
		for (const certificates of [{ "100.25.19.69 -": ["hosting.example"] }, { "100.25.19.69 -": ["dialogpay.net"] }]) {
			expect(await stubbed({ pages: noLink, certificates }).check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		}
		expect(await stubbed({ pages: noLink }, { certificateNames: async () => undefined }).check("dialogpay.net", DIALOGPAY)).toBeUndefined();
	});

	test("an address of a CDN, a site builder, a shared host or a cloud provider proves nothing", async () => {
		for (const [ip, asn] of [["104.21.32.1", 13335], ["185.230.63.107", 58182], ["198.185.159.144", 53831], ["185.199.108.153", 54113], ["145.14.144.1", 47583], ["51.68.1.1", 16276], ["49.12.1.1", 24940], ["164.90.1.1", 14061], ["172.105.1.1", 63949], ["62.171.1.1", 51167], ["66.241.124.1", 40509]] as const) {
			const { check, probed } = stubbed({ pages: noLink, addresses: { "dialogpay.com": [ip], "dialogpay.net": [ip] }, asns: { [ip]: [asn] }, certificates: { [`${ip} -`]: ["dialogpay.com"] } });
			expect(await check("dialogpay.net", DIALOGPAY)).toBeUndefined();
			expect(probed).toEqual([]);
		}
	});

	test("Vercel's and Netlify's anycast addresses in Amazon's network prove nothing", async () => {
		for (const ip of ["76.76.21.21", "66.33.60.193", "75.2.60.5"]) {
			const { check } = stubbed({ pages: noLink, addresses: { "dialogpay.com": [ip], "dialogpay.net": [ip] }, asns: { [ip]: [16509] }, certificates: { [`${ip} -`]: ["dialogpay.com"] } });
			expect(await check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		}
	});

	test("a brand site a platform answers for, by its headers, shares its address with the platform's other customers", async () => {
		for (const headers of <Array<Record<string, string>>>[{ server: "Vercel" }, { "x-nf-request-id": "01M8" }, { "x-wf-page-id": "aGKU" }, { server: "Squarespace" }, { server: "cloudflare" }, { "x-amz-cf-id": "abc" }, { server: "Fly/9bb2ac9a88", "fly-request-id": "01M8" }, { server: "Cowboy", via: "1.1 vegur" }]) {
			const { check, resolved } = stubbed({ pages: { [OFFICIAL]: () => html("<h1>DialogPay</h1>", headers) } });
			expect(await check("dialogpay.net", DIALOGPAY)).toBeUndefined();
			expect(resolved).toEqual([]);
		}
	});

	test("a private address both resolve to is no evidence", async () => {
		const { check } = stubbed({ pages: noLink, addresses: { "dialogpay.com": ["10.0.0.5"], "dialogpay.net": ["10.0.0.5"] }, certificates: { "10.0.0.5 -": ["dialogpay.com"] } });
		expect(await check("dialogpay.net", DIALOGPAY)).toBeUndefined();
	});

	test("an unavailable network lookup is distinguishable from a completed check with no shared ownership", async () => {
		const { check } = stubbed({ pages: noLink }, { ipNetwork: async () => { throw new Error("RIPEstat is down"); } });
		expect(await check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
	});

	test("without the brand's home page nothing tells a platform's address from a dedicated one", async () => {
		const { check, resolved } = stubbed({ pages: { [OFFICIAL]: () => new Response("busy", { status: 503 }) } });
		expect(await check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
		expect(resolved).toEqual([]);
	});
});

describe("a host whose certificate or registration is the brand's", () => {
	const noLink = homeWith("<h1>DialogPay</h1>");
	const apart = { "dialogpay.com": ["100.25.19.69"], "dialogpay.net": ["3.3.3.3"] };

	test("a publicly trusted certificate covering both domains makes the host the brand's", async () => {
		const { check, probed } = stubbed({ pages: noLink, addresses: apart, certificates: { "3.3.3.3 dialogpay.net": ["dialogpay.net", "www.dialogpay.net", "*.dialogpay.com", "dialogpay.com"] } });
		expect(await check("dialogpay.net", DIALOGPAY)).toEqual({ signal: "shared_certificate", evidence: "the publicly trusted certificate it presents at 3.3.3.3 also covers dialogpay.com" });
		expect(probed).toEqual(["3.3.3.3 dialogpay.net"]);
	});

	test("a certificate of the host alone, an untrusted one, or one on a CDN proves nothing", async () => {
		expect(await stubbed({ pages: noLink, addresses: apart, certificates: { "3.3.3.3 dialogpay.net": ["dialogpay.net", "www.dialogpay.net"] } }).check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		// A self-signed certificate can name anything: the probe returns nothing for it.
		expect(await stubbed({ pages: noLink, addresses: apart }).check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		const onCloudflare = stubbed({ pages: noLink, addresses: { "dialogpay.com": ["100.25.19.69"], "dialogpay.net": ["104.21.32.1"] }, asns: { "104.21.32.1": [13335] }, certificates: { "104.21.32.1 dialogpay.net": ["dialogpay.net", "dialogpay.com"] } });
		expect(await onCloudflare.check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		expect(onCloudflare.probed).toEqual([]);
	});

	test("one disclosed registrant named after the brand, at one registrar, for both domains makes the host the brand's", async () => {
		const amazon = { registrar: "MarkMonitor", brandProtectionRegistrar: true, registrant: "Amazon Technologies, Inc.", registered: "1994-11-01" };
		const { check } = stubbed({ pages: homeWith("<h1>AWS</h1>", "https://aws.amazon.com/"), ...NO_ADDRESSES, popular: ["amazon.com"], registrations: { "signin.amazonaws-us-gov.com": { ...amazon, domain: "amazonaws-us-gov.com" }, "aws.amazon.com": { ...amazon, registrant: "Amazon Technologies Inc", domain: "amazon.com" } } });
		expect(await check("signin.amazonaws-us-gov.com", { name: "Amazon", officialUrl: "https://aws.amazon.com/" })).toEqual({ signal: "same_registrant", evidence: "its domain and amazon.com are both registered to Amazon Technologies Inc at MarkMonitor" });
	});

	test("a registrant not named after the brand (a privacy service), at another registrar, or a tenant of a platform proves nothing", async () => {
		const registration = (registrar: string, registrant?: string): DomainRegistration => ({ domain: "x", registrar, brandProtectionRegistrar: false, registered: "2022-06-20", ...(registrant ? { registrant } : {}) });
		const both = (registrant: string, otherRegistrar = "NameCheap, Inc.") => ({ "dialogpay.net": registration(otherRegistrar, registrant), "dialogpay.com": registration("NameCheap, Inc.", registrant) });
		expect(await stubbed({ pages: noLink, ...NO_ADDRESSES, registrations: both("Domain Protection Services, Inc.") }).check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		expect(await stubbed({ pages: noLink, ...NO_ADDRESSES, registrations: both("DialogPay Inc", "GoDaddy.com, LLC") }).check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		expect(await stubbed({ pages: noLink, ...NO_ADDRESSES, registrations: both("DialogPay Inc") }).check("dialogpay.net", DIALOGPAY)).toMatchObject({ signal: "same_registrant" });
	});
});

describe("only a corroborated official site vouches for a host", () => {
	test("an official domain named after the brand and registered at least a year ago vouches; a year to the day is enough", async () => {
		expect(await stubbed({ registrations: { "dialogpay.com": { ...DIALOGPAY_COM, registered: "2025-11-30" } } }).check("dialogpay.net", DIALOGPAY)).toMatchObject({ signal: "backlink" });
	});

	test("a young official domain, one whose registration is unknown, or one not named after the brand vouches for nothing: a kit's other domain may have been named as the brand's", async () => {
		const fresh = stubbed({ registrations: { "dialogpay.com": { ...DIALOGPAY_COM, registered: "2026-10-02" } } });
		expect(await fresh.check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		expect(await fresh.check("api.dialogpay.com", DIALOGPAY, { endpoint: true })).toBeUndefined();
		expect(fresh.requests).toEqual([]);
		expect(await stubbed({}, { domainRegistration: async () => undefined }).check("dialogpay.net", DIALOGPAY)).toBeUndefined();
		expect(await stubbed({}, { domainRegistration: async () => { throw new Error("RDAP is down"); } }).check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
		// An aged domain that is not the brand's name: the classifier may have named the kit's own old domain.
		const unnamed = stubbed({ pages: homeWith(`<a href="https://dialogpay.net/register">Register</a>`, "https://secure-payments-portal.com/"), registrations: { "secure-payments-portal.com": { ...DIALOGPAY_COM, domain: "secure-payments-portal.com", registered: "2015-01-01" } } });
		expect(await unnamed.check("dialogpay.net", { name: "DialogPay", officialUrl: "https://secure-payments-portal.com/" })).toBeUndefined();
	});

	test("a top-ranked official site needs no name match or registration date", async () => {
		const { check } = stubbed({ popular: ["dialogpay.com"] }, { domainRegistration: async () => undefined });
		expect(await check("dialogpay.net", { name: "Dialog Payments Group", officialUrl: OFFICIAL })).toMatchObject({ signal: "backlink" });
		// The top list failing to load leaves only the registration to go by.
		expect(await stubbed({}, { domainRegistration: async () => undefined, popularDomains: async () => { throw new Error("Tranco is down"); } }).check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
		expect(await stubbed({}, { popularDomains: async () => { throw new Error("ranking unavailable"); } }).check("dialogpay.net", DIALOGPAY)).toMatchObject({ signal: "backlink" });
		expect(await stubbed({ popular: ["dialogpay.com"] }, { domainRegistration: async () => { throw new Error("registry unavailable"); } }).check("dialogpay.net", DIALOGPAY)).toMatchObject({ signal: "backlink" });
	});

	test("a failed registry read does not stay cached as a completed lookup", async () => {
		let calls = 0;
		const { check } = stubbed({}, { domainRegistration: async () => {
			if (calls++ === 0) throw new Error("temporary interruption");
			return DIALOGPAY_COM;
		} });
		expect(await check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
		expect(await check("dialogpay.net", DIALOGPAY)).toMatchObject({ signal: "backlink" });
		expect(calls).toBe(2);
	});

	test("a domain is named after its brand by its registrable label, hyphens, case and accents aside", () => {
		expect(isNamedAfterBrand("dialog-pay.com", "DialogPay")).toBe(true);
		expect(isNamedAfterBrand("api.dialogpay.co.uk", "Dialog Pay")).toBe(true);
		expect(isNamedAfterBrand("societe-generale.fr", "Société Générale")).toBe(true);
		expect(isNamedAfterBrand("dialogpay-verify.com", "DialogPay")).toBe(false);
		expect(isNamedAfterBrand("dialogpay.com.kit.example", "DialogPay")).toBe(false);
		expect(isNamedAfterBrand("ab.com", "AB")).toBe(false);
	});

	test("a brand named with what it is or its legal form is named after by its domain without them", () => {
		expect(isNamedAfterBrand("www.spinpanda.io", "SpinPanda Casino")).toBe(true);
		expect(isNamedAfterBrand("spinpandacasino.com", "SpinPanda Casino")).toBe(true);
		expect(isNamedAfterBrand("rollingslots.com", "Rolling Slots Casino")).toBe(true);
		expect(isNamedAfterBrand("dialogpay.com", "DialogPay Inc.")).toBe(true);
		expect(isNamedAfterBrand("dialogpay.com", "DialogPay Online Group Ltd")).toBe(true);
		// Only descriptors the name ends with go: "Bank of America" is bankofamerica, never "ofamerica".
		expect(isNamedAfterBrand("bankofamerica.com", "Bank of America")).toBe(true);
		expect(isNamedAfterBrand("ofamerica.com", "Bank of America")).toBe(false);
		// A name that is nothing but a descriptor keeps it.
		expect(isNamedAfterBrand("casino.com", "Casino")).toBe(true);
		expect(isNamedAfterBrand("spinpanda17.com", "SpinPanda Casino")).toBe(false);
	});
});

describe("the check never decides on what it could not read", () => {
	test("an official site that fails or times out leaves the question open", async () => {
		expect(await stubbed({ pages: { [OFFICIAL]: () => { throw new Error("connection reset"); } } }).check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
		const stalled = stubbed({ pages: { [OFFICIAL]: () => new Promise<Response>(() => undefined) } }, { httpTimeoutMs: 20 });
		expect(await stalled.check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
		expect(stalled.resolved).toEqual([]);
	});

	test("a check past its budget decides nothing and cancels what it still has open", async () => {
		const signals: AbortSignal[] = [];
		const { check } = stubbed({}, {
			checkTimeoutMs: 30,
			fetch: (_input, init) => {
				signals.push(init!.signal!);
				return new Promise<Response>(() => undefined);
			},
		});
		const started = Date.now();
		expect(await check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(signals).toHaveLength(1);
		expect(signals[0]!.aborted).toBe(true);
	});

	test("the caller's signal ends the check", async () => {
		const { check } = stubbed({}, { fetch: () => new Promise<Response>(() => undefined) });
		const controller = new AbortController();
		const pending = check("dialogpay.net", DIALOGPAY, { signal: controller.signal });
		controller.abort();
		expect(await pending).toBe("unavailable");
	});

	test("an official address that resolves to a private network is never requested", async () => {
		const requests: string[] = [];
		const privateLookup = (async () => [{ address: "10.0.0.7", family: 4 }]) as unknown as typeof dns.lookup;
		const { check } = stubbed({}, {
			assertPublicHost: (host) => assertPublicDnsHost(host, privateLookup),
			fetch: async (input) => {
				requests.push(String(input));
				return html(DIALOGPAY_HOME);
			},
			resolveAddresses: async () => ["10.0.0.7"],
		});
		expect(await check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
		expect(requests).toEqual([]);
	});

	test("a redirect of the official site to a private or plain-http address is not followed", async () => {
		for (const location of ["https://internal.dialogpay.com/", "http://dialogpay.com/", "https://dialogpay.com:8443/"]) {
			const requests: string[] = [];
			const { check } = stubbed(NO_ADDRESSES, {
				assertPublicHost: async (host) => {
					if (host === "internal.dialogpay.com") throw new Error("The destination resolves to a non-public network address.");
				},
				fetch: async (input) => {
					requests.push(String(input));
					return new Response(null, { status: 302, headers: { location } });
				},
			});
			expect(await check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
			expect(requests).toEqual([OFFICIAL]);
		}
	});

	test("an oversized home page is not read", async () => {
		const { check } = stubbed({ pages: { [OFFICIAL]: () => html(`<a href="https://dialogpay.net/">x</a>${" ".repeat(2 * 1024 * 1024)}`) }, ...NO_ADDRESSES });
		expect(await check("dialogpay.net", DIALOGPAY)).toBe("unavailable");
	});

	test("the official site's page and registration are read once for every host checked against it, until they expire", async () => {
		let now = NOW;
		const { check, requests, registrationLookups } = stubbed({ pages: homeWith("<h1>DialogPay</h1>"), ...NO_ADDRESSES }, { now: () => now });
		await check("dialogpay.net", DIALOGPAY);
		await check("dialog-pay.com", DIALOGPAY);
		expect(requests).toEqual([OFFICIAL]);
		expect(registrationLookups.filter((host) => host === "dialogpay.com")).toHaveLength(1);
		now += 11 * 60_000;
		await check("dialogpay.net", DIALOGPAY);
		expect(requests).toEqual([OFFICIAL, OFFICIAL]);
	});

	test("what is kept of official sites is bounded: the oldest is read again", async () => {
		const pages = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`https://dialogpay${index}.com/`, () => html("<h1>DialogPay</h1>")]));
		const registrations = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`dialogpay${index}.com`, { ...DIALOGPAY_COM, domain: `dialogpay${index}.com` }]));
		const { check, requests } = stubbed({ pages, registrations, ...NO_ADDRESSES });
		for (let index = 0; index < 65; index++) await check("dialogpay.net", { name: `DialogPay${index}`, officialUrl: `https://dialogpay${index}.com/` });
		await check("dialogpay.net", { name: "DialogPay64", officialUrl: "https://dialogpay64.com/" });
		await check("dialogpay.net", { name: "DialogPay0", officialUrl: "https://dialogpay0.com/" });
		expect(requests.filter((url) => url === "https://dialogpay64.com/")).toHaveLength(1);
		expect(requests.filter((url) => url === "https://dialogpay0.com/")).toHaveLength(2);
	});
});

/**
 * SpinPanda Casino as it answered on 2026-12-06, when its German mirror
 * www.spinpanda17.com, reached through an affiliate funnel, was reported as
 * a SpinPanda phishing page (case 387671090689743857): spinpanda.io (Epik,
 * 2025-09-17, .io has no RDAP) names the mirror as its French-Canadian and
 * German version; both answer through Cloudflare from neighbouring
 * addresses of one hoster.
 */
const SPINPANDA: Brand = { name: "SpinPanda Casino", officialUrl: "https://www.spinpanda.io/" };
const SPINPANDA_HOME = `<!DOCTYPE html><html lang="de" ng-version="20.3.35" ng-server-context="ssr"><head><meta charset="utf-8"><title>SpinPanda Casino</title>
<link rel="alternate" href="https://www.spinpanda.io/" hreflang="nl"><link rel="alternate" href="https://www.spinpanda1.com/en-ca" hreflang="en-ca">
<link rel="alternate" href="https://www.spinpanda17.com/fr" hreflang="fr-ca"><link rel="alternate" href="https://www.spinpanda17.com/de" hreflang="de">
<link rel="alternate" href="https://www.spinpanda.io/" hreflang="x-default"><link rel="stylesheet" href="styles-QXOQ32RQ.css"></head>
<body><app-root ng-app-id="spinpanda"><h1 _ngcontent-spinpanda-c3988001228>Willkommen im SpinPanda Casino</h1></app-root><script src="main-OFH5MYPE.js" type="module"></script></body></html>`;
const spinPandaNetwork = (home = SPINPANDA_HOME) => stubbed({
	pages: { [SPINPANDA.officialUrl]: () => html(home, { server: "cloudflare", "cf-ray": "a65ae00d2f16c7bb-DUS" }) },
	addresses: { "www.spinpanda.io": ["161.104.78.8"], "www.spinpanda17.com": ["161.104.78.6"] },
	asns: { "161.104.78.8": [208261], "161.104.78.6": [208261] },
	registrations: { "www.spinpanda.io": { domain: "spinpanda.io", registrar: "Epik LLC", brandProtectionRegistrar: false, registered: "2025-09-17" } },
});

/**
 * Rolling Slots Casino as it answered on 2026-12-06: rollingslots.com
 * (2019) answers a plain request with Cloudflare's challenge; in a browser
 * from a German address it redirects to its own mirror rollingslots97.com,
 * which was reported as a Rolling Slots phishing page (case 387304365628592244).
 */
const ROLLING: Brand = { name: "Rolling Slots Casino", officialUrl: "https://rollingslots.com/" };
const CHALLENGE = () => new Response("<html><head><title>Just a moment...</title></head><body><div id=\"challenge-running\"></div></body></html>", { status: 403, headers: { "content-type": "text/html", server: "cloudflare", "cf-mitigated": "challenge" } });
const ROLLING_REGISTRATION = { "rollingslots.com": { domain: "rollingslots.com", registrar: "NameSilo, LLC", brandProtectionRegistrar: false, registered: "2019-11-28" } };
const read = (url: string, hops: string[], body = "<html><body>Rolling Slots</body></html>"): SafeResponse => ({ url, hops, status: 200, headers: new Headers({ server: "cloudflare" }), body: Buffer.from(body) });

describe("an official site behind a bot check", () => {
	test("rollingslots.com, whose challenge refused the plain request, redirects a browser to its own mirror: the mirror is the brand's", async () => {
		const browsed: string[] = [];
		const { check, requests } = stubbed({ pages: { [ROLLING.officialUrl]: CHALLENGE }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, {
			readInBrowser: async (url) => {
				browsed.push(url);
				return read("https://rollingslots97.com/de", [ROLLING.officialUrl, "https://rollingslots97.com/de"]);
			},
		});
		expect(await check("rollingslots97.com", ROLLING)).toEqual({ signal: "backlink", evidence: "https://rollingslots.com/ redirects to it (https://rollingslots97.com/de)" });
		expect(requests).toEqual([ROLLING.officialUrl]);
		expect(browsed).toEqual([ROLLING.officialUrl]);
		// The page is kept for every check of the brand: no second browser.
		expect(await check("rollingslots97.com", ROLLING)).toMatchObject({ signal: "backlink" });
		expect(browsed).toHaveLength(1);
	});

	test("Cloudflare blocking our network outright (its 403 \"Attention Required\" page, no challenge header) is passed in a browser too", async () => {
		// What rollingslots.com answers the production server: the edge's block page, never the site.
		const blocked = () => new Response("<html><head><title>Attention Required! | Cloudflare</title></head><body>Sorry, you have been blocked</body></html>", { status: 403, headers: { "content-type": "text/html", server: "cloudflare", "cf-ray": "a65c34822d17d379-FRA" } });
		const browsed: string[] = [];
		const { check } = stubbed({ pages: { [ROLLING.officialUrl]: blocked }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, {
			readInBrowser: async (url) => {
				browsed.push(url);
				return read("https://rollingslots97.com/de", [ROLLING.officialUrl, "https://rollingslots97.com/de"]);
			},
		});
		expect(await check("rollingslots97.com", ROLLING)).toEqual({ signal: "backlink", evidence: "https://rollingslots.com/ redirects to it (https://rollingslots97.com/de)" });
		expect(browsed).toEqual([ROLLING.officialUrl]);
	});

	test("a challenge that answers with a success status (AWS WAF's 202) is waited out in a browser too", async () => {
		const waf = () => new Response("<html><body><script src=\"https://x.token.awswaf.com/challenge.js\"></script></body></html>", { status: 202, headers: { "content-type": "text/html", "x-amzn-waf-action": "challenge" } });
		const { check } = stubbed({ pages: { [ROLLING.officialUrl]: waf }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, { readInBrowser: async () => read("https://rollingslots97.com/de", [ROLLING.officialUrl, "https://rollingslots97.com/de"]) });
		expect(await check("rollingslots97.com", ROLLING)).toMatchObject({ signal: "backlink" });
	});

	test("a challenge the browser does not pass either, a refusal no bot check names, or a browser that fails vouches for nothing", async () => {
		const never = stubbed({ pages: { [ROLLING.officialUrl]: CHALLENGE }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, { readInBrowser: async () => undefined });
		expect(await never.check("rollingslots97.com", ROLLING)).toBe("unavailable");
		let browsed = false;
		const forbidden = stubbed({ pages: { [ROLLING.officialUrl]: () => new Response("Forbidden", { status: 403, headers: { server: "nginx" } }) }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, { readInBrowser: async () => { browsed = true; return undefined; } });
		expect(await forbidden.check("rollingslots97.com", ROLLING)).toBe("unavailable");
		// A Cloudflare-fronted site's own 404 is the site's answer, not the edge's refusal.
		const missing = stubbed({ pages: { [ROLLING.officialUrl]: () => new Response("Not found", { status: 404, headers: { server: "cloudflare", "cf-ray": "1-FRA" } }) }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, { readInBrowser: async () => { browsed = true; return undefined; } });
		expect(await missing.check("rollingslots97.com", ROLLING)).toBeUndefined();
		expect(browsed).toBeFalse();
		const broken = stubbed({ pages: { [ROLLING.officialUrl]: CHALLENGE }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, { readInBrowser: async () => { throw new Error("Browser service unavailable"); } });
		expect(await broken.check("rollingslots97.com", ROLLING)).toBe("unavailable");
	});

	test("what the browser shows vouches only as the official site's own word: its redirect to exactly the host, or its links on its own page", async () => {
		// The browser ended on another mirror: not the reported host.
		const elsewhere = stubbed({ pages: { [ROLLING.officialUrl]: CHALLENGE }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, { readInBrowser: async () => read("https://rollingslots12.com/fr", [ROLLING.officialUrl, "https://rollingslots12.com/fr"]) });
		expect(await elsewhere.check("rollingslots97.com", ROLLING)).toBeUndefined();
		// The official page itself, read in a browser, names the host as its German version.
		const own = stubbed({ pages: { [ROLLING.officialUrl]: CHALLENGE }, registrations: ROLLING_REGISTRATION, ...NO_ADDRESSES }, {
			readInBrowser: async () => read(ROLLING.officialUrl, [ROLLING.officialUrl], `<html><head><link rel="alternate" hreflang="de" href="https://rollingslots97.com/de"></head><body>Rolling Slots</body></html>`),
		});
		expect(await own.check("rollingslots97.com", ROLLING)).toEqual({ signal: "backlink", evidence: "https://rollingslots.com/ names it as its version for de (https://rollingslots97.com/de)" });
	});
});

describe("a brand's mirror", () => {
	test("www.spinpanda17.com, which spinpanda.io names as its own French-Canadian and German version, is SpinPanda Casino's", async () => {
		const { check, requests } = spinPandaNetwork();
		expect(await check("www.spinpanda17.com", SPINPANDA)).toEqual({ signal: "backlink", evidence: "https://www.spinpanda.io/ names it as its version for fr-ca (https://www.spinpanda17.com/fr)" });
		expect(requests).toEqual([SPINPANDA.officialUrl]);
	});

	test("a lookalike the brand does not name, on the brand's very network and with its very markup, is not the brand's", async () => {
		// A kit that cloned the mirror's page onto a neighbouring address of the same hoster.
		const { check } = stubbed({
			pages: { [SPINPANDA.officialUrl]: () => html(SPINPANDA_HOME, { server: "cloudflare" }) },
			addresses: { "www.spinpanda.io": ["161.104.78.8"], "www.spinpanda-bonus.com": ["161.104.78.9"] },
			asns: { "161.104.78.8": [208261], "161.104.78.9": [208261] },
			registrations: { "www.spinpanda.io": { domain: "spinpanda.io", registrar: "Epik LLC", brandProtectionRegistrar: false, registered: "2025-09-17" } },
		});
		expect(await check("www.spinpanda-bonus.com", SPINPANDA)).toBeUndefined();
		// The host the brand names is exactly that host: another name on the mirror's domain is not.
		expect(await spinPandaNetwork().check("login.spinpanda17.com", SPINPANDA)).toBeUndefined();
	});

	test("a mirror named in a warning, or by an official domain younger than a year, is not the brand's", async () => {
		const warned = SPINPANDA_HOME.replace("<h1", `<div class="notice"><p>Warnung: <a href="https://www.spinpanda-bonus.com/">www.spinpanda-bonus.com</a> ist gefälscht.</p></div><h1`);
		expect(await spinPandaNetwork(warned).check("www.spinpanda-bonus.com", SPINPANDA)).toBeUndefined();
		const young = stubbed({
			pages: { [SPINPANDA.officialUrl]: () => html(SPINPANDA_HOME) },
			registrations: { "www.spinpanda.io": { domain: "spinpanda.io", registrar: "Epik LLC", brandProtectionRegistrar: false, registered: "2026-01-10" } },
			...NO_ADDRESSES,
		});
		expect(await young.check("www.spinpanda17.com", SPINPANDA)).toBeUndefined();
	});
});

const PHISHING: WebsiteSiteClassification = { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to DialogPay", impersonatedBrand: DIALOGPAY };
const sent = (url: string, sameSite = false): VisitDataSent => ({ url, method: "POST", fields: ["email", "password"], sameSite });

/** A check that answers from a table by `<host> <official URL>` and records what it was asked. */
function scripted(owned: Record<string, string> = {}) {
	const calls: string[] = [];
	const check: BrandAffiliationCheck = async (host, brand) => {
		calls.push(`${host} ${brand.officialUrl}`);
		const evidence = owned[`${host} ${brand.officialUrl}`];
		return evidence ? { signal: "backlink", evidence } : undefined;
	};
	return { check, calls };
}

describe("a phishing verdict on the brand's own domain", () => {
	const OWN = { [`dialogpay.net ${OFFICIAL}`]: "https://dialogpay.com/ links to it (https://dialogpay.net/register)" };

	test("becomes benign with why", async () => {
		const { check } = scripted(OWN);
		expect(await brandOwnSiteVerdict(PHISHING, "https://dialogpay.net/login", [], check)).toEqual({
			finding: "benign",
			brandOwnSite: { signal: "backlink", evidence: "https://dialogpay.com/ links to it (https://dialogpay.net/register)", brand: "DialogPay", officialUrl: OFFICIAL },
		});
	});

	test("sending sign-ins to its own site, to a host named after the brand, or to one shown to be the brand's keeps it the brand's", async () => {
		const { check } = scripted({ ...OWN, [`payments-api.example ${OFFICIAL}`]: "https://dialogpay.com/ links to it" });
		expect(await brandOwnSiteVerdict(PHISHING, "https://dialogpay.net/login", [sent("https://dialogpay.net/api/login", true), sent("https://dialog-pay.com/api/v1/auth/login"), sent("https://payments-api.example/v1/session")], check)).toMatchObject({ finding: "benign" });
	});

	test("a page that sends sign-ins to a bot, a webhook, or a host not shown to be the brand's stays phishing, whatever links to it", async () => {
		for (const drop of ["https://api.telegram.org/bot1:x/sendMessage", "https://discord.com/api/webhooks/1/x", "https://script.google.com/macros/s/x/exec", "https://collector.kit.example/p.php"]) {
			const { check } = scripted(OWN);
			expect(await brandOwnSiteVerdict(PHISHING, "https://dialogpay.net/login", [sent("https://dialog-pay.com/api/v1/auth/login"), sent(drop)], check)).toBe(PHISHING);
		}
	});

	test("the brand's own page may send sign-ups or checkouts to its own domain's other hosts and to third-party services (analytics, payment processors, telemetry, captcha)", async () => {
		const mirror: WebsiteSiteClassification = { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Jetzt im SpinPanda Casino registrieren", impersonatedBrand: SPINPANDA };
		const { check, calls } = scripted({ [`www.spinpanda17.com ${SPINPANDA.officialUrl}`]: "https://www.spinpanda.io/ names it as its version for de (https://www.spinpanda17.com/de)" });
		const signUp = [
			sent("https://spinpanda17.com/api/users"),
			sent("https://api-front.spinpanda17.com/api/de/player"),
			sent("https://cdp-eu.customer.io/v1/i"),
			sent("https://api.segment.io/v1/identify"),
			sent("https://api.stripe.com/v1/payment_intents/pi_1/confirm"),
			sent("https://r.stripe.com/b"),
			sent("https://o123.ingest.sentry.io/api/1/envelope/"),
			sent("https://api.hcaptcha.com/checkcaptcha"),
		];
		expect(await brandOwnSiteVerdict(mirror, "https://www.spinpanda17.com/de/register", signUp, check)).toMatchObject({ finding: "benign", brandOwnSite: { signal: "backlink", brand: "SpinPanda Casino" } });
		// Nothing but the page itself needed asking.
		expect(calls).toEqual([`www.spinpanda17.com ${SPINPANDA.officialUrl}`]);
		// A shared third-party service is not a stranger; a request bin, a form backend or another site is.
		for (const drop of ["https://webhook.site/2f1c", "https://formspree.io/f/xkgw", "https://collector.kit.example/p.php", "https://api.telegram.org/bot1:x/sendMessage"]) {
			expect(await brandOwnSiteVerdict(mirror, "https://www.spinpanda17.com/de/register", [...signUp, sent(drop)], scripted({ [`www.spinpanda17.com ${SPINPANDA.officialUrl}`]: "named" }).check)).toBe(mirror);
		}
	});

	test("stays phishing when nothing decides, and other verdicts or brandless phishing are never checked", async () => {
		const { check, calls } = scripted();
		expect(await brandOwnSiteVerdict(PHISHING, "https://dialogpay-verify.com/login", [], check)).toBe(PHISHING);
		const { impersonatedBrand: _, ...brandless } = PHISHING;
		expect(await brandOwnSiteVerdict(brandless, "https://dialogpay-verify.com/login", [], check)).toBe(brandless);
		expect(await brandOwnSiteVerdict({ finding: "malware", evidenceQuote: "curl x | sh" }, "https://dialogpay-verify.com/", [], check)).toMatchObject({ finding: "malware" });
		expect(calls).toEqual([`dialogpay-verify.com ${OFFICIAL}`]);
	});

	test("a page on the brand's own site names no brand; one on a shared host under the brand's domain still does", () => {
		const answer = (url: string) => validateWebsiteSiteClassification({ finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in", collectionFieldRefs: [], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false, impersonatedBrand: "Google", brandOfficialUrl: "https://www.google.com", brandEvidenceSource: "page_text", brandEvidenceQuote: "Google" }, { text: "Google\nSign in", html: "", url }).impersonatedBrand;
		expect(answer("https://accounts.google.com/signin")).toBeUndefined();
		expect(answer("https://www.google.com/x")).toBeUndefined();
		// A form someone made on Google's form host imitates Google; Google's own-site rule does not cover it.
		expect(answer("https://docs.google.com/forms/d/e/1/viewform")).toEqual({ name: "Google", officialUrl: "https://www.google.com/" });
		expect(answer("https://sites.google.com/view/kit")).toEqual({ name: "Google", officialUrl: "https://www.google.com/" });
	});
});

describe("where a site sent the synthetic values", () => {
	test("a host of the brand a phishing kit relays to is the brand's, never the kit's drop; the kit's own drops stay", async () => {
		const { check, calls } = scripted({ [`dialog-pay.com ${OFFICIAL}`]: "https://dialogpay.com/ links to it (https://dialog-pay.com/docs)" });
		const requests = [sent("https://dialog-pay.com/api/auth"), sent("https://dialog-pay.com/api/otp"), sent("https://collector.kit.example/p.php"), sent("https://dialogpay-verify.com/next.php", true)];
		const owned = await brandOwnedEndpoints(PHISHING, "https://dialogpay-verify.com/login", requests, check);
		expect([...owned.keys()]).toEqual(["dialog-pay.com"]);
		// Each host is checked once; the site's own requests are not.
		expect(calls).toEqual([`dialog-pay.com ${OFFICIAL}`, `collector.kit.example ${OFFICIAL}`]);
		expect(requests.map((request) => withBrandOwnership(request, owned).brandOwned?.signal)).toEqual(["backlink", "backlink", undefined, undefined]);
	});

	test("an endpoint on the brand's own registrable site is the brand's once the official site is corroborated", async () => {
		const { check } = stubbed();
		expect(await check("api.dialogpay.com", DIALOGPAY, { endpoint: true })).toEqual({ signal: "same_site", evidence: "it is on dialogpay.com, the brand's own domain" });
		expect(await check("docs.google.com", { name: "Google", officialUrl: "https://www.google.com/" }, { endpoint: true })).toBeUndefined();
	});

	test("a page found to be the brand's own has its endpoints checked against its own address too", async () => {
		const ownSite: WebsiteSiteClassification = { finding: "benign", brandOwnSite: { signal: "backlink", evidence: "linked", brand: "DialogPay", officialUrl: OFFICIAL } };
		const { check, calls } = scripted({ "dialog-pay.com https://dialogpay.net/": "https://dialogpay.net/ links to it" });
		const owned = await brandOwnedEndpoints(ownSite, "https://dialogpay.net/login", [sent("https://dialog-pay.com/api/auth")], check);
		expect(owned.get("dialog-pay.com")).toEqual({ signal: "backlink", evidence: "https://dialogpay.net/ links to it", brand: "DialogPay", officialUrl: "https://dialogpay.net/" });
		expect(calls).toEqual([`dialog-pay.com ${OFFICIAL}`, "dialog-pay.com https://dialogpay.net/"]);
	});

	test("the brand's own page's other hosts on its domain are the brand's without a check; a data service's collector is never checked", async () => {
		const ownSite: WebsiteSiteClassification = { finding: "benign", brandOwnSite: { signal: "backlink", evidence: "named", brand: "SpinPanda Casino", officialUrl: SPINPANDA.officialUrl } };
		const { check, calls } = scripted();
		const owned = await brandOwnedEndpoints(ownSite, "https://www.spinpanda17.com/de/register", [sent("https://spinpanda17.com/api/users"), sent("https://cdp-eu.customer.io/v1/i")], check);
		expect([...owned]).toEqual([["spinpanda17.com", { signal: "same_site", evidence: "it is on spinpanda17.com, the domain of SpinPanda Casino's own page www.spinpanda17.com", brand: "SpinPanda Casino", officialUrl: "https://www.spinpanda17.com/" }]]);
		expect(calls).toEqual([]);
		// A kit's own domain is never the brand's: only a page found to be the brand's vouches for its domain.
		const kit = await brandOwnedEndpoints(PHISHING, "https://www.dialogpay-verify.com/login", [sent("https://api.dialogpay-verify.com/collect"), sent("https://cdp-eu.customer.io/v1/i")], scripted().check);
		expect(kit.size).toBe(0);
	});

	test("an endpoint anyone can create on the brand's own platform is never the brand's", async () => {
		const telegram: WebsiteSiteClassification = { ...PHISHING, impersonatedBrand: { name: "Telegram", officialUrl: "https://telegram.org/" } };
		const { check, calls } = scripted();
		const owned = await brandOwnedEndpoints(telegram, "https://telegram-login.example/", [sent("https://api.telegram.org/bot1:x/sendMessage"), sent("https://docs.google.com/forms/d/e/1/formResponse"), sent("https://kit-123.web.app/save"), sent("https://discord.com/api/webhooks/1/x")], check);
		expect(owned.size).toBe(0);
		expect(calls).toEqual([]);
	});

	test("at most eight hosts are checked, all at once, within one deadline that cancels the rest", async () => {
		let open = 0;
		let mostOpen = 0;
		const signals: AbortSignal[] = [];
		const check: BrandAffiliationCheck = async (host, _brand, options) => {
			signals.push(options!.signal!);
			open++;
			mostOpen = Math.max(mostOpen, open);
			// The last host never answers.
			if (host === "h7.example") return new Promise(() => undefined);
			await new Promise((resolve) => setTimeout(resolve, 5));
			open--;
			return host === "h0.example" ? { signal: "backlink", evidence: "linked" } : undefined;
		};
		const started = Date.now();
		const owned = await brandOwnedEndpoints(PHISHING, "https://dialogpay-verify.com/", Array.from({ length: 12 }, (_, index) => sent(`https://h${index}.example/`)), check, { timeoutMs: 50 });
		expect(Date.now() - started).toBeLessThan(1_000);
		expect([...owned.keys()]).toEqual(["h0.example"]);
		expect(signals).toHaveLength(8);
		expect(mostOpen).toBe(8);
		expect(signals.every((signal) => signal.aborted)).toBe(true);
	});

	test("a verdict that names no brand checks nothing", async () => {
		const { check, calls } = scripted();
		expect((await brandOwnedEndpoints({ finding: "insufficient_evidence" }, "https://x.example/", [sent("https://y.example/")], check)).size).toBe(0);
		expect(calls).toEqual([]);
	});
});
