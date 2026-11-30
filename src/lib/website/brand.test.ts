import { describe, expect, test } from "bun:test";

import { brandNameKey, isSameBrand, phishingBrands } from "./brand";

describe("brand identity", () => {
	test("one brand by its official registrable domain, whatever it is called", () => {
		expect(isSameBrand({ name: "AWS", officialUrl: "https://aws.amazon.com/" }, { name: "Amazon", officialUrl: "https://www.amazon.com/" })).toBe(true);
		expect(isSameBrand({ name: "Gov", officialUrl: "https://www.gov.uk/" }, { name: "HMRC", officialUrl: "https://hmrc.gov.uk/" })).toBe(false);
		// Two tenants of one platform are two sites, never one brand.
		expect(isSameBrand({ name: "Acme", officialUrl: "https://acme.vercel.app/" }, { name: "Beta", officialUrl: "https://beta.vercel.app/" })).toBe(false);
		expect(isSameBrand({ name: "Acme", officialUrl: "https://acme.github.io/" }, { name: "Beta", officialUrl: "https://beta.github.io/docs" })).toBe(false);
		expect(isSameBrand({ name: "Acme", officialUrl: "https://acme.blogspot.com/" }, { name: "Acme Blog", officialUrl: "https://www.acme.blogspot.com/" })).toBe(true);
		expect(isSameBrand({ name: "Google", officialUrl: "https://www.google.com/" }, { name: "Gmail", officialUrl: "https://mail.google.com/" })).toBe(true);
		// A public suffix alone is no brand's domain.
		expect(isSameBrand({ name: "A Corp", officialUrl: "https://co.uk/" }, { name: "B Corp", officialUrl: "https://co.uk/" })).toBe(false);
	});

	test("one brand by its name without case, accents, spacing or punctuation, whatever its address", () => {
		expect(isSameBrand({ name: "Meta", officialUrl: "https://www.facebook.com/" }, { name: " META ", officialUrl: "https://about.meta.com/" })).toBe(true);
		expect(isSameBrand({ name: "Crédit Agricole", officialUrl: "https://www.credit-agricole.fr/" }, { name: "credit-agricole", officialUrl: "not a url" })).toBe(true);
		expect(brandNameKey("Coinbase Wallet")).toBe(brandNameKey("coinbase_wallet"));
	});

	test("different brands, unparsable addresses and names of punctuation only never match", () => {
		expect(isSameBrand({ name: "AWS", officialUrl: "https://aws.amazon.com/" }, { name: "XOPS", officialUrl: "https://xops.io/" })).toBe(false);
		expect(isSameBrand({ name: "MetaMask", officialUrl: "https://metamask.io/" }, { name: "EDIYA COFFEE", officialUrl: "https://www.ediya.com/" })).toBe(false);
		expect(isSameBrand({ name: "--", officialUrl: "nope" }, { name: "!!", officialUrl: "nope" })).toBe(false);
	});

	test("a case's brands come only from its phishing verdicts, across routes", () => {
		const meta = { name: "Meta", officialUrl: "https://www.facebook.com/" };
		const dhl = { name: "DHL", officialUrl: "https://www.dhl.com/" };
		expect(phishingBrands({
			routes: [
				{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", impersonatedBrand: meta }, { hopIndex: 1, finding: "phishing", phishingBasis: "payment_fraud" }] },
				{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "benign", impersonatedBrand: dhl }] },
				{ hops: [] },
			],
		})).toEqual([meta]);
		expect(phishingBrands({})).toEqual([]);
	});
});
