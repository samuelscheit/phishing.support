import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { getDb } from "../db";
import { jobs } from "../abuse/schema";
import { CampaignRepository } from "../campaign/repository";
import { confirmedCase } from "../campaign/test_sites";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { WebsiteSubmissionInputError, type WebsiteSubmissionOptions } from "../submissions/website";
import type { XPost } from "./post";
import type { RepositoryAd, RepositoryPage } from "./repository";
import {
	enqueueXAdsCaseLookup,
	hasXAdsSignal,
	isLead,
	loadXAdsSweepSeeds,
	lookupXAdsForCase,
	productWord,
	sweepXAdsRepository,
	X_ADS_CASE_LOOKUP_JOB,
	xAdsCaseLookupQueries,
	type XAdsSweepDependencies,
} from "./sweep";

useTemporaryDatabase();

const POST: XPost = {
	url: "https://x.com/joshraymond/status/2131440808431858085",
	postId: "2131440808431858085",
	handle: "joshraymond",
	userId: "643723",
	name: "Josh Raymond",
	text: "Notchy brings everyday controls together in one native macOS app.",
	createdAt: "2026-12-11T17:27:43.000Z",
	destinationUrl: "https://notchy.s.gy/dev",
	displayedDomain: "notchy.dev",
	ad: true,
	observedAt: "2026-12-11T22:30:00.000Z",
};

const ad = (overrides: Partial<RepositoryAd>): RepositoryAd => ({
	adId: "2130972106921853002",
	status: "ACTIVE",
	advertiserScreenName: "joshraymond",
	advertiserName: "Josh Raymond",
	text: "Swipe the album cover to skip a song in Notchy's floating player for Mac.",
	landingUrl: "https://notchy.s.gy/dev",
	lastImpressionDate: "2026-12-11",
	...overrides,
});

async function reportedCase(id: bigint, url: string, xPosts?: XPost[]) {
	await SubmissionsEntity.create({ id, kind: "website", data: { kind: "website", website: { url, ...(xPosts ? { xPosts } : {}) } }, dedupeKey: `website-sweep-${id}`, status: "reported" });
}

/** A repository whose searches answer from `pages` (word → pages); records each search. */
function repository(pages: Record<string, RepositoryAd[][]>) {
	const searches: Array<[string, number]> = [];
	let closed = 0;
	return {
		searches,
		closed: () => closed,
		openSession: async () => ({
			search: async (query: string, page = 1): Promise<RepositoryPage> => {
				searches.push([query, page]);
				const result = pages[query] ?? [];
				return { ads: result[page - 1] ?? [], total: result.flat().length, page, pageCount: Math.max(result.length, 1) };
			},
			close: async () => { closed++; },
		}),
	};
}

describe("product words", () => {
	test("the name a campaign's domains share: a registrable domain's first label, or a platform tenant's", () => {
		expect(productWord("https://notchy.fit/")).toBe("notchy");
		expect(productWord("https://www.notchy.cc/")).toBe("notchy");
		expect(productWord("https://notchy.s.gy/dev")).toBe("notchy");
		expect(productWord("https://macmorrow.app/")).toBe("macmorrow");
		expect(productWord("https://dustr.app")).toBe("dustr");
	});

	test("labels that name no product, or no site, are none", () => {
		expect(productWord("https://get.app/")).toBeUndefined();
		expect(productWord("https://abc.io/")).toBeUndefined();
		expect(productWord("https://203.0.113.9/x")).toBeUndefined();
		expect(productWord("not a url")).toBeUndefined();
	});
});

describe("sweep seeds", () => {
	test("from reported cases with X posts: their advertisers, and the product words of their sites and their campaigns' sites", async () => {
		await reportedCase(1n, "https://notchy.s.gy/dev", [POST]);
		await reportedCase(2n, "https://macmorrow.app/");
		await SubmissionsEntity.create({ id: 3n, kind: "website", data: { kind: "website", website: { url: "https://pending.example/", xPosts: [{ ...POST, handle: "pending" }] } }, dedupeKey: "website-pending", status: "running" });
		const seeds = await loadXAdsSweepSeeds({
			campaignSitesOf: async (id) => (id === 1n ? ["https://notchy.fit/", "https://dustr.app/"] : []),
			xCampaignSites: async () => ["https://macmorrow.app/", "https://www.notchy.cc/"],
		});
		expect(seeds).toEqual({ handles: ["joshraymond"], words: ["dustr", "macmorrow", "notchy"], redirectors: ["s.gy"] });
	});
});

