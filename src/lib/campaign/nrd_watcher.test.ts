import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import type { FetchLike } from "../http/fetch";
import {
	NrdWatcher,
	isNrdWatcherEnabled,
	parseNrdLine,
	parseZoneFileNsRecords,
	startNrdWatcher,
	type ZoneDomainNsRecord,
} from "./nrd_watcher";
import type { ActiveCampaignWatch, VerifyCandidateResult } from "./proactive_discovery";

function sampleWatch(sldLabels: string[], campaignId = 42n): ActiveCampaignWatch {
	return {
		campaignId,
		reportId: 99n,
		sldLabels,
		knownHosts: new Set(["notchy.top"]),
		fingerprints: [
			{
				sha256: "a".repeat(64),
				pathname: "/assets/scripts/install.js",
				url: "https://notchy.top/assets/scripts/install.js",
				size: 2048,
			},
		],
		fingerprintHashes: new Set(["a".repeat(64)]),
	};
}

async function* linesFrom(text: string): AsyncIterable<string> {
	for (const line of text.split("\n")) {
		yield line;
	}
}

async function collectAsync<T>(iterable: AsyncIterable<T>): Promise<T[]> {
	const items: T[] = [];
	for await (const item of iterable) items.push(item);
	return items;
}

describe("isNrdWatcherEnabled", () => {
	test("is enabled by default and disabled only for false or 0", () => {
		expect(isNrdWatcherEnabled({})).toBe(true);
		expect(isNrdWatcherEnabled({ NRD_WATCHER_ENABLED: "true" })).toBe(true);
		expect(isNrdWatcherEnabled({ NRD_WATCHER_ENABLED: "1" })).toBe(true);
		expect(isNrdWatcherEnabled({ NRD_WATCHER_ENABLED: "false" })).toBe(false);
		expect(isNrdWatcherEnabled({ NRD_WATCHER_ENABLED: "FALSE" })).toBe(false);
		expect(isNrdWatcherEnabled({ NRD_WATCHER_ENABLED: "0" })).toBe(false);
	});
});

describe("parseNrdLine", () => {
	test("normalizes domains and ignores comments, blanks, and invalid entries", () => {
		expect(parseNrdLine("  NOTCHY.FIT.  ")).toBe("notchy.fit");
		expect(parseNrdLine("notchy.cc # inline comment")).toBe("notchy.cc");
		expect(parseNrdLine("# full line comment")).toBeUndefined();
		expect(parseNrdLine("   \t  ")).toBeUndefined();
		expect(parseNrdLine("localhost")).toBeUndefined();
	});
});

describe("parseZoneFileNsRecords", () => {
	test("groups contiguous NS records, strips trailing dots, handles continuation lines, and ignores non-NS records", async () => {
		const zoneText = [
			"; RFC 1035 test zone",
			"$TTL 172800",
			"$ORIGIN com.",
			"com. 900 IN SOA a.gtld-servers.net. nstld.verisign-grs.com. (",
			"    1700000000 ; serial",
			"    1800 ; refresh",
			"    900 ; retry",
			"    604800 ; expire",
			"    86400 ; minimum",
			")",
			"com. 172800 IN NS a.gtld-servers.net.",
			"com. 172800 IN DNSKEY 256 3 8 AwEAAa==",
			"NOTCHY.COM. 172800 IN NS NS1.EVILHOST.NET.",
			"NOTCHY.COM. 172800 IN NS NS2.EVILHOST.NET. ; inline comment",
			"\t172800 IN NS ns1.evilhost.net.",
			"notchy.com. 172800 IN DS 12345 13 2 ABCDEF",
			"ns1.notchy.com. 172800 IN A 198.51.100.10",
			"ns1.notchy.com. 172800 IN AAAA 2001:db8::1",
			"relative-domain IN NS ns1.relative.org.",
			"  IN NS ns2.relative.org.",
			"other.com. 172800 IN RRSIG NS 8 2 172800 20261231000000 20261201000000 12345 com. SIG==",
			"other.com. 172800 IN NS ns1.other.net.",
			"other.com. IN NS ns2.other.net.",
		].join("\n");

		const records = await collectAsync(parseZoneFileNsRecords(linesFrom(zoneText)));
		expect(records).toEqual([
			{ domain: "notchy.com", nameservers: ["ns1.evilhost.net", "ns2.evilhost.net"] },
			{ domain: "relative-domain.com", nameservers: ["ns1.relative.org", "ns2.relative.org"] },
			{ domain: "other.com", nameservers: ["ns1.other.net", "ns2.other.net"] },
		]);
	});
});

