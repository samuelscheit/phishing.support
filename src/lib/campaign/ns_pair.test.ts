import { describe, expect, test } from "bun:test";

import {
	CzdsNsPairDeltaTracker,
	extractSubmissionCloudflareNsPair,
	normalizeCloudflareNsPair,
} from "./ns_pair";

describe("normalizeCloudflareNsPair", () => {
	test("normalizes case, whitespace, trailing dots, and sorts alphabetically", () => {
		expect(
			normalizeCloudflareNsPair(["  SIMA.NS.CLOUDFLARE.COM. ", "Jobs.ns.cloudflare.com."]),
		).toBe("jobs.ns.cloudflare.com,sima.ns.cloudflare.com");

		expect(
			normalizeCloudflareNsPair(["jobs.ns.cloudflare.com", "sima.ns.cloudflare.com", "JOBS.NS.CLOUDFLARE.COM."]),
		).toBe("jobs.ns.cloudflare.com,sima.ns.cloudflare.com");
	});

	test("ignores non-Cloudflare nameservers and accepts exactly two distinct Cloudflare NS", () => {
		expect(
			normalizeCloudflareNsPair([
				"ns1.dnsowl.com",
				"sima.ns.cloudflare.com",
				"jobs.ns.cloudflare.com",
				"ns2.dnsowl.com",
			]),
		).toBe("jobs.ns.cloudflare.com,sima.ns.cloudflare.com");
	});

	test("rejects empty, non-Cloudflare, single CF NS, or 3+ distinct CF NS", () => {
		expect(normalizeCloudflareNsPair(undefined)).toBeUndefined();
		expect(normalizeCloudflareNsPair([])).toBeUndefined();
		expect(normalizeCloudflareNsPair(["ns1.dnsowl.com", "ns2.dnsowl.com"])).toBeUndefined();
		expect(normalizeCloudflareNsPair(["ns1.cloudflare.com", "ns2.cloudflare.com"])).toBeUndefined();
		expect(normalizeCloudflareNsPair(["jobs.ns.cloudflare.com"])).toBeUndefined();
		expect(normalizeCloudflareNsPair(["jobs.ns.cloudflare.com", "JOBS.NS.CLOUDFLARE.COM."])).toBeUndefined();
		expect(
			normalizeCloudflareNsPair([
				"jobs.ns.cloudflare.com",
				"sima.ns.cloudflare.com",
				"ada.ns.cloudflare.com",
			]),
		).toBeUndefined();
		// Subdomain of *.ns.cloudflare.com should not match
		expect(
			normalizeCloudflareNsPair(["a.b.ns.cloudflare.com", "sima.ns.cloudflare.com"]),
		).toBeUndefined();
	});
});

describe("extractSubmissionCloudflareNsPair", () => {
	test("extracts from whois.dns.NS when populated", () => {
		const pair = extractSubmissionCloudflareNsPair({
			whois: {
				dns: {
					A: [],
					AAAA: [],
					NS: ["SIMA.NS.CLOUDFLARE.COM.", "jobs.ns.cloudflare.com"],
					MX: [],
					CNAME: [],
					TXT: [],
				},
				rdap: {
					domain: "notchy.top",
					status: [],
					events: {},
					nameservers: ["other1.ns.cloudflare.com", "other2.ns.cloudflare.com"],
					registrar: null,
				},
				ip_rdaps: [],
			},
		});
		expect(pair).toBe("jobs.ns.cloudflare.com,sima.ns.cloudflare.com");
	});

	test("falls back to whois.rdap.nameservers when dns.NS is empty (e.g. dead/held domains)", () => {
		const pair = extractSubmissionCloudflareNsPair({
			whois: {
				dns: {
					A: [],
					AAAA: [],
					NS: [],
					MX: [],
					CNAME: [],
					TXT: [],
				},
				rdap: {
					domain: "notchy.cc",
					status: ["client hold"],
					events: {},
					nameservers: ["JOBS.NS.CLOUDFLARE.COM", "SIMA.NS.CLOUDFLARE.COM"],
					registrar: null,
				},
				ip_rdaps: [],
			},
		});
		expect(pair).toBe("jobs.ns.cloudflare.com,sima.ns.cloudflare.com");
	});

	test("falls back to whois.root_info for subdomain submissions", () => {
		const pair = extractSubmissionCloudflareNsPair({
			whois: {
				dns: { A: [], AAAA: [], NS: [], MX: [], CNAME: [], TXT: [] },
				ip_rdaps: [],
				root_info: {
					rdap: {
						domain: "notchy.cc",
						status: [],
						events: {},
						nameservers: ["sima.ns.cloudflare.com", "jobs.ns.cloudflare.com"],
						registrar: null,
					},
					ip_rdaps: [],
				},
			},
		});
		expect(pair).toBe("jobs.ns.cloudflare.com,sima.ns.cloudflare.com");
	});

	test("returns undefined when whois is absent or has only non-Cloudflare NS", () => {
		expect(extractSubmissionCloudflareNsPair(undefined)).toBeUndefined();
		expect(extractSubmissionCloudflareNsPair({})).toBeUndefined();
		expect(
			extractSubmissionCloudflareNsPair({
				whois: {
					dns: { A: [], AAAA: [], NS: ["ns1.dnsowl.com", "ns2.dnsowl.com"], MX: [], CNAME: [], TXT: [] },
					ip_rdaps: [],
				},
			}),
		).toBeUndefined();
	});
});