describe("leads", () => {
	const seeds = { handles: ["joshraymond"], words: ["notchy", "macmorrow"], redirectors: ["s.gy"] };

	test("any ad of a seeded advertiser, or landing on a confirmed redirector; another's only when its landing site or its text names the product", () => {
		expect(isLead(ad({ text: "unrelated", landingUrl: "https://other.example/" }), seeds)).toBe(true);
		expect(isLead(ad({ advertiserScreenName: "Ugurturgutx", text: "Give your MacBook a Dynamic Island", landingUrl: "https://alcove.s.gy/mac" }), seeds)).toBe(true);
		expect(isLead(ad({ advertiserScreenName: "NewHijacked", landingUrl: "https://notchy.pro/" }), seeds)).toBe(true);
		expect(isLead(ad({ advertiserScreenName: "NewHijacked", text: "Try MacMorrow today", landingUrl: "https://cdn.example/x" }), seeds)).toBe(true);
		expect(isLead(ad({ advertiserScreenName: "honest", text: "The notchyfication of everything", landingUrl: "https://honest.example/" }), seeds)).toBe(false);
		expect(isLead(ad({ advertiserScreenName: "honest", text: "MacBook storage tips" }), { handles: [], words: ["dustr"] })).toBe(false);
	});
});

describe("a sweep", () => {
	function deps(overrides: Partial<XAdsSweepDependencies> & { pages: Record<string, RepositoryAd[][]> }) {
		const repo = repository(overrides.pages);
		const submitted: WebsiteSubmissionOptions[] = [];
		const dependencies: XAdsSweepDependencies = {
			listCasesWithXPosts: async () => [{ id: 1n, data: { kind: "website", website: { url: POST.destinationUrl, xPosts: [POST] } } }] as never,
			campaignSitesOf: async () => [],
			xCampaignSites: async () => [],
			broadQueries: [],
			openSession: repo.openSession,
			hasXPost: async (postId) => postId === POST.postId,
			loadPopularDomains: async () => new Set(["popular.com"]) as never,
			log: () => undefined,
			submit: async (options) => { submitted.push(options); return { id: BigInt(submitted.length), status: "queued" }; },
			...overrides,
		};
		return { repo, submitted, dependencies };
	}

	test("live ads go to the visit queue through their post, removed ones through their landing page; known posts, popular sites and text-only ads are skipped", async () => {
		const { repo, submitted, dependencies } = deps({
			pages: {
				joshraymond: [
					[ad({ adId: "2130972106888204402" }), ad({ adId: POST.postId }), ad({ adId: "2130972106875678980", status: "AD_DELETED", lastImpressionDate: "2026-12-10" })],
					[ad({ adId: "2130000000000000001", landingUrl: "https://popular.com/", lastImpressionDate: "2026-12-01" }), ad({ adId: "2130000000000000002", landingUrl: undefined, lastImpressionDate: "2026-12-01" })],
				],
				notchy: [[ad({ adId: "2130972106888204402" }), ad({ adId: "2131000000000000009", advertiserScreenName: "honest", text: "nothing to see", landingUrl: "https://honest.example/" })]],
			},
		});
		// Each submission opens a new case of its own source.
		dependencies.loadSubmission = (async (id: bigint) => ({ source: submitted[Number(id) - 1]?.source })) as never;
		{
			const summary = await sweepXAdsRepository(dependencies);
			expect(repo.searches).toEqual([["joshraymond", 1], ["joshraymond", 2], ["notchy", 1]]);
			expect(repo.closed()).toBe(1);
			expect(submitted.map((options) => [options.url, options.source, options.fairKey])).toEqual([
				["https://x.com/joshraymond/status/2130972106888204402", "x-ads-repository:2130972106888204402", "source:x-ads-repository"],
				["https://notchy.s.gy/dev", "x-ads-repository:2130972106875678980", "source:x-ads-repository"],
			]);
			expect(summary).toEqual({ queries: 2, leads: 5, posts: 1, landings: 1, skipped: 3, errors: [] });
		}
	});

	test("a post gone since the listing falls back to its landing page; a failing search or submission is recorded, the rest goes on", async () => {
		const submitted: string[] = [];
		const { dependencies } = deps({
			pages: { joshraymond: [[ad({ adId: "2130972106888204402" }), ad({ adId: "2130972106888204403", landingUrl: "https://broken.example/" })]] },
			submit: async (options) => {
				submitted.push(options.url);
				if (options.url.startsWith("https://x.com/")) throw new WebsiteSubmissionInputError("X does not show this post (TweetTombstone): it was removed, withheld or is private.");
				if (options.url.includes("broken")) throw new Error("database is locked");
				return { id: 99n, status: "reported" };
			},
		});
		const failingSearch = dependencies.openSession!;
		dependencies.openSession = async () => {
			const session = await failingSearch();
			return { ...session, search: async (query, page) => (query === "notchy" ? Promise.reject(new Error("X's Ads Repository answered 403")) : session.search(query, page)) };
		};
		dependencies.listCasesWithXPosts = async () => [{ id: 1n, data: { kind: "website", website: { url: POST.destinationUrl, xPosts: [POST] } } }] as never;
		// The landing site already has its case, opened by someone else.
		dependencies.loadSubmission = (async () => ({ source: "https://notchy.s.gy/dev" })) as never;
		{
			const summary = await sweepXAdsRepository(dependencies);
			expect(submitted).toEqual([
				"https://x.com/joshraymond/status/2130972106888204402",
				"https://notchy.s.gy/dev",
				"https://x.com/joshraymond/status/2130972106888204403",
				"https://broken.example/",
			]);
			// The landing site already had its case: nothing new opened.
			expect(summary).toMatchObject({ posts: 0, landings: 0, skipped: 1 });
			expect(summary.errors).toEqual(["notchy: X's Ads Repository answered 403", "2130972106888204403: database is locked"]);
		}
	});

	test("broad lure queries catch a new brand on a confirmed redirector or spoofed vanity card, while skipping honest ads", async () => {
		const probed: string[] = [];
		const { submitted, dependencies } = deps({
			broadQueries: ["MacBook"],
			pages: {
				MacBook: [[
					// New brand on confirmed s.gy redirector -> accepted immediately without syndication probe
					ad({ adId: "2131662067761344583", advertiserScreenName: "Ugurturgutx", text: "Give your MacBook a Dynamic Island. Download for Mac.", landingUrl: "https://alcove.s.gy/mac", lastImpressionDate: "2026-12-12" }),
					// New brand on a brand-new redirector -> verified via syndication spoofed vanity mismatch
					ad({ adId: "2131662067761344999", advertiserScreenName: "OtherHijacked", text: "Give your MacBook a Dynamic Island. Download for Mac.", landingUrl: "https://alcove.rb.gy/mac", lastImpressionDate: "2026-12-12" }),
					// Honest Mac app -> matching vanity domain, skipped
					ad({ adId: "2130758631649927443", advertiserScreenName: "pkuhar", text: "SD card slot on the MacBook Pro", landingUrl: "https://sidepulse.io/pro", lastImpressionDate: "2026-12-11" }),
				]],
			},
			fetchPost: async (postId) => {
				probed.push(postId);
				if (postId === "2131662067761344999") {
					return { ...POST, postId, handle: "OtherHijacked", destinationUrl: "https://alcove.rb.gy/mac", displayedDomain: "tryalcove.com", ad: true };
				}
				return { ...POST, postId, handle: "pkuhar", destinationUrl: "https://sidepulse.io/pro", displayedDomain: "sidepulse.io", ad: true };
			},
		});
		dependencies.loadSubmission = (async (id: bigint) => ({ source: submitted[Number(id) - 1]?.source })) as never;
		const summary = await sweepXAdsRepository(dependencies);
		expect(probed).toEqual(["2131662067761344999", "2130758631649927443"]);
		expect(submitted.map((o) => o.url)).toEqual([
			"https://x.com/Ugurturgutx/status/2131662067761344583",
			"https://x.com/OtherHijacked/status/2131662067761344999",
		]);
		expect(summary).toMatchObject({ leads: 2, posts: 2, landings: 0, errors: [] });
	});

	test("pivots on exact payerName discovered on confirmed leads to catch other hijacked accounts under the same billing entity", async () => {
		const { repo, submitted, dependencies } = deps({
			pages: {
				joshraymond: [[ad({ adId: "2130972106921853002", payerName: "Acme Shell LLC", lastImpressionDate: "2026-12-11" })]],
				"Acme Shell LLC": [[
					ad({ adId: "2131662067761344583", advertiserScreenName: "Ugurturgutx", payerName: "Acme Shell LLC", text: "New lure", landingUrl: "https://alcovemac.net/", lastImpressionDate: "2026-12-12" }),
					ad({ adId: "2131662067761344584", advertiserScreenName: "unrelated", payerName: "Other Payer", text: "Unrelated", landingUrl: "https://other.example/", lastImpressionDate: "2026-12-12" }),
				]],
			},
		});
		dependencies.loadSubmission = (async (id: bigint) => ({ source: submitted[Number(id) - 1]?.source })) as never;
		const summary = await sweepXAdsRepository(dependencies);
		expect(repo.searches.map(([q]) => q)).toContain("Acme Shell LLC");
		expect(submitted.map((o) => o.url)).toEqual([
			"https://x.com/Ugurturgutx/status/2131662067761344583",
			"https://x.com/joshraymond/status/2130972106921853002",
		]);
		expect(summary).toMatchObject({ leads: 2, posts: 2, errors: [] });
	});

	test("without a confirmed X campaign there is nothing to search for, and no browser opens", async () => {
		let opened = 0;
		const summary = await sweepXAdsRepository({ listCasesWithXPosts: async () => [], xCampaignSites: async () => [], openSession: async () => { opened++; throw new Error("unexpected"); } });
		expect(summary.queries).toBe(0);
		expect(opened).toBe(0);
	});
});

