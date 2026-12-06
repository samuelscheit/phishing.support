import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { GET as manifestRoute } from "@/app/feeds/misp/manifest.json/route";
import { GET as eventRoute } from "@/app/feeds/misp/[file]/route";
import { GET as csvRoute } from "@/app/feeds/phishing.csv/route";
import { useTemporaryDatabase } from "../db/test_helpers";
import { sha256Hex } from "../util/hash";
import { SubmissionsEntity } from "../db/entities/submissions";
import { getDb } from "../db";
import { currentPublicFeed, publicFeedsEnabled, resetPublicFeedForTesting, type PublicFeed } from "./feed";
import { campaignIndicators, campaignMembers, campaigns } from "./schema";
import { publicWithdrawal } from "./withdrawals";
import { campaignEventUuid } from "./misp";
import { CampaignRepository } from "./repository";
import { confirmedCase } from "./test_sites";

useTemporaryDatabase();

const original = process.env.PUBLIC_FEEDS_ENABLED;
beforeEach(() => {
	resetPublicFeedForTesting();
	process.env.PUBLIC_FEEDS_ENABLED = "1";
});
afterAll(() => {
	resetPublicFeedForTesting();
	if (original === undefined) delete process.env.PUBLIC_FEEDS_ENABLED;
	else process.env.PUBLIC_FEEDS_ENABLED = original;
});

