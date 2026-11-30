import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { validateAbuseReportRequest } from "../abuse/contracts";
import { AbuseRepository } from "../abuse/repository";
import { jobs } from "../abuse/schema";
import type { WebsiteKitResource } from "../website/types";
import type { LinkDependencies } from "./link";
import { linkJob, linkJobKey } from "./queue";
import { CampaignRepository } from "./repository";
import { CAMPAIGN_RULES_VERSION, enqueueCampaignSweep, enqueueRulesSweep, linkSiteToCampaign } from "./sweep";

useTemporaryDatabase();

const KIT = "e".repeat(64);
const linking = {
	loadBackends: async () => [],
	loadPageTexts: async () => [{ name: "website.mhtml", text: "Sign in to your mailbox to read the document waiting for you from the shared drive today." }],
	libraryFor: async () => undefined,
	isPlatformHost: async () => false,
	loadPopularDomains: async () => new Set<string>(),
	loadPageFingerprints: async () => ({}),
	saveThumbnail: async () => undefined,
} as LinkDependencies;

async function site(id: bigint, host: string, options: { status?: "reported" | "invalid"; report?: boolean; kitResources?: WebsiteKitResource[] } = {}) {
	await SubmissionsEntity.create({
		id,
		kind: "website",
		data: { kind: "website", website: { url: `https://${host}/`, routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in" }] }], ...(options.kitResources ? { kitResources: options.kitResources } : {}) } },
		dedupeKey: `website-${host}`,
		status: options.status ?? "reported",
	});
	if (options.report === false) return undefined;
	const request = await validateAbuseReportRequest({ targets: [host], allegationCategory: "phishing", description: "Confirmed credential phishing.", observedUrls: [{ target: host, urls: [`https://${host}/`] }] });
	return (await AbuseRepository.createReport({ request, reporter: {}, submissionId: id })).reportId;
}

const jobsOfType = async (jobType: "link_campaign" | "describe_campaign" | "search_campaign_kits") => (await getDb()).select().from(jobs).where(eq(jobs.jobType, jobType)).all();

describe("the campaign sweep", () => {
	test("queues one link job per confirmed site with a report, spaced apart, once per label", async () => {
		await site(1n, "first-sweep-test.com");
		await site(2n, "second-sweep-test.com");
		await site(3n, "no-report-sweep-test.com", { report: false });
		await site(4n, "invalid-sweep-test.com", { status: "invalid" });
		const now = new Date("2026-11-20T00:00:00Z");
		expect(await enqueueCampaignSweep("rules-v1", now)).toBe(2);
		expect(await enqueueCampaignSweep("rules-v1", now)).toBe(2);
		const queued = await jobsOfType("link_campaign");
		expect(queued.map(({ payload, nextAttemptAt }) => ({ payload, at: nextAttemptAt.toISOString() }))).toEqual([
			{ payload: { submissionId: "1" }, at: "2026-11-20T00:00:00.000Z" },
			{ payload: { submissionId: "2" }, at: "2026-11-20T00:00:20.000Z" },
		]);
		// Another label, such as an operator's sweep, queues them again.
		await enqueueCampaignSweep("manual-2026-11-21", now);
		expect(await jobsOfType("link_campaign")).toHaveLength(4);
	});

	test("a rules sweep drops the jobs an older rules sweep still has waiting, never the ones that ran or a site's own link", async () => {
		const first = { submissionId: 1n, reportId: (await site(1n, "first-rules-test.com"))! };
		const second = { submissionId: 2n, reportId: (await site(2n, "second-rules-test.com"))! };
		const now = new Date("2026-11-20T00:00:00Z");
		await enqueueCampaignSweep(`rules-v${CAMPAIGN_RULES_VERSION - 2}`, now);
		await enqueueCampaignSweep(`rules-v${CAMPAIGN_RULES_VERSION - 1}`, now);
		await enqueueCampaignSweep("manual-2026-11-19", now);
		await AbuseRepository.enqueueJob(linkJob(first));
		// One job of the oldest sweep already ran.
		const db = await getDb();
		const [ran] = (await jobsOfType("link_campaign")).filter((job) => job.dedupeKey === linkJobKey(first, `rules-v${CAMPAIGN_RULES_VERSION - 2}`));
		db.update(jobs).set({ status: "completed" }).where(eq(jobs.id, ran!.id)).run();

		expect(await enqueueRulesSweep()).toBe(2);
		expect((await jobsOfType("link_campaign")).map((job) => `${job.dedupeKey} ${job.status}`).sort()).toEqual([
			`${linkJobKey(first)} queued`,
			`${linkJobKey(first, "manual-2026-11-19")} queued`,
			`${linkJobKey(second, "manual-2026-11-19")} queued`,
			`${linkJobKey(first, `rules-v${CAMPAIGN_RULES_VERSION - 2}`)} completed`,
			`${linkJobKey(first, `rules-v${CAMPAIGN_RULES_VERSION}`)} queued`,
			`${linkJobKey(second, `rules-v${CAMPAIGN_RULES_VERSION}`)} queued`,
		].sort());
		expect(linkJobKey(first)).toBe(`campaign-link:1:${first.reportId.toString()}`);
	});

	test("relinking a site unchanged starts no kit search again; joining a campaign or bringing a new kit file does (urlscan's quota is every campaign's)", async () => {
		const file = (sha256: string): WebsiteKitResource => ({ url: `https://quiet-sweep-test.com/${sha256.slice(0, 8)}.js`, mimeType: "application/javascript", size: 40_000, sha256 });
		const reportId = (await site(21n, "quiet-sweep-test.com", { kitResources: [file(KIT)] }))!;
		const member = { submissionId: 21n, reportId };
		const searches = async () => (await jobsOfType("search_campaign_kits")).map((job) => job.status);
		await linkSiteToCampaign(member, linking);
		expect(await searches()).toEqual(["queued"]);
		// The search ran its course (two quiet months) and ended.
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.jobType, "search_campaign_kits")).run();
		await linkSiteToCampaign(member, linking);
		await linkSiteToCampaign(member, linking);
		expect(await searches()).toEqual(["completed"]);
		// The capture's backfill found another of the kit's files: the campaign is searched by it.
		const stored = (await SubmissionsEntity.get(21n))!;
		const withFile = { ...stored, data: { kind: "website" as const, website: { ...(stored.data.kind === "website" ? stored.data.website : { url: "" }), kitResources: [file(KIT), file("d".repeat(64))] } } };
		await linkSiteToCampaign(member, { ...linking, loadSubmission: async () => withFile });
		expect((await searches()).sort()).toEqual(["completed", "queued"]);
	});

	test("a site is linked, described and searched; urlscan failing is recorded and leaves it linked, urlscan busy puts the backfill off", async () => {
		const reportId = (await site(11n, "kit-sweep-test.com", { kitResources: [{ url: "https://kit-sweep-test.com/app.js", mimeType: "application/javascript", size: 40_000, sha256: KIT }] }))!;
		const campaignId = await linkSiteToCampaign({ submissionId: 11n, reportId }, { ...linking, fetch: async () => { throw new Error("no urlscan call expected"); } });
		expect(campaignId).toBe((await CampaignRepository.campaignForMember({ submissionId: 11n, reportId }))!);
		expect((await jobsOfType("describe_campaign")).map(({ payload }) => payload)).toEqual([{ campaignId: campaignId!.toString() }]);
		expect((await jobsOfType("search_campaign_kits")).map(({ payload }) => payload?.campaignId)).toEqual([campaignId!.toString()]);

		// An old capture without files: urlscan answers garbage, the site is linked by what it has.
		const oldReport = (await site(12n, "old-sweep-test.com"))!;
		const broken = async () => new Response("not json", { status: 200 });
		expect(await linkSiteToCampaign({ submissionId: 12n, reportId: oldReport }, { ...linking, apiKey: "test", fetch: broken })).toBeDefined();
		expect((await AbuseRepository.listEvents(oldReport)).filter(({ eventType }) => eventType === "kit_backfill.checked").map(({ data }) => data.kind)).toEqual(["failed"]);

		// urlscan's daily quota used up: the site is linked now, its backfill runs when urlscan resets.
		const busyReport = (await site(13n, "busy-sweep-test.com"))!;
		const busy = async () => new Response("slow down", { status: 429, headers: { "X-Rate-Limit-Reset-After": "7200" } });
		const before = Date.now();
		expect(await linkSiteToCampaign({ submissionId: 13n, reportId: busyReport }, { ...linking, apiKey: "test", fetch: busy })).toBe((await CampaignRepository.campaignForMember({ submissionId: 13n, reportId: busyReport }))!);
		const deferred = (await AbuseRepository.listEvents(busyReport)).find(({ eventType }) => eventType === "kit_backfill.checked")!.data;
		expect(deferred).toMatchObject({ kind: "deferred" });
		const retry = (await jobsOfType("link_campaign")).find(({ dedupeKey }) => dedupeKey === linkJobKey({ submissionId: 13n, reportId: busyReport }, "backfill"))!;
		expect(retry).toMatchObject({ payload: { submissionId: "13" }, reportId: busyReport });
		expect(retry.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(7_200_000);
		// Nothing was concluded about urlscan's scans of the site.
		const stored = (await SubmissionsEntity.get(13n))!.data;
		expect(stored.kind === "website" && stored.website.urlscanKit).toBeUndefined();
	});
});
