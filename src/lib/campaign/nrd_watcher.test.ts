import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import type { FetchLike } from "../http/fetch";
import {
	NrdWatcher,
	isNrdNsPivotEnabled,
	isNrdWatcherEnabled,
	parseNrdLine,
	parseZoneFileNsRecords,
	startNrdWatcher,
	streamResponseLines,
	type ZoneDomainNsRecord,
} from "./nrd_watcher";
import type { ActiveCampaignWatch, VerifyCandidateResult } from "./proactive_discovery";

function sampleWatch(
	sldLabels: string[],
	campaignId = 42n,
	extras: Partial<Pick<ActiveCampaignWatch, "cloudflareNsPairs" | "observedTlds">> = {},
): ActiveCampaignWatch {
	return {
		campaignId,
		reportId: 99n,
		sldLabels,
		cloudflareNsPairs: extras.cloudflareNsPairs ?? [],
		observedTlds: extras.observedTlds ?? [],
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
		expect(linksAuthHeader as string | null).toBe("Bearer czds-jwt-token");
		expect(zoneAuthHeader as string | null).toBe("Bearer czds-jwt-token");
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

	test("stopping mid-gzip-stream and mid-verification aborts cleanly without uncaughtException or unhandledRejection", async () => {
		const uncaught: unknown[] = [];
		const unhandled: unknown[] = [];
		const onUncaught = (err: unknown) => uncaught.push(err);
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUnhandled);

		try {
			// Produce a multi-chunk gzipped stream where chunk 1 yields a matching domain
			// and chunk 2 stays pending until the watcher is stopped.
			const gzipped = gzipSync(Buffer.from("notchy.fit\nnotchy.cc\n" + "filler-domain.example\n".repeat(500), "utf8"));
			const splitAt = Math.min(48, Math.floor(gzipped.byteLength / 2));
			let streamStartedResolve!: () => void;
			const streamStarted = new Promise<void>((resolve) => {
				streamStartedResolve = resolve;
			});
			let verifyStartedResolve!: () => void;
			const verifyStarted = new Promise<void>((resolve) => {
				verifyStartedResolve = resolve;
			});

			const mockFetch: FetchLike = async (_input, init) => {
				const signal = init?.signal ?? undefined;
				let sentFirst = false;
				const body = new ReadableStream<Uint8Array>({
					pull(controller) {
						if (!sentFirst) {
							sentFirst = true;
							controller.enqueue(gzipped.subarray(0, splitAt));
							streamStartedResolve();
							return;
						}
						return new Promise<void>((_resolve, reject) => {
							if (signal?.aborted) {
								reject(signal.reason ?? new Error("aborted"));
								return;
							}
							signal?.addEventListener("abort", () => {
								reject(signal.reason ?? new Error("aborted"));
							}, { once: true });
						});
					},
				});
				return new Response(body, { status: 200, headers: { "Content-Type": "application/gzip" } });
			};

			const errors: string[] = [];
			const watcher = new NrdWatcher(
				{
					fetch: mockFetch,
					feedUrls: ["https://nrd.example.test/today.txt.gz"],
					initialDelayMs: 0,
					pollIntervalMs: 60_000,
					verifyConcurrency: 4,
					nsPivotEnabled: false,
					loadWatches: async () => [sampleWatch(["notchy"])],
					verifyCandidate: async ({ signal }) => {
						verifyStartedResolve();
						return new Promise<VerifyCandidateResult>((_resolve, reject) => {
							if (signal?.aborted) {
								reject(signal.reason ?? new Error("aborted"));
								return;
							}
							signal?.addEventListener("abort", () => {
								reject(signal.reason ?? new Error("aborted"));
							}, { once: true });
						});
					},
					onError: (ctx) => errors.push(ctx),
				},
				{},
			);

			const stop = watcher.start();
			await streamStarted;
			// Give gunzip/VerificationPool a tick to start verifying if a line flushed, or remain mid-stream.
			await Promise.race([verifyStarted, new Promise((resolve) => setTimeout(resolve, 25))]);
			stop();
			// Let any queued microtasks / nextTick stream error events flush.
			await new Promise((resolve) => setTimeout(resolve, 50));

			expect(uncaught).toEqual([]);
			expect(unhandled).toEqual([]);
			expect(errors).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("NrdWatcher — Cloudflare NS-pair delta pivoting", () => {
	const CF_PAIR = "jobs.ns.cloudflare.com,sima.ns.cloudflare.com";

	test("isNrdNsPivotEnabled is enabled by default and disabled only for false or 0", () => {
		expect(isNrdNsPivotEnabled({})).toBe(true);
		expect(isNrdNsPivotEnabled({ NRD_NS_PIVOT_ENABLED: "true" })).toBe(true);
		expect(isNrdNsPivotEnabled({ NRD_NS_PIVOT_ENABLED: "false" })).toBe(false);
		expect(isNrdNsPivotEnabled({ NRD_NS_PIVOT_ENABLED: "FALSE" })).toBe(false);
		expect(isNrdNsPivotEnabled({ NRD_NS_PIVOT_ENABLED: "0" })).toBe(false);
	});

	test("CZDS NS-pair delta seeds baseline on pass 1 without probing and verifies fresh deltas on pass 2 with source ns_pair_czds", async () => {
		const zonePass1 = [
			"top. 172800 IN SOA ns1.nic.top. hostmaster.nic.top. 1 3600 600 86400 300",
			"legacy-one.top. 172800 IN NS JOBS.NS.CLOUDFLARE.COM.",
			"legacy-one.top. 172800 IN NS SIMA.NS.CLOUDFLARE.COM.",
			"legacy-two.top. 172800 IN NS sima.ns.cloudflare.com.",
			"legacy-two.top. 172800 IN NS jobs.ns.cloudflare.com.",
			"unrelated.top. 172800 IN NS ns1.dnsowl.com.",
			"unrelated.top. 172800 IN NS ns2.dnsowl.com.",
		].join("\n");

		const zonePass2 = [
			zonePass1,
			"brand-new-clone.top. 172800 IN NS sima.ns.cloudflare.com.",
			"brand-new-clone.top. 172800 IN NS jobs.ns.cloudflare.com.",
			"other-cf.top. 172800 IN NS ada.ns.cloudflare.com.",
			"other-cf.top. 172800 IN NS bob.ns.cloudflare.com.",
		].join("\n");

		let zoneDownloadCount = 0;
		const mockFetch: FetchLike = async (input) => {
			const url = String(input);
			if (url === "https://nrd.example.test/empty.txt") {
				return new Response("", { status: 200 });
			}
			if (url === "https://auth.icann.test/api/authenticate") {
				return new Response(JSON.stringify({ accessToken: "tok" }), { status: 200 });
			}
			if (url === "https://czds.icann.test/czds/downloads/links") {
				return new Response(JSON.stringify(["https://czds.icann.test/czds/downloads/top.zone"]), { status: 200 });
			}
			if (url === "https://czds.icann.test/czds/downloads/top.zone") {
				zoneDownloadCount += 1;
				if (zoneDownloadCount === 1) {
					return new Response(zonePass1, { status: 200, headers: { ETag: '"v1"' } });
				}
				return new Response(zonePass2, { status: 200, headers: { ETag: '"v2"' } });
			}
			return new Response("not found", { status: 404 });
		};

		const verifiedCalls: Array<{ domain: string; source: string; campaignId: bigint }> = [];
		const watcher = new NrdWatcher(
			{
				fetch: mockFetch,
				feedUrls: ["https://nrd.example.test/empty.txt"],
				nsPivotEnabled: false, // isolate CZDS path
				czds: {
					username: "u",
					password: "p",
					authUrl: "https://auth.icann.test/api/authenticate",
					baseUrl: "https://czds.icann.test",
				},
				// No SLD labels — proves NS-pair pivoting works even without SLD matches.
				loadWatches: async () => [sampleWatch([], 77n, { cloudflareNsPairs: [CF_PAIR], observedTlds: ["top"] })],
				verifyCandidate: async ({ domain, campaign, source }): Promise<VerifyCandidateResult> => {
					verifiedCalls.push({ domain, source, campaignId: campaign.campaignId });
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

		// Pass 1: seeds baseline, zero probes.
		const pass1 = await watcher.pollOnce();
		expect(pass1.watchedNsPairs).toBe(1);
		expect(pass1.czds.status).toBe("ok");
		expect(pass1.czds.nsPairDeltas).toBe(0);
		expect(pass1.czds.candidatesChecked).toBe(0);
		expect(verifiedCalls).toEqual([]);

		// Pass 2: emits only brand-new-clone.top with source "ns_pair_czds".
		const pass2 = await watcher.pollOnce();
		expect(pass2.czds.status).toBe("ok");
		expect(pass2.czds.nsPairDeltas).toBe(1);
		expect(pass2.czds.candidatesChecked).toBe(1);
		expect(pass2.czds.candidatesVerified).toBe(1);
		expect(verifiedCalls).toEqual([
			{ domain: "brand-new-clone.top", source: "ns_pair_czds", campaignId: 77n },
		]);
	});

	test("NRD NS-pair pivot prioritizes observed TLDs then common abuse TLDs under lookup cap, survives DNS timeouts/NXDOMAIN, and verifies via kit hash gate", async () => {
		const feedBody = [
			"notchy.top", // SLD match -> handled by nrd_feed, skipped from NS lookup queue
			"other1.example", // tier 3 (not observed, not common abuse)
			"other2.example", // tier 3
			"abuse1.xyz", // tier 2 (common abuse TLD)
			"abuse2.shop", // tier 2 (common abuse TLD)
			"obs-timeout.cc", // tier 1 (observed TLD) -> hangs and times out
			"obs-nxdomain.cc", // tier 1 (observed TLD) -> NXDOMAIN
			"obs-hit-match.cc", // tier 1 (observed TLD) -> matching CF NS pair + kit matches
			"obs-hit-benign.cc", // tier 1 (observed TLD) -> matching CF NS pair + kit does NOT match
		].join("\n");

		const mockFetch: FetchLike = async () => new Response(feedBody, { status: 200 });

		const lookedUp: string[] = [];
		let inFlightLookups = 0;
		let maxInFlightLookups = 0;

		const resolveNs = async (domain: string): Promise<string[]> => {
			lookedUp.push(domain);
			inFlightLookups += 1;
			maxInFlightLookups = Math.max(maxInFlightLookups, inFlightLookups);
			try {
				if (domain === "obs-timeout.cc") {
					// Hang longer than nsLookupTimeoutMs (60ms)
					await new Promise((resolve) => setTimeout(resolve, 250));
					return ["jobs.ns.cloudflare.com", "sima.ns.cloudflare.com"];
				}
				await new Promise((resolve) => setTimeout(resolve, 5));
				if (domain === "obs-nxdomain.cc") {
					const err = new Error("queryNs ENOTFOUND obs-nxdomain.cc");
					throw err;
				}
				if (domain === "obs-hit-match.cc" || domain === "obs-hit-benign.cc") {
					return ["SIMA.NS.CLOUDFLARE.COM.", "jobs.ns.cloudflare.com"];
				}
				return ["ns1.dnsowl.com", "ns2.dnsowl.com"];
			} finally {
				inFlightLookups -= 1;
			}
		};

		const verifiedCalls: Array<{ domain: string; source: string }> = [];
		const watcher = new NrdWatcher(
			{
				fetch: mockFetch,
				feedUrls: ["https://nrd.example.test/today.txt"],
				nsPivotMaxLookups: 5, // 4 tier-1 (.cc) + 1 tier-2 (.xyz); drops abuse2.shop and tier-3 .example
				nsLookupConcurrency: 3,
				nsLookupTimeoutMs: 60,
				resolveNs,
				loadWatches: async () => [
					sampleWatch(["notchy"], 88n, {
						cloudflareNsPairs: [CF_PAIR],
						observedTlds: ["cc"],
					}),
				],
				verifyCandidate: async ({ domain, source }): Promise<VerifyCandidateResult> => {
					verifiedCalls.push({ domain, source });
					if (domain === "obs-hit-benign.cc") {
						return { status: "unmatched", probedUrls: [`https://${domain}/assets/scripts/install.js`] };
					}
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

		const summary = await watcher.pollOnce();
		expect(summary.nrd.status).toBe("ok");
		expect(summary.nrd.nsLookups).toBe(5);
		expect(summary.nrd.nsPairMatches).toBe(2);
		// 1 SLD match (notchy.top) + 2 NS-pair matches (obs-hit-match.cc, obs-hit-benign.cc)
		expect(summary.nrd.candidatesChecked).toBe(3);
		// Only notchy.top and obs-hit-match.cc passed kit-hash verification gate
		expect(summary.nrd.candidatesVerified).toBe(2);

		// Verify lookup prioritization: all 4 observed (.cc) + 1 common abuse (.xyz), none of tier 3 (.example) or SLD-matched (notchy.top).
		expect(lookedUp).toHaveLength(5);
		expect(new Set(lookedUp)).toEqual(
			new Set(["obs-timeout.cc", "obs-nxdomain.cc", "obs-hit-match.cc", "obs-hit-benign.cc", "abuse1.xyz"]),
		);
		expect(maxInFlightLookups).toBeLessThanOrEqual(3);

		expect(verifiedCalls).toContainEqual({ domain: "notchy.top", source: "nrd_feed" });
		expect(verifiedCalls).toContainEqual({ domain: "obs-hit-match.cc", source: "ns_pair_nrd" });
		expect(verifiedCalls).toContainEqual({ domain: "obs-hit-benign.cc", source: "ns_pair_nrd" });
	});

	test("respects NRD_NS_PIVOT_ENABLED=false and skips DNS NS lookups", async () => {
		let dnsCalls = 0;
		const watcher = new NrdWatcher(
			{
				fetch: async () => new Response("fresh-domain.cc\n", { status: 200 }),
				feedUrls: ["https://nrd.example.test/today.txt"],
				resolveNs: async () => {
					dnsCalls += 1;
					return ["jobs.ns.cloudflare.com", "sima.ns.cloudflare.com"];
				},
				loadWatches: async () => [sampleWatch(["notchy"], 91n, { cloudflareNsPairs: [CF_PAIR], observedTlds: ["cc"] })],
			},
			{ NRD_NS_PIVOT_ENABLED: "false" },
		);

		const summary = await watcher.pollOnce();
		expect(summary.nrd.status).toBe("ok");
		expect(summary.nrd.nsLookups).toBeUndefined();
		expect(dnsCalls).toBe(0);
	});

	test("streamResponseLines handles multi-chunk CRLF splits and detaches retained domains from large chunks", async () => {
		const encoder = new TextEncoder();
		const chunks = [
			encoder.encode("alpha.cc\r\nbe"),
			encoder.encode("ta.cc\ngamma"),
			encoder.encode(".cc\r\ndelta.cc"),
		];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk);
				controller.close();
			},
		});
		const lines = await collectAsync(streamResponseLines(new Response(stream)));
		expect(lines).toEqual(["alpha.cc", "beta.cc", "gamma.cc", "delta.cc"]);

		// Verify NrdWatcher retains detached strings (not 64 KiB JSC SlicedStrings) when tier1 fills late.
		const feedChunks: Uint8Array[] = [];
		for (let i = 0; i < 40; i++) {
			const filler = `filler-${i}-${"a".repeat(40)}.example\n`.repeat(1_000);
			feedChunks.push(encoder.encode(`${filler}target-${i}.cc\n`));
		}
		const bigResponse = () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						for (const chunk of feedChunks) controller.enqueue(chunk);
						controller.close();
					},
				}),
				{ status: 200 },
			);

		const lookedUp: string[] = [];
		const watcher = new NrdWatcher(
			{
				fetch: async () => bigResponse(),
				feedUrls: ["https://nrd.example.test/big.txt"],
				nsPivotMaxLookups: 40,
				nsLookupConcurrency: 10,
				resolveNs: async (domain) => {
					lookedUp.push(domain);
					return [];
				},
				loadWatches: async () => [sampleWatch([], 92n, { cloudflareNsPairs: [CF_PAIR], observedTlds: ["cc"] })],
			},
			{},
		);
		const summary = await watcher.pollOnce();
		expect(summary.nrd.nsLookups).toBe(40);
		expect(lookedUp.every((d) => d.endsWith(".cc"))).toBe(true);
	});
});