describe("NrdWatcher — daily NRD feed", () => {
	test("parses plain text feed, matches SLD, deduplicates via cache, and skips unchanged feed on ETag 304", async () => {
		const seenHeaders: Array<string | null> = [];
		const verifiedCalls: Array<{ domain: string; source: string; campaignId: bigint }> = [];

		const feedBody = [
			"# Daily NRD list",
			"",
			"unrelated-site.org",
			"NOTCHY.FIT.",
			"notchy.fit", // duplicate within same feed
			"  notchy.cc  # trailing comment",
			"random-domain.net",
		].join("\n");

		let requestCount = 0;
		const mockFetch: FetchLike = async (_input, init) => {
			requestCount += 1;
			const headers = new Headers(init?.headers);
			seenHeaders.push(headers.get("if-none-match"));
			if (headers.get("if-none-match") === '"etag-day-1"') {
				return new Response(null, { status: 304 });
			}
			return new Response(feedBody, {
				status: 200,
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					ETag: '"etag-day-1"',
				},
			});
		};

		const watcher = new NrdWatcher(
			{
				fetch: mockFetch,
				feedUrls: ["https://nrd.example.test/today.txt"],
				loadWatches: async () => [sampleWatch(["notchy"])],
				verifyCandidate: async ({ domain, campaign, source }): Promise<VerifyCandidateResult> => {
					verifiedCalls.push({ domain, source, campaignId: campaign.campaignId });
					return {
						status: "verified",
						url: `https://${domain}/`,
						matchedHashes: ["a".repeat(64)],
						matchedVia: "direct_asset",
						probedUrls: [`https://${domain}/assets/scripts/install.js`],
					};
				},
			},
			{},
		);

		const first = await watcher.pollOnce();
		expect(first.watchedLabels).toBe(1);
		expect(first.nrd).toEqual({
			feedUrl: "https://nrd.example.test/today.txt",
			status: "ok",
			domainsScanned: 5,
			candidatesChecked: 2,
			candidatesVerified: 2,
		});
		expect(first.czds.status).toBe("disabled");
		expect(verifiedCalls).toEqual([
			{ domain: "notchy.fit", source: "nrd_feed", campaignId: 42n },
			{ domain: "notchy.cc", source: "nrd_feed", campaignId: 42n },
		]);
		expect(seenHeaders).toEqual([null]);

		// Second poll sends If-None-Match and skips on 304.
		const second = await watcher.pollOnce();
		expect(second.nrd).toEqual({
			feedUrl: "https://nrd.example.test/today.txt",
			status: "not_modified",
			domainsScanned: 0,
			candidatesChecked: 0,
			candidatesVerified: 0,
		});
		expect(requestCount).toBe(2);
		expect(seenHeaders).toEqual([null, '"etag-day-1"']);
	});

	test("streams gzipped .gz NRD feed, enforces bounded concurrency and per-run verification cap", async () => {
		const gzippedBody = gzipSync(
			Buffer.from(
				[
					"# gzipped feed",
					"notchy.one",
					"notchy.com",
					"notchy.net",
					"notchy.org",
					"notchy.xyz",
					"notchy.shop",
				].join("\n"),
				"utf8",
			),
		);

		let inFlight = 0;
		let maxObservedInFlight = 0;
		const checked: string[] = [];

		const mockFetch: FetchLike = async () =>
			new Response(gzippedBody, {
				status: 200,
				headers: { "Content-Type": "application/gzip" },
			});

		const watcher = new NrdWatcher(
			{
				fetch: mockFetch,
				feedUrls: ["https://nrd.example.test/today.txt.gz"],
				verifyConcurrency: 2,
				maxVerificationsPerRun: 4,
				loadWatches: async () => [sampleWatch(["notchy"])],
				verifyCandidate: async ({ domain }): Promise<VerifyCandidateResult> => {
					inFlight += 1;
					maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
					checked.push(domain);
					await new Promise((resolve) => setTimeout(resolve, 15));
					inFlight -= 1;
					return { status: "unmatched", probedUrls: [] };
				},
			},
			{},
		);

		const summary = await watcher.pollOnce();
		expect(summary.nrd.status).toBe("ok");
		expect(summary.nrd.domainsScanned).toBe(6);
		expect(summary.nrd.candidatesChecked).toBe(4);
		expect(checked.length).toBe(4);
		expect(maxObservedInFlight).toBeLessThanOrEqual(2);
		expect(maxObservedInFlight).toBe(2);
	});

	test("falls back to secondary NRD feed URL when primary fails", async () => {
		const errors: string[] = [];
		const mockFetch: FetchLike = async (input) => {
			const url = String(input);
			if (url.includes("primary")) {
				return new Response("upstream error", { status: 503 });
			}
			return new Response("notchy.shop\n", { status: 200 });
		};

		const verified: string[] = [];
		const watcher = new NrdWatcher(
			{
				fetch: mockFetch,
				feedUrls: ["https://primary.test/today.txt.gz", "https://fallback.test/today.txt"],
				loadWatches: async () => [sampleWatch(["notchy"])],
				verifyCandidate: async ({ domain }) => {
					verified.push(domain);
					return { status: "unmatched", probedUrls: [] };
				},
				onError: (ctx) => errors.push(ctx),
			},
			{},
		);

		const summary = await watcher.pollOnce();
		expect(summary.nrd.status).toBe("ok");
		expect(summary.nrd.feedUrl).toBe("https://fallback.test/today.txt");
		expect(verified).toEqual(["notchy.shop"]);
		expect(errors).toEqual(["fetch NRD feed https://primary.test/today.txt.gz"]);
	});
});