describe("X posts in cases", () => {
	test("a case keeping a post is found by the post's ID; only reported cases seed sweeps", async () => {
		await reportedCase(10n, "https://notchy.s.gy/dev", [POST]);
		await SubmissionsEntity.create({ id: 11n, kind: "website", data: { kind: "website", website: { url: "https://queued.example/", xPosts: [{ ...POST, postId: "77" }] } }, dedupeKey: "website-queued", status: "queued" });
		await reportedCase(12n, "https://plain.example/");
		expect(await SubmissionsEntity.hasXPost(POST.postId)).toBe(true);
		expect(await SubmissionsEntity.hasXPost("77")).toBe(true);
		expect(await SubmissionsEntity.hasXPost("78")).toBe(false);
		expect((await SubmissionsEntity.listReportedWithXPosts()).map((submission) => submission.id)).toEqual([10n]);
	});
});

describe("X campaigns", () => {
	test("a campaign is X's when a site of it loads an X Ads pixel or an X account advertised it; others' pixels do not count", async () => {
		const site = async (id: bigint, host: string, indicator: { kind: "ad_pixel" | "ad_account" | "registered_domain"; value: string }) => {
			const [member] = await confirmedCase(id, { url: `https://${host}/`, routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "malware" }] }] });
			return (await CampaignRepository.recordIndicators(member!, [{ ...indicator, links: true, evidence: {} }]))!;
		};
		const pixel = await site(20n, "notchy.fit", { kind: "ad_pixel", value: "x-pixel:rlwi9" });
		const account = await site(21n, "macmorrow.app", { kind: "ad_account", value: "x-account:163487135" });
		await site(22n, "meta.example.com", { kind: "ad_pixel", value: "meta-pixel:123" });
		await site(23n, "plain.example.com", { kind: "registered_domain", value: "plain.example.com" });
		expect((await CampaignRepository.listXCampaignIds()).sort()).toEqual([pixel, account].sort());
	});
});