async function campaign(id: bigint, host: string): Promise<bigint> {
	const [member] = await confirmedCase(id, { url: `https://${host}/`, routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft" }] }] });
	return (await CampaignRepository.recordIndicators(member!, [{ kind: "registered_domain", value: host, links: true, evidence: {} }]))!;
}

const request = (path: string, headers: Record<string, string> = {}) => new Request(`https://phishing.support${path}`, { headers });
const event = (file: string, headers?: Record<string, string>) => eventRoute(request(`/feeds/misp/${file}`, headers), { params: Promise.resolve({ file }) });

describe("PUBLIC_FEEDS_ENABLED", () => {
	test("off while unset, empty, 0 or false, in any case and spacing; on for any other value", () => {
		for (const value of [undefined, "", "  ", "0", "false", "FALSE", " False ", "no", "off", "enabled"]) expect(publicFeedsEnabled({ PUBLIC_FEEDS_ENABLED: value })).toBe(false);
		for (const value of ["1", "true", "yes", " TRUE ", "Yes"]) expect(publicFeedsEnabled({ PUBLIC_FEEDS_ENABLED: value })).toBe(true);
	});

	test("every route answers 404 while it is off, though campaigns exist", async () => {
		const id = await campaign(1n, "kit-one-test.com");
		for (const value of [undefined, "0", "false"]) {
			if (value === undefined) delete process.env.PUBLIC_FEEDS_ENABLED;
			else process.env.PUBLIC_FEEDS_ENABLED = value;
			for (const response of [await manifestRoute(request("/feeds/misp/manifest.json")), await csvRoute(request("/feeds/phishing.csv")), await event(`${campaignEventUuid(id)}.json`)]) {
				expect(response.status).toBe(404);
				expect(response.headers.get("etag")).toBeNull();
				expect(response.headers.get("cache-control")).toBe("no-store");
				expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			}
		}
	});
});

describe("the feed routes", () => {
	test("serve the manifest, each event it lists and the CSV with their types and validators", async () => {
		const id = await campaign(1n, "kit-one-test.com");
		const manifest = await manifestRoute(request("/feeds/misp/manifest.json"));
		expect(manifest.status).toBe(200);
		expect(manifest.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(manifest.headers.get("cache-control")).toBe("public, max-age=300");
		expect(manifest.headers.get("x-content-type-options")).toBe("nosniff");
		const body = await manifest.text();
		expect(manifest.headers.get("etag")).toBe(`"${sha256Hex(body)}"`);
		const entries = JSON.parse(body) as Record<string, { "integrity:sha256": string; timestamp: string }>;
		expect(Object.keys(entries)).toEqual([campaignEventUuid(id)]);

		const file = await event(`${campaignEventUuid(id)}.json`);
		expect(file.status).toBe(200);
		const eventBody = await file.text();
		// The manifest's integrity hash is of the bytes served.
		expect(sha256Hex(eventBody)).toBe(entries[campaignEventUuid(id)]!["integrity:sha256"]);
		expect(JSON.parse(eventBody).Event.uuid).toBe(campaignEventUuid(id));
		expect(new Date(file.headers.get("last-modified")!).getTime()).toBe(Number(entries[campaignEventUuid(id)]!.timestamp) * 1000);

		const csv = await csvRoute(request("/feeds/phishing.csv"));
		expect(csv.status).toBe(200);
		expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8; header=present");
		expect((await csv.text()).split("\r\n")[1]).toStartWith("https://kit-one-test.com/,");
	});

	test("answer 404 for an unknown event, a malformed name and an uppercase UUID, and never echo the name", async () => {
		const id = await campaign(1n, "kit-one-test.com");
		const uuid = campaignEventUuid(id);
		for (const file of [`${campaignEventUuid(999n)}.json`, uuid, `${uuid}.json.bak`, `${uuid.toUpperCase()}.json`, "../manifest.json", "<script>.json"]) {
			const response = await event(file);
			expect(response.status).toBe(404);
			expect(await response.text()).toBe("Not found");
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		}
	});

	test("answer 304 without a body when If-None-Match names the current ETag, in a list, weak, or `*`; 200 when it names another", async () => {
		await campaign(1n, "kit-one-test.com");
		const first = await manifestRoute(request("/feeds/misp/manifest.json"));
		const etag = first.headers.get("etag")!;
		for (const header of [etag, `"stale", ${etag}`, `W/${etag}`, "*"]) {
			const response = await manifestRoute(request("/feeds/misp/manifest.json", { "if-none-match": header }));
			expect(response.status).toBe(304);
			expect(await response.text()).toBe("");
			expect(response.headers.get("etag")).toBe(etag);
			expect(response.headers.get("last-modified")).toBe(first.headers.get("last-modified"));
			expect(response.headers.get("content-type")).toBeNull();
		}
		const changed = await manifestRoute(request("/feeds/misp/manifest.json", { "if-none-match": "\"stale\"" }));
		expect(changed.status).toBe(200);
	});

	test("answer If-Modified-Since by Last-Modified, which If-None-Match overrides", async () => {
		await campaign(1n, "kit-one-test.com");
		const first = await csvRoute(request("/feeds/phishing.csv"));
		const lastModified = first.headers.get("last-modified")!;
		const at = new Date(lastModified).getTime();
		expect((await csvRoute(request("/feeds/phishing.csv", { "if-modified-since": lastModified }))).status).toBe(304);
		expect((await csvRoute(request("/feeds/phishing.csv", { "if-modified-since": new Date(at + 60_000).toUTCString() }))).status).toBe(304);
		expect((await csvRoute(request("/feeds/phishing.csv", { "if-modified-since": new Date(at - 1000).toUTCString() }))).status).toBe(200);
		expect((await csvRoute(request("/feeds/phishing.csv", { "if-modified-since": "not a date" }))).status).toBe(200);
		expect((await csvRoute(request("/feeds/phishing.csv", { "if-modified-since": lastModified, "if-none-match": "\"stale\"" }))).status).toBe(200);
	});

	test("reuse one render for five minutes, then serve it stale while one render replaces it in the background", async () => {
		await campaign(1n, "kit-one-test.com");
		const start = Date.now();
		// Concurrent requests share the render in flight.
		const [first, same] = await Promise.all([currentPublicFeed(start), currentPublicFeed(start)]);
		expect(same).toBe(first);
		expect(await currentPublicFeed(start + 1000)).toBe(first);
		const second = await campaign(2n, "other-test.org");
		expect(await currentPublicFeed(start + 299_000)).toBe(first);
		// Stale: served at once, the render starts behind it.
		expect(await currentPublicFeed(start + 300_000)).toBe(first);
		const later = await replaced(first, start + 300_000);
		expect(later.events.has(campaignEventUuid(second))).toBe(true);
		expect(later.manifest.etag).not.toBe(first.manifest.etag);
		expect(later.csv.etag).not.toBe(first.csv.etag);
		// The new render is fresh from its own time on.
		expect(await currentPublicFeed(start + 300_000 + 299_000)).toBe(later);
	});

	test("a withdrawal drops the rendered feed: the next request waits for a render without the site, and a render begun before it is never served", async () => {
		const kept = await campaign(1n, "kit-one-test.com");
		const withdrawn = await campaign(2n, "withdrawn-test.org");
		const first = await currentPublicFeed();
		expect(first.events.has(campaignEventUuid(withdrawn))).toBe(true);
		await SubmissionsEntity.update(2n, { status: "retracted" });
		await CampaignRepository.removeRetracted({ submissionIds: [2n], members: [] });
		const after = await currentPublicFeed();
		expect(after.events.has(campaignEventUuid(withdrawn))).toBe(false);
		expect(after.events.has(campaignEventUuid(kept))).toBe(true);

		// A render that read the record before a withdrawal answers whoever waited for it, then is dropped.
		resetPublicFeedForTesting();
		const early = currentPublicFeed();
		publicWithdrawal();
		const answered = await early;
		expect(await currentPublicFeed()).not.toBe(answered);
	});

	test("changed content never goes back in Last-Modified, even when the data it is made of is older", async () => {
		await campaign(1n, "kit-one-test.com");
		const gone = await campaign(2n, "withdrawn-test.org");
		const start = Date.now();
		const first = await currentPublicFeed(start);
		await SubmissionsEntity.update(2n, { status: "retracted" });
		await CampaignRepository.removeRetracted({ submissionIds: [2n], members: [] });
		// Every stored time put back before the first render's: the data alone would claim the change is older.
		const db = await getDb();
		db.update(campaigns).set({ updatedAt: new Date(0) }).run();
		db.update(campaignMembers).set({ joinedAt: new Date(0) }).run();
		db.update(campaignIndicators).set({ createdAt: new Date(0) }).run();
		const next = await currentPublicFeed(start + 1000);
		expect(next.events.has(campaignEventUuid(gone))).toBe(false);
		expect(next.manifest.etag).not.toBe(first.manifest.etag);
		expect(next.manifest.lastModified!.getTime()).toBeGreaterThanOrEqual(first.manifest.lastModified!.getTime() + 1000);
		expect(next.csv.lastModified!.getTime()).toBeGreaterThanOrEqual(first.csv.lastModified!.getTime() + 1000);
		// An If-Modified-Since from the first copy no longer matches.
		expect((await manifestRoute(request("/feeds/misp/manifest.json", { "if-modified-since": first.manifest.lastModified!.toUTCString() }))).status).toBe(200);
	});

	test("the data alone moves Last-Modified forward when a retraction empties a campaign", async () => {
		await campaign(1n, "kit-one-test.com");
		await campaign(2n, "withdrawn-test.org");
		const first = await currentPublicFeed();
		await Bun.sleep(1100);
		await SubmissionsEntity.update(2n, { status: "retracted" });
		await CampaignRepository.removeRetracted({ submissionIds: [2n], members: [] });
		const next = await currentPublicFeed();
		expect(Math.floor(next.manifest.lastModified!.getTime() / 1000)).toBeGreaterThan(Math.floor(first.manifest.lastModified!.getTime() / 1000));
	});
});

/** The feed once the background render replaced `stale`. */
async function replaced(stale: PublicFeed, now: number): Promise<PublicFeed> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const feed = await currentPublicFeed(now);
		if (feed !== stale) return feed;
		await Bun.sleep(5);
	}
	throw new Error("The background render never replaced the stale feed.");
}