describe("NrdWatcher — ICANN CZDS streaming zone-file client", () => {
	test("authenticates, lists zones, streams gzipped RFC 1035 zone, invokes onZoneDomainNs, and verifies SLD matches with source czds_zone", async () => {
		const zoneContent = [
			"; .xyz zone",
			"xyz. 172800 IN SOA ns1.nic.xyz. hostmaster.nic.xyz. 1 3600 600 86400 300",
			"xyz. 172800 IN NS ns1.nic.xyz.",
			"notchy.xyz. 172800 IN NS NS1.BULLETPROOF.HOST.",
			"notchy.xyz. 172800 IN NS NS2.BULLETPROOF.HOST.",
			"benign.xyz. 172800 IN NS ns1.cloudflare.com.",
			"benign.xyz. 172800 IN NS ns2.cloudflare.com.",
			"benign.xyz. 172800 IN A 192.0.2.1",
		].join("\n");
		const gzippedZone = gzipSync(Buffer.from(zoneContent, "utf8"));

		let authPayload: unknown;
		let linksAuthHeader: string | null = null;
		let zoneAuthHeader: string | null = null;
		let zoneCalls = 0;

		const mockFetch: FetchLike = async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);

			if (url === "https://nrd.example.test/empty.txt") {
				return new Response("", { status: 200 });
			}
			if (url === "https://auth.icann.test/api/authenticate") {
				authPayload = JSON.parse(String(init?.body ?? "{}"));
				return new Response(JSON.stringify({ accessToken: "czds-jwt-token" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "https://czds.icann.test/czds/downloads/links") {
				linksAuthHeader = headers.get("authorization");
				return new Response(JSON.stringify(["https://czds.icann.test/czds/downloads/xyz.zone"]), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "https://czds.icann.test/czds/downloads/xyz.zone") {
				zoneCalls += 1;
				zoneAuthHeader = headers.get("authorization");
				if (headers.get("if-none-match") === '"zone-etag-1"') {
					return new Response(null, { status: 304 });
				}
				return new Response(gzippedZone, {
					status: 200,
					headers: { "Content-Type": "application/gzip", ETag: '"zone-etag-1"' },
				});
			}
			return new Response("not found", { status: 404 });
		};

		const nsHookRecords: Array<{ record: ZoneDomainNsRecord; zoneUrl: string }> = [];
		const verifiedCalls: Array<{ domain: string; source: string }> = [];

		const watcher = new NrdWatcher(
			{
				fetch: mockFetch,
				feedUrls: ["https://nrd.example.test/empty.txt"],
				czds: {
					username: "analyst@example.org",
					password: "secret-password",
					authUrl: "https://auth.icann.test/api/authenticate",
					baseUrl: "https://czds.icann.test",
				},
				loadWatches: async () => [sampleWatch(["notchy"])],
				onZoneDomainNs: (record, { zoneUrl }) => {
					nsHookRecords.push({ record, zoneUrl });
				},
				verifyCandidate: async ({ domain, source }): Promise<VerifyCandidateResult> => {
					verifiedCalls.push({ domain, source });
					return {
						status: "verified",
						url: `https://${domain}/`,
						matchedHashes: ["a".repeat(64)],
						matchedVia: "direct_asset",
						probedUrls: [],
					};
				},
			},
			{},
		);

		const first = await watcher.pollOnce();
		expect(authPayload).toEqual({ username: "analyst@example.org", password: "secret-password" });
		expect(linksAuthHeader).toBe("Bearer czds-jwt-token");
		expect(zoneAuthHeader).toBe("Bearer czds-jwt-token");
		expect(nsHookRecords).toEqual([
			{
				zoneUrl: "https://czds.icann.test/czds/downloads/xyz.zone",
				record: { domain: "notchy.xyz", nameservers: ["ns1.bulletproof.host", "ns2.bulletproof.host"] },
			},
			{
				zoneUrl: "https://czds.icann.test/czds/downloads/xyz.zone",
				record: { domain: "benign.xyz", nameservers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] },
			},
		]);
		expect(verifiedCalls).toEqual([{ domain: "notchy.xyz", source: "czds_zone" }]);
		expect(first.czds).toEqual({
			status: "ok",
			zonesProcessed: 1,
			zonesNotModified: 0,
			domainsScanned: 2,
			candidatesChecked: 1,
			candidatesVerified: 1,
		});

		// Second poll skips unchanged zone via 304 Not Modified.
		const second = await watcher.pollOnce();
		expect(zoneCalls).toBe(2);
		expect(second.czds).toEqual({
			status: "ok",
			zonesProcessed: 0,
			zonesNotModified: 1,
			domainsScanned: 0,
			candidatesChecked: 0,
			candidatesVerified: 0,
		});
	});
});

describe("NrdWatcher — graceful error handling & lifecycle", () => {
	test("handles NRD feed failure and CZDS auth failure non-fatally", async () => {
		const errors: string[] = [];
		const mockFetch: FetchLike = async (input) => {
			const url = String(input);
			if (url.includes("authenticate")) {
				return new Response("unauthorized", { status: 401 });
			}
			throw new Error("ECONNRESET");
		};

		const watcher = new NrdWatcher(
			{
				fetch: mockFetch,
				feedUrls: ["https://broken.test/feed.txt"],
				czds: {
					username: "bad",
					password: "creds",
					authUrl: "https://auth.icann.test/api/authenticate",
					baseUrl: "https://czds.icann.test",
				},
				loadWatches: async () => [sampleWatch(["notchy"])],
				onError: (ctx) => errors.push(ctx),
			},
			{},
		);

		const summary = await watcher.pollOnce();
		expect(summary.nrd.status).toBe("failed");
		expect(summary.czds.status).toBe("failed");
		expect(errors).toEqual([
			"fetch NRD feed https://broken.test/feed.txt",
			"CZDS session setup",
		]);
	});

	test("startNrdWatcher returns no-op when disabled and runs/stops cleanly when enabled", async () => {
		let calls = 0;
		const noopStop = startNrdWatcher(
			{
				initialDelayMs: 5,
				pollIntervalMs: 100,
				loadWatches: async () => {
					calls += 1;
					return [];
				},
			},
			{ NRD_WATCHER_ENABLED: "false" },
		);
		await new Promise((resolve) => setTimeout(resolve, 25));
		noopStop();
		expect(calls).toBe(0);

		const stop = startNrdWatcher(
			{
				initialDelayMs: 10,
				pollIntervalMs: 5_000,
				loadWatches: async () => {
					calls += 1;
					return [];
				},
			},
			{},
		);
		await new Promise((resolve) => setTimeout(resolve, 35));
		stop();
		expect(calls).toBeGreaterThanOrEqual(1);
	});
});
