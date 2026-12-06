import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { GET as manifestRoute } from "@/app/feeds/misp/manifest.json/route";
import { GET as eventRoute } from "@/app/feeds/misp/[file]/route";
import { GET as csvRoute } from "@/app/feeds/phishing.csv/route";
import { useTemporaryDatabase } from "../db/test_helpers";
import { sha256Hex } from "../util/hash";
import { currentPublicFeed, publicFeedsEnabled, resetPublicFeedForTesting } from "./feed";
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

	test("reuse one render for five minutes, then render the change with a new ETag", async () => {
		await campaign(1n, "kit-one-test.com");
		const start = Date.now();
		// Concurrent requests share the render in flight.
		const pending = currentPublicFeed(start);
		expect(currentPublicFeed(start)).toBe(pending);
		const first = await pending;
		expect(await currentPublicFeed(start + 1000)).toBe(first);
		const second = await campaign(2n, "other-test.org");
		expect(await currentPublicFeed(start + 299_000)).toBe(first);
		const later = await currentPublicFeed(start + 300_000);
		expect(later).not.toBe(first);
		expect(later.events.has(campaignEventUuid(second))).toBe(true);
		expect(later.manifest.etag).not.toBe(first.manifest.etag);
		expect(later.csv.etag).not.toBe(first.csv.etag);
	});
});