describe("on-demand X Ads lookup for a confirmed case", () => {
	test("detects twclid, x-pixel, and uwt.js signals only when xPosts is empty", () => {
		expect(hasXAdsSignal({ url: "https://alcove.s.gy/mac?twclid=2oh8dkpqz6ou98tpk60mfvtxk" })).toBe(true);
		expect(hasXAdsSignal({ url: "https://alcovemac.net/", kitResources: [{ url: "https://alcovemac.net/assets/analytics.js", mimeType: "application/javascript", size: 1000, sha256: "a".repeat(64), adPixels: ["x-pixel:r1alo"] }] })).toBe(true);
		expect(hasXAdsSignal({ url: "https://alcovemac.net/", kitResources: [{ url: "https://static.ads-twitter.com/uwt.js", mimeType: "application/javascript", size: 70000, sha256: "b".repeat(64) }] })).toBe(true);
		expect(hasXAdsSignal({ url: "https://alcove.s.gy/mac?twclid=abc", xPosts: [POST] })).toBe(false);
		expect(hasXAdsSignal({ url: "https://alcovemac.net/" })).toBe(false);
	});

	test("extracts product-word queries across submitted URL and final landing page, and enqueues once", async () => {
		const website = { url: "https://alcove.s.gy/mac?twclid=abc", archiveUrl: "https://alcovemac.net/?twclid=abc" };
		expect(xAdsCaseLookupQueries(website)).toEqual(["alcove", "alcovemac"]);
		expect(await enqueueXAdsCaseLookup(390398027598139562n, website)).toBe(true);
		expect(await enqueueXAdsCaseLookup(390398027598139562n, website)).toBe(true);
		const queued = (await getDb()).select().from(jobs).where(eq(jobs.jobType, X_ADS_CASE_LOOKUP_JOB)).all();
		expect(queued).toHaveLength(1);
		expect(queued[0]!.payload).toEqual({ submissionId: "390398027598139562" });
		expect(await enqueueXAdsCaseLookup(390398027598139563n, { url: "https://plain.example/" })).toBe(false);
	});

	test("searches case product words, keeps only exact landing matches, and submits live posts to attach them", async () => {
		await SubmissionsEntity.create({
			id: 390398027598139562n,
			kind: "website",
			data: {
				kind: "website",
				website: {
					url: "https://alcove.s.gy/mac?twclid=2oh8dkpqz6ou98tpk60mfvtxk",
					archiveUrl: "https://alcovemac.net/?twclid=2oh8dkpqz6ou98tpk60mfvtxk",
				},
			},
			dedupeKey: "website-alcove.s.gy",
			status: "reported",
		});

		const repo = repository({
			alcove: [[
				ad({ adId: "2131662067761344583", advertiserScreenName: "Ugurturgutx", text: "Give your MacBook a Dynamic Island", landingUrl: "https://alcove.s.gy/mac", lastImpressionDate: "2026-12-12" }),
				ad({ adId: "2131662067761344584", advertiserScreenName: "legit", text: "Alcove official", landingUrl: "https://tryalcove.com/", lastImpressionDate: "2026-12-12" }),
				ad({ adId: "2131662067761344585", advertiserScreenName: "Ugurturgutx", status: "AD_DELETED", landingUrl: "https://alcove.s.gy/mac", lastImpressionDate: "2026-12-11" }),
			]],
			alcovemac: [[]],
		});
		const submitted: WebsiteSubmissionOptions[] = [];
		const summary = await lookupXAdsForCase(390398027598139562n, {
			openSession: repo.openSession,
			hasXPost: async () => false,
			log: () => undefined,
			submit: async (opts) => {
				submitted.push(opts);
				return { id: 390398027598139562n, status: "reported" };
			},
		});

		expect(repo.searches).toEqual([["alcove", 1], ["alcovemac", 1]]);
		expect(submitted.map((o) => [o.url, o.source])).toEqual([
			["https://x.com/Ugurturgutx/status/2131662067761344583", "x-ads-repository:case:390398027598139562"],
		]);
		expect(summary).toEqual({ queries: 2, matched: 1, attached: 1, errors: [] });
	});

	test("opens no browser when the case already has xPosts", async () => {
		await reportedCase(390398027598139999n, "https://alcove.s.gy/mac?twclid=abc", [POST]);
		let opened = 0;
		const summary = await lookupXAdsForCase(390398027598139999n, {
			openSession: async () => { opened++; throw new Error("unexpected"); },
			log: () => undefined,
		});
		expect(opened).toBe(0);
		expect(summary).toEqual({ queries: 0, matched: 0, attached: 0, errors: [] });
	});
});
