import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { validateAbuseReportRequest } from "../abuse/contracts";
import { AbuseRepository } from "../abuse/repository";
import { jobs } from "../abuse/schema";
import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { browserUserAgent } from "../network/service_identity";
import { sha256Hex } from "../util/hash";
import type { WhoISInfo } from "../website/info/info";
import type { WebsiteKitResource, WebsiteSiteAssessment } from "../website/types";
import { linkSiteMember, type LinkDependencies } from "./link";
import {
	buildNsPairWatchIndex,
	buildSldWatchIndex,
	extractCandidateSldLabel,
	loadActiveCampaignWatches,
	verifyAndEnqueueCandidate,
	type ActiveCampaignWatch,
} from "./proactive_discovery";
import { CampaignRepository } from "./repository";

useTemporaryDatabase();

const INSTALL_JS = "console.log('notchy-kit-install-payload-v1');" + " ".repeat(1_200);
const INSTALL_SHA = sha256Hex(INSTALL_JS);
const OTHER_JS = "console.log('unrelated-script');" + " ".repeat(1_200);

const PHISHING: WebsiteSiteAssessment[] = [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in" }];

const linking: LinkDependencies = {
	loadBackends: async () => [],
	loadPageTexts: async () => [],
	libraryFor: async () => undefined,
	isPlatformHost: async () => false,
	loadPopularDomains: async () => new Set(),
	loadPageFingerprints: async () => ({}),
	saveThumbnail: async () => undefined,
} as LinkDependencies;

async function createCampaignSite(
	id: bigint,
	host: string,
	kitResources: WebsiteKitResource[],
	createdAt: Date,
	whois?: WhoISInfo,
) {
	await SubmissionsEntity.create({
		id,
		kind: "website",
		data: {
			kind: "website",
			website: {
				url: `https://${host}/`,
				kitResources,
				routes: [{ hops: [], siteAssessments: PHISHING }],
				...(whois ? { whois } : {}),
			},
		},
		dedupeKey: `website-${host}`,
		status: "reported",
		source: `https://${host}/`,
	});
	// Override createdAt for active vs stale window testing.
	const db = await getDb();
	const { submissions } = await import("../db/schema");
	db.update(submissions).set({ createdAt }).where(eq(submissions.id, id)).run();

	const request = await validateAbuseReportRequest({
		targets: [host],
		allegationCategory: "phishing",
		description: "Confirmed phishing.",
		observedUrls: [{ target: host, urls: [`https://${host}/`] }],
	});
	const report = await AbuseRepository.createReport({ request, reporter: { reporterCountry: "DE" }, submissionId: id });
	const campaignId = (await linkSiteMember({ submissionId: id, reportId: report.reportId, site: host }, linking))!;
	return { reportId: report.reportId, campaignId };
}

const analysisJobs = async () => (await getDb()).select().from(jobs).where(eq(jobs.jobType, "analyze_kit_sibling")).all();

describe("extractCandidateSldLabel", () => {
	const popular = new Set(["google.com", "paypal.com", "example.org"]);

	test("extracts valid registrable SLD labels and strips subdomains", () => {
		expect(extractCandidateSldLabel("notchy.top", popular)).toBe("notchy");
		expect(extractCandidateSldLabel("www.notchy.cc", popular)).toBe("notchy");
		expect(extractCandidateSldLabel("sub.brandclone-kit.co.uk", popular)).toBe("brandclone-kit");
	});

	test("filters short, numeric, generic, Tranco popular, platform, and own-service domains", () => {
		// Short (< 4 chars) and numeric-only
		expect(extractCandidateSldLabel("abc.com", popular)).toBeUndefined();
		expect(extractCandidateSldLabel("1234.top", popular)).toBeUndefined();
		// Generic / hosting words
		expect(extractCandidateSldLabel("login.top", popular)).toBeUndefined();
		expect(extractCandidateSldLabel("support.cc", popular)).toBeUndefined();
		expect(extractCandidateSldLabel("hosting.xyz", popular)).toBeUndefined();
		// Tranco popular
		expect(extractCandidateSldLabel("google.com", popular)).toBeUndefined();
		expect(extractCandidateSldLabel("mail.paypal.com", popular)).toBeUndefined();
		// Platform / multi-tenant hosts
		expect(extractCandidateSldLabel("notchy.pages.dev", popular)).toBeUndefined();
		expect(extractCandidateSldLabel("notchy.weebly.com", popular)).toBeUndefined();
		expect(extractCandidateSldLabel("sites.google.com", popular)).toBeUndefined();
		// Own service hosts
		expect(extractCandidateSldLabel("phishing.support", popular)).toBeUndefined();
		expect(extractCandidateSldLabel("app.phishing.support", popular)).toBeUndefined();
		// Invalid / IP
		expect(extractCandidateSldLabel("1.2.3.4", popular)).toBeUndefined();
		expect(extractCandidateSldLabel("not-a-domain", popular)).toBeUndefined();
	});
});

describe("loadActiveCampaignWatches", () => {
	test("loads active campaigns within 14 days and skips stale ones", async () => {
		const now = new Date("2026-12-10T12:00:00Z");
		const recent = new Date("2026-12-05T12:00:00Z");
		const stale = new Date("2026-11-01T12:00:00Z");

		const active = await createCampaignSite(
			101n,
			"notchy.top",
			[{ url: "https://notchy.top/assets/scripts/install.js", mimeType: "application/javascript", size: INSTALL_JS.length, sha256: INSTALL_SHA }],
			recent,
		);
		await createCampaignSite(
			102n,
			"oldkit.top",
			[{ url: "https://oldkit.top/assets/scripts/old.js", mimeType: "application/javascript", size: OTHER_JS.length, sha256: sha256Hex(OTHER_JS) }],
			stale,
		);

		const watches = await loadActiveCampaignWatches({
			now: () => now,
			loadPopularDomains: async () => new Set(["google.com"]),
		});

		expect(watches).toHaveLength(1);
		expect(watches[0]!.campaignId).toBe(active.campaignId);
		expect(watches[0]!.reportId).toBe(active.reportId);
		expect(watches[0]!.sldLabels).toEqual(["notchy"]);
		expect(watches[0]!.knownHosts.has("notchy.top")).toBe(true);
		expect(watches[0]!.fingerprints[0]!.pathname).toBe("/assets/scripts/install.js");
		expect(watches[0]!.fingerprintHashes.has(INSTALL_SHA)).toBe(true);

		const index = buildSldWatchIndex(watches);
		expect(index.get("notchy")?.map((w) => w.campaignId)).toEqual([active.campaignId]);
	});

	test("populates cloudflareNsPairs (DNS + RDAP fallback) and observedTlds and builds NS-pair index", async () => {
		const now = new Date("2026-12-10T12:00:00Z");
		const recent = new Date("2026-12-08T12:00:00Z");
		const kitResource: WebsiteKitResource = {
			url: "https://notchy.top/assets/scripts/install.js",
			mimeType: "application/javascript",
			size: INSTALL_JS.length,
			sha256: INSTALL_SHA,
		};

		const first = await createCampaignSite(
			111n,
			"notchy.top",
			[kitResource],
			recent,
			{
				dns: {
					A: ["104.21.1.1"],
					AAAA: [],
					NS: ["SIMA.NS.CLOUDFLARE.COM.", "jobs.ns.cloudflare.com"],
					MX: [],
					CNAME: [],
					TXT: [],
				},
				ip_rdaps: [],
			},
		);

		// Second member in same campaign (same kit hash) has empty dns.NS (held domain) but populated rdap.nameservers.
		await createCampaignSite(
			112n,
			"www.notchy.cc",
			[{ ...kitResource, url: "https://www.notchy.cc/assets/scripts/install.js" }],
			recent,
			{
				dns: { A: [], AAAA: [], NS: [], MX: [], CNAME: [], TXT: [] },
				rdap: {
					domain: "notchy.cc",
					status: ["client hold"],
					events: {},
					nameservers: ["ADA.NS.CLOUDFLARE.COM", "BOB.NS.CLOUDFLARE.COM"],
					registrar: null,
				},
				ip_rdaps: [],
			},
		);

		const watches = await loadActiveCampaignWatches({
			now: () => now,
			loadPopularDomains: async () => new Set(),
		});

		const watch = watches.find((w) => w.campaignId === first.campaignId);
		expect(watch).toBeDefined();
		expect(watch!.cloudflareNsPairs).toEqual([
			"ada.ns.cloudflare.com,bob.ns.cloudflare.com",
			"jobs.ns.cloudflare.com,sima.ns.cloudflare.com",
		]);
		expect(watch!.observedTlds).toEqual(["cc", "top"]);

		const nsIndex = buildNsPairWatchIndex(watches);
		expect(nsIndex.get("jobs.ns.cloudflare.com,sima.ns.cloudflare.com")?.map((w) => w.campaignId)).toEqual([first.campaignId]);
		expect(nsIndex.get("ada.ns.cloudflare.com,bob.ns.cloudflare.com")?.map((w) => w.campaignId)).toEqual([first.campaignId]);

		// CT tailer opts out of NS-pair loading while keeping SLD watches and kit fingerprints intact.
		let submissionsLoaded = false;
		const sldOnly = await loadActiveCampaignWatches({
			now: () => now,
			includeNsPairs: false,
			loadPopularDomains: async () => new Set(),
			getSubmissionsByIds: async () => {
				submissionsLoaded = true;
				return [];
			},
		});
		const sldWatch = sldOnly.find((w) => w.campaignId === first.campaignId);
		expect(submissionsLoaded).toBe(false);
		expect(sldWatch?.sldLabels).toEqual(["notchy"]);
		expect(sldWatch?.cloudflareNsPairs).toEqual([]);
	});
});

describe("verifyAndEnqueueCandidate", () => {
	async function seedWatch(): Promise<ActiveCampaignWatch> {
		const now = new Date("2026-12-10T12:00:00Z");
		const created = await createCampaignSite(
			201n,
			"notchy.top",
			[{ url: "https://notchy.top/assets/scripts/install.js", mimeType: "application/javascript", size: INSTALL_JS.length, sha256: INSTALL_SHA }],
			now,
		);
		return {
			campaignId: created.campaignId,
			reportId: created.reportId,
			sldLabels: ["notchy"],
			cloudflareNsPairs: ["jobs.ns.cloudflare.com,sima.ns.cloudflare.com"],
			observedTlds: ["top"],
			knownHosts: new Set(["notchy.top"]),
			fingerprints: [{ sha256: INSTALL_SHA, pathname: "/assets/scripts/install.js", url: "https://notchy.top/assets/scripts/install.js", size: INSTALL_JS.length }],
			fingerprintHashes: new Set([INSTALL_SHA]),
		};
	}

	test("verifies via direct kit-asset pathname SHA-256 match, records find, logs event, and enqueues job once", async () => {
		const watch = await seedWatch();
		const seenHeaders: Array<Record<string, string>> = [];
		const fetch = async (input: string | URL, init?: RequestInit) => {
			seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
			if (String(input) === "https://notchy.fit/assets/scripts/install.js") {
				return new Response(INSTALL_JS, { status: 200, headers: { "content-type": "application/javascript" } });
			}
			return new Response("not found", { status: 404 });
		};

		const result = await verifyAndEnqueueCandidate(
			{ domain: "notchy.fit", campaign: watch, source: "ct_log" },
			{ fetch, loadPopularDomains: async () => new Set(), now: () => new Date("2026-12-10T12:05:00Z") },
		);

		expect(result.status).toBe("verified");
		if (result.status === "verified") {
			expect(result.matchedVia).toBe("direct_asset");
			expect(result.matchedHashes).toEqual([INSTALL_SHA]);
			expect(result.url).toBe("https://notchy.fit/");
		}
		expect(seenHeaders[0]?.["user-agent"]).toBe(browserUserAgent);

		// Verify DB side-effects: kit sibling find, abuse event, and analyze_kit_sibling job.
		const finds = await CampaignRepository.listKitSiblingFinds(INSTALL_SHA);
		expect(finds).toEqual([{ site: "website-notchy.fit", reportId: watch.reportId }]);

		const events = (await AbuseRepository.listEvents(watch.reportId)).filter((e) => e.eventType === "kit_siblings.discovered");
		expect(events).toHaveLength(1);
		expect(events[0]!.data).toMatchObject({
			campaignId: watch.campaignId.toString(),
			discoverySource: "ct_log",
			matchedVia: "direct_asset",
			candidates: ["notchy.fit"],
			matchedHashes: [INSTALL_SHA],
		});

		const queued = await analysisJobs();
		expect(queued).toHaveLength(1);
		expect(queued[0]!.dedupeKey).toBe("analyze-kit-sibling:website-notchy.fit");
		expect(queued[0]!.payload).toEqual({ url: "https://notchy.fit/", hashes: [INSTALL_SHA] });

		// Second call for the same domain is skipped because the job is already queued.
		let secondFetchCalled = false;
		const second = await verifyAndEnqueueCandidate(
			{ domain: "notchy.fit", campaign: watch, source: "ct_log" },
			{
				fetch: async () => {
					secondFetchCalled = true;
					return new Response(INSTALL_JS, { status: 200 });
				},
				loadPopularDomains: async () => new Set(),
			},
		);
		expect(second).toEqual({ status: "skipped", reason: "already_queued" });
		expect(secondFetchCalled).toBe(false);
	});

	test("falls back to HTML same-site <script src> probing when direct pathname misses", async () => {
		const watch = await seedWatch();
		const fetch = async (input: string | URL) => {
			const url = String(input);
			if (url === "https://notchy.cc/assets/scripts/install.js") return new Response("missing", { status: 404 });
			if (url === "https://notchy.cc/") {
				return new Response(
					`<html><head>
						<script src="https://cdn.unrelated.org/jquery.js"></script>
						<script src="/static/loader.js"></script>
					</head></html>`,
					{ status: 200, headers: { "content-type": "text/html" } },
				);
			}
			if (url === "https://notchy.cc/static/loader.js") {
				return new Response(INSTALL_JS, { status: 200, headers: { "content-type": "application/javascript" } });
			}
			return new Response("not found", { status: 404 });
		};

		const result = await verifyAndEnqueueCandidate(
			{ domain: "notchy.cc", campaign: watch, source: "nrd" },
			{ fetch, loadPopularDomains: async () => new Set() },
		);

		expect(result.status).toBe("verified");
		if (result.status === "verified") {
			expect(result.matchedVia).toBe("html_script");
			expect(result.matchedHashes).toEqual([INSTALL_SHA]);
			expect(result.probedUrls).toEqual([
				"https://notchy.cc/assets/scripts/install.js",
				"https://notchy.cc/",
				"https://notchy.cc/static/loader.js",
			]);
		}
	});

	test("rejects unmatched candidates without enqueueing or recording", async () => {
		const watch = await seedWatch();
		const fetch = async (input: string | URL) => {
			const url = String(input);
			if (url === "https://notchy.dev/assets/scripts/install.js") return new Response(OTHER_JS, { status: 200 });
			if (url === "https://notchy.dev/") return new Response(`<html><script src="/app.js"></script></html>`, { status: 200 });
			if (url === "https://notchy.dev/app.js") return new Response(OTHER_JS, { status: 200 });
			return new Response("not found", { status: 404 });
		};

		const result = await verifyAndEnqueueCandidate(
			{ domain: "notchy.dev", campaign: watch, source: "ct_log" },
			{ fetch, loadPopularDomains: async () => new Set() },
		);

		expect(result.status).toBe("unmatched");
		expect(await analysisJobs()).toHaveLength(0);
		expect(await CampaignRepository.listKitSiblingFinds(INSTALL_SHA)).toHaveLength(0);
	});

	test("falls back to HTML distinctive kit <link rel=stylesheet> probing when direct pathname misses", async () => {
		const modalCss = ".install-modal { display: flex; } /* " + "x".repeat(1500) + " */";
		const modalSha = sha256Hex(modalCss);
		const watch = await seedWatch();
		watch.fingerprints.push({
			sha256: modalSha,
			pathname: "/assets/install-modal.css",
			url: "https://notchy.top/assets/install-modal.css?v=20261207-6",
			size: modalCss.length,
		});
		watch.fingerprintHashes.add(modalSha);

		const fetch = async (input: string | URL) => {
			const url = String(input);
			if (url === "https://notchy.app/") {
				return new Response(
					`<html><head><link rel="stylesheet" href="/assets/app.css"><link rel="stylesheet" href="/v2/install-modal.css?v=2"></head></html>`,
					{ status: 200, headers: { "content-type": "text/html" } },
				);
			}
			if (url === "https://notchy.app/v2/install-modal.css?v=2") {
				return new Response(modalCss, { status: 200, headers: { "content-type": "text/css" } });
			}
			return new Response("not found", { status: 404 });
		};

		const result = await verifyAndEnqueueCandidate(
			{ domain: "notchy.app", campaign: watch, source: "ct_log" },
			{ fetch, loadPopularDomains: async () => new Set() },
		);

		expect(result.status).toBe("verified");
		if (result.status === "verified") {
			expect(result.matchedVia).toBe("html_script");
			expect(result.matchedHashes).toEqual([modalSha]);
		}
	});

	test("skips own-service, Tranco popular, already-known, and existing-submission domains before probing", async () => {
		const watch = await seedWatch();
		await SubmissionsEntity.create({
			id: 299n,
			kind: "website",
			data: { kind: "website", website: { url: "https://notchy.org/" } },
			dedupeKey: "website-notchy.org",
			status: "invalid",
		});

		let fetchCalled = false;
		const fetch = async () => {
			fetchCalled = true;
			return new Response(INSTALL_JS, { status: 200 });
		};
		const deps = { fetch, loadPopularDomains: async () => new Set(["notchy.com"]) };

		expect(await verifyAndEnqueueCandidate({ domain: "phishing.support", campaign: watch, source: "ct_log" }, deps))
			.toEqual({ status: "skipped", reason: "own_service" });
		expect(await verifyAndEnqueueCandidate({ domain: "notchy.com", campaign: watch, source: "ct_log" }, deps))
			.toEqual({ status: "skipped", reason: "popular_site" });
		expect(await verifyAndEnqueueCandidate({ domain: "notchy.top", campaign: watch, source: "ct_log" }, deps))
			.toEqual({ status: "skipped", reason: "known_host" });
		expect(await verifyAndEnqueueCandidate({ domain: "www.notchy.top", campaign: watch, source: "ct_log" }, deps))
			.toEqual({ status: "skipped", reason: "known_host" });
		expect(await verifyAndEnqueueCandidate({ domain: "notchy.org", campaign: watch, source: "ct_log" }, deps))
			.toEqual({ status: "skipped", reason: "existing_submission" });
		expect(fetchCalled).toBe(false);
	});

	test("records ns_pair_czds and ns_pair_nrd discovery sources on verified candidates", async () => {
		const watch = await seedWatch();
		const fetch = async (input: string | URL) => {
			if (String(input).endsWith("/assets/scripts/install.js")) {
				return new Response(INSTALL_JS, { status: 200, headers: { "content-type": "application/javascript" } });
			}
			return new Response("not found", { status: 404 });
		};

		const czdsRes = await verifyAndEnqueueCandidate(
			{ domain: "fresh-czds.top", campaign: watch, source: "ns_pair_czds" },
			{ fetch, loadPopularDomains: async () => new Set() },
		);
		const nrdRes = await verifyAndEnqueueCandidate(
			{ domain: "fresh-nrd.cc", campaign: watch, source: "ns_pair_nrd" },
			{ fetch, loadPopularDomains: async () => new Set() },
		);

		expect(czdsRes.status).toBe("verified");
		expect(nrdRes.status).toBe("verified");

		const events = (await AbuseRepository.listEvents(watch.reportId)).filter((e) => e.eventType === "kit_siblings.discovered");
		expect(events.map((e) => e.data.discoverySource)).toEqual(["ns_pair_czds", "ns_pair_nrd"]);
	});
});
