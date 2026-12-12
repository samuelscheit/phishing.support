import { describe, expect, test } from "bun:test";

import { extractXPixelIds } from "./ad_pixels";
import { extractIndicators } from "./indicators";
import type { Submission } from "../db/schema";

describe("extractXPixelIds", () => {
	test("extracts X pixel IDs from twq config/init calls and adsct beacons", () => {
		expect(extractXPixelIds(`window.twq('config','rlwi9');`)).toEqual(["rlwi9"]);
		expect(extractXPixelIds(`twq("init", "O12AB"); twq('config', 'rlwi9');`)).toEqual(["o12ab", "rlwi9"]);
		expect(extractXPixelIds(`<img src="https://analytics.twitter.com/i/adsct?txn_id=RlWi9&p_id=Twitter">`)).toEqual(["rlwi9"]);
		expect(extractXPixelIds(`https://t.co/i/adsct?bci=4&txn_id=abc123&p_id=Twitter`)).toEqual(["abc123"]);
	});

	test("deduplicates and ignores unrelated scripts", () => {
		expect(extractXPixelIds(`twq('config','rlwi9'); window.twq("config", "RLWI9");`)).toEqual(["rlwi9"]);
		expect(extractXPixelIds(`console.log("hello world");`)).toEqual([]);
	});
});

describe("ad_pixel campaign indicator extraction", () => {
	test("emits linking ad_pixel indicators from first-party kit scripts and skips popular hosts", async () => {
		const submission: Submission = {
			id: 500n,
			kind: "website",
			status: "reported",
			data: {
				kind: "website",
				website: {
					url: "https://notchy.fit/",
					archiveUrl: "https://notchy.fit/",
					kitResources: [
						{
							url: "https://notchy.fit/assets/portal-analytics.js",
							mimeType: "application/javascript",
							size: 5371,
							sha256: "5c878f572dbe028b9fc610d3b651d00477d22271962ecfb21850457f6022a7da",
							adPixels: ["x-pixel:rlwi9"],
						},
						{
							url: "https://static.ads-twitter.com/uwt.js",
							mimeType: "application/javascript",
							size: 70075,
							sha256: "859a2cd95abf519f17caf2e65f2523d245f8f76fda88f130dbde371b7831d7b7",
							adPixels: ["x-pixel:shouldskip"],
						},
					],
					routes: [{ hops: [{ index: 0, url: "https://notchy.fit/", hostname: "notchy.fit", status: 200, contentCaptured: true }] }],
				},
			},
			createdAt: new Date("2026-12-11T21:00:00Z"),
			updatedAt: new Date("2026-12-11T21:00:00Z"),
		} as Submission;

		const indicators = await extractIndicators(
			{ submissionId: 500n, reportId: 501n, site: "notchy.fit" },
			{
				loadSubmission: async () => submission,
				loadBackends: async () => [],
				loadPageTexts: async () => [],
				libraryFor: async () => undefined,
				isPlatformHost: async () => false,
				loadPopularDomains: async () => new Set(["ads-twitter.com"]),
				loadPageFingerprints: async () => ({}),
			},
		);

		const pixels = indicators.filter((i) => i.kind === "ad_pixel");
		expect(pixels).toEqual([
			{
				kind: "ad_pixel",
				value: "x-pixel:rlwi9",
				links: true,
				evidence: { platform: "x", pixelId: "rlwi9", url: "https://notchy.fit/assets/portal-analytics.js" },
			},
		]);
	});
});

describe("ad_account campaign indicator extraction", () => {
	const post = { url: "https://x.com/joshraymond/status/2131440808431858085", postId: "2131440808431858085", handle: "joshraymond", userId: "643723", name: "Josh Raymond", text: "", createdAt: "2026-12-11T17:27:43.000Z", destinationUrl: "https://notchy.s.gy/dev", ad: true, observedAt: "2026-12-11T22:30:00.000Z" };
	const dependencies = (submission: Submission) => ({
		loadSubmission: async () => submission,
		loadBackends: async () => [],
		loadPageTexts: async () => [],
		libraryFor: async () => undefined,
		isPlatformHost: async () => false,
		loadPopularDomains: async () => new Set<string>(),
		loadPageFingerprints: async () => ({}),
	});
	const submission = {
		id: 600n,
		kind: "website",
		status: "reported",
		data: {
			kind: "website",
			website: {
				url: "https://notchy.s.gy/dev",
				archiveUrl: "https://notchy.fit/",
				xPosts: [post, { ...post, postId: "2131440808431858999", url: "https://x.com/joshraymond/status/2131440808431858999" }],
				routes: [{
					hops: [
						{ index: 0, url: "https://notchy.s.gy/dev", hostname: "notchy.s.gy", status: 302, redirectTo: "https://notchy.fit/" },
						{ index: 1, url: "https://notchy.fit/", hostname: "notchy.fit", status: 200, contentCaptured: true },
					],
					analyzedHopIndex: 1,
				}],
			},
		},
		createdAt: new Date("2026-12-11T21:00:00Z"),
		updatedAt: new Date("2026-12-11T21:00:00Z"),
	} as Submission;

	test("the case's site is linked to the X account that advertised it, once, by the account's stable ID", async () => {
		const indicators = await extractIndicators({ submissionId: 600n, reportId: 601n, site: "notchy.fit" }, dependencies(submission));
		expect(indicators.filter((indicator) => indicator.kind === "ad_account")).toEqual([
			{ kind: "ad_account", value: "x-account:643723", links: true, evidence: { platform: "x", userId: "643723", handle: "joshraymond", postUrl: "https://x.com/joshraymond/status/2131440808431858085" } },
		]);
	});

	test("a site of the chain the verdict does not rest on carries no advertiser", async () => {
		const indicators = await extractIndicators({ submissionId: 600n, reportId: 602n, site: "notchy.s.gy" }, dependencies(submission));
		expect(indicators.filter((indicator) => indicator.kind === "ad_account")).toEqual([]);
	});
});
