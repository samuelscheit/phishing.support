import { describe, expect, test } from "bun:test";

import type { DossierSite } from "../referral/dossier";
import type { BrandOwner, Directory, DirectoryMatch } from "./directory";
import { campaignBrands } from "./match";

const owner = (id: string, channel: BrandOwner["channel"] = { kind: "email", address: `phishing@${id}.com` }): BrandOwner => ({
	id,
	name: id,
	domains: [`${id}.com`],
	domainPattern: null,
	channel,
	confidence: "verified",
	source: `https://${id}.com/`,
	quote: "q",
	checkedAt: new Date(0),
	addedBy: "migration",
	transferBasis: null,
	enabled: true,
	createdAt: new Date(0),
	updatedAt: new Date(0),
});

const paypal = owner("paypal");
const volksbanken = owner("volksbanken", { kind: "none", advice: "each bank is independent" });
const directory: Pick<Directory, "lookup" | "isDisabled"> = {
	lookup: (domain): DirectoryMatch | undefined => {
		if (domain === "paypal.com" || domain === "paypal.de") return { owner: paypal, via: "domain" };
		if (/^volksbank-[a-z]+\.de$/.test(domain)) return { owner: volksbanken, via: "pattern" };
		return undefined;
	},
	isDisabled: (domain) => domain === "switched-off.com",
};

let counter = 0;
function site(host: string, impersonates?: { name: string; officialUrl: string }, dataDestinations: DossierSite["dataDestinations"] = []): DossierSite {
	counter += 1;
	const key = `${counter}:${counter}`;
	return {
		key,
		memberKeys: [key],
		observations: [],
		submissionId: String(counter),
		reportId: String(counter),
		url: `https://${host}/login`,
		pages: [],
		host,
		firstSeenAt: "2026-12-01T00:00:00.000Z",
		dns: { a: [], aaaa: [], cname: [], ns: [] },
		dataDestinations,
		...(impersonates ? { verdict: { finding: "phishing", impersonates, fields: [] } } : {}),
		impersonates: impersonates ? [impersonates.name] : [],
		reports: [],
		correspondence: [],
		evidence: [],
		indicators: [],
	};
}

describe("campaignBrands", () => {
	test("matches by the official site's registrable domain, never by the name", () => {
		const sites = [
			site("paypal-konto.top", { name: "PayPal", officialUrl: "https://www.paypal.com/signin" }),
			site("pp-login.xyz", { name: "Pay Pal Deutschland", officialUrl: "https://de.paypal.de/" }),
			site("paypa1.icu", { name: "PayPal", officialUrl: "https://paypal-support.example/" }),
		];
		const { matched, unmatched } = campaignBrands({ sites }, directory);
		expect(matched.map((brand) => [brand.owner.id, brand.sites.map((one) => one.host)])).toEqual([["paypal", ["paypal-konto.top", "pp-login.xyz"]]]);
		expect(unmatched.map((brand) => [brand.domain, brand.name, brand.sites.length])).toEqual([["paypal-support.example", "PayPal", 1]]);
	});

	test("an official URL on a domain the campaign uses is neither matched nor sent to discovery; a brand's own API stays the brand's", () => {
		const sites = [
			site("login-paypal.com", { name: "PayPal", officialUrl: "https://login-paypal.com/" }),
			site("kit.top", { name: "Collector", officialUrl: "https://collect.example/" }, [{ url: "https://collect.example/post.php", method: "POST", fields: ["password"], sameSite: false }]),
			site("relay.top", { name: "PayPal", officialUrl: "https://www.paypal.com/" }, [{ url: "https://api.paypal.com/v1/login", method: "POST", fields: ["password"], sameSite: false, brandOwned: "PayPal's own server: shared certificate" }]),
		];
		const { matched, unmatched } = campaignBrands({ sites }, directory);
		expect(matched.map((brand) => [brand.owner.id, brand.sites.map((one) => one.host)])).toEqual([["paypal", ["relay.top"]]]);
		expect(unmatched).toEqual([]);
	});

	test("a group without a channel sends its member domains to discovery; a disabled entry's domain goes nowhere; a site without a brand is skipped", () => {
		const sites = [
			site("vb-sicher.top", { name: "Volksbank Musterstadt", officialUrl: "https://www.volksbank-musterstadt.de/" }),
			site("vb-sicher2.top", { name: "Volksbank Musterstadt eG", officialUrl: "https://volksbank-musterstadt.de/" }),
			site("off.top", { name: "Switched Off", officialUrl: "https://switched-off.com/" }),
			site("nobrand.top"),
		];
		const { matched, unmatched } = campaignBrands({ sites }, directory);
		expect(matched).toEqual([]);
		expect(unmatched.map((brand) => [brand.domain, brand.name, brand.sites.map((one) => one.host)])).toEqual([["volksbank-musterstadt.de", "Volksbank Musterstadt", ["vb-sicher.top", "vb-sicher2.top"]]]);
	});

	test("an official URL with an international domain matches in ASCII, as the directory keeps it", () => {
		const buecher = owner("buecher");
		const idn: Pick<Directory, "lookup" | "isDisabled"> = { lookup: (domain) => (domain === "xn--bcher-kva.de" ? { owner: buecher, via: "domain" } : undefined), isDisabled: () => false };
		expect(campaignBrands({ sites: [site("buecher-login.top", { name: "Bücher", officialUrl: "https://www.bücher.de/" })] }, idn).matched.map((brand) => brand.owner.id)).toEqual(["buecher"]);
	});

	test("a campaign imitating several brands gives each its own sites, the brand with most sites first", () => {
		const google = owner("google");
		const multi: Pick<Directory, "lookup" | "isDisabled"> = {
			lookup: (domain) => (domain === "google.com" ? { owner: google, via: "domain" } : directory.lookup(domain)),
			isDisabled: () => false,
		};
		const sites = [
			site("a.top", { name: "Google", officialUrl: "https://accounts.google.com/" }),
			site("b.top", { name: "PayPal", officialUrl: "https://www.paypal.com/" }),
			site("c.top", { name: "PayPal", officialUrl: "https://www.paypal.com/" }),
		];
		expect(campaignBrands({ sites }, multi).matched.map((brand) => [brand.owner.id, brand.sites.length])).toEqual([["paypal", 2], ["google", 1]]);
	});
});