describe("CzdsNsPairDeltaTracker", () => {
	const PAIR = "jobs.ns.cloudflare.com,sima.ns.cloudflare.com";
	const ZONE = "https://czds.icann.test/czds/downloads/top.zone";

	test("seeds baseline on pass 1 without emitting, then emits only new domains on pass 2", () => {
		const tracker = new CzdsNsPairDeltaTracker();

		// Pass 1: legacy domains seed baseline -> observe returns false.
		expect(tracker.observe(ZONE, PAIR, "legacy1.top")).toBe(false);
		expect(tracker.observe(ZONE, PAIR, "legacy2.top")).toBe(false);
		expect(tracker.isSeeded(ZONE, PAIR)).toBe(false);

		tracker.completeZonePass(ZONE, [PAIR]);
		expect(tracker.isSeeded(ZONE, PAIR)).toBe(true);

		// Pass 2: legacy domains still return false; brand-new domain returns true once.
		expect(tracker.observe(ZONE, PAIR, "LEGACY1.TOP.")).toBe(false);
		expect(tracker.observe(ZONE, PAIR, "legacy2.top")).toBe(false);
		expect(tracker.observe(ZONE, PAIR, "fresh-kit.top")).toBe(true);
		// Repeating fresh-kit.top returns false.
		expect(tracker.observe(ZONE, PAIR, "fresh-kit.top")).toBe(false);
	});

	test("marks active pairs with zero pass-1 matches as seeded so pass-2 matches emit immediately", () => {
		const tracker = new CzdsNsPairDeltaTracker();
		tracker.completeZonePass(ZONE, [PAIR]);

		expect(tracker.isSeeded(ZONE, PAIR)).toBe(true);
		expect(tracker.observe(ZONE, PAIR, "brand-new.top")).toBe(true);
	});

	test("seeds newly added NS pair without emitting legacy domains even if zone was seen for another pair", () => {
		const tracker = new CzdsNsPairDeltaTracker();
		const OTHER_PAIR = "ada.ns.cloudflare.com,bob.ns.cloudflare.com";

		tracker.observe(ZONE, PAIR, "legacy.top");
		tracker.completeZonePass(ZONE, [PAIR]);

		// New campaign pair appears on pass 2 -> must seed without emitting!
		expect(tracker.observe(ZONE, OTHER_PAIR, "old-for-other.top")).toBe(false);
		tracker.completeZonePass(ZONE, [PAIR, OTHER_PAIR]);

		// Pass 3 -> new domain for OTHER_PAIR is emitted.
		expect(tracker.observe(ZONE, OTHER_PAIR, "new-for-other.top")).toBe(true);
	});

	test("enforces strict memory bounds on buckets, per-bucket domains, and total domains", () => {
		const tracker = new CzdsNsPairDeltaTracker({
			maxBuckets: 2,
			maxDomainsPerBucket: 3,
			maxTotalDomains: 4,
		});

		tracker.observe("zone-a", PAIR, "a1.top");
		tracker.observe("zone-a", PAIR, "a2.top");
		tracker.observe("zone-a", PAIR, "a3.top");
		tracker.observe("zone-a", PAIR, "a4.top"); // evicts a1.top from zone-a
		expect(tracker.totalDomains).toBe(3);

		tracker.observe("zone-b", PAIR, "b1.top");
		tracker.observe("zone-b", PAIR, "b2.top"); // total cap 4 evicts oldest from zone-a
		expect(tracker.totalDomains).toBeLessThanOrEqual(4);
		expect(tracker.bucketCount).toBe(2);

		tracker.observe("zone-c", PAIR, "c1.top"); // maxBuckets=2 evicts oldest bucket
		expect(tracker.bucketCount).toBe(2);
		expect(tracker.totalDomains).toBeLessThanOrEqual(4);
	});
});
