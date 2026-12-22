import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { isPopularSite, loadPopularDomains, POPULAR_DOMAIN_COUNT, resetPopularDomains } from "./popular_domains";
import { tranco, TRANCO_LATEST_URL as LATEST } from "./popular_domains_testing";

// The list is shared by the whole process: another file's lookups may have loaded it before these run.
beforeEach(() => resetPopularDomains());
afterEach(() => resetPopularDomains());

describe("popular sites from the Tranco list", () => {
	test("downloads the latest list's top domains once a day", async () => {
		const { fetch, requests } = tranco();
		let now = 1_000;
		const first = await loadPopularDomains({ fetch, now: () => now });
		expect(requests).toEqual([LATEST, `https://tranco-list.eu/download/Y895G/${POPULAR_DOMAIN_COUNT}`]);
		expect(first.size).toBe(POPULAR_DOMAIN_COUNT);
		expect(first.has("x.com")).toBe(true);

		now += 23 * 60 * 60_000;
		expect(await loadPopularDomains({ fetch, now: () => now })).toBe(first);
		expect(requests).toHaveLength(2);

		now += 2 * 60 * 60_000;
		await loadPopularDomains({ fetch, now: () => now });
		expect(requests).toHaveLength(4);
	});

	test("shares one download between concurrent callers", async () => {
		const { fetch, requests } = tranco();
		const [a, b] = await Promise.all([loadPopularDomains({ fetch }), loadPopularDomains({ fetch })]);
		expect(a).toBe(b);
		expect(requests).toHaveLength(2);
	});

	test("lets the next caller retry after a failed download", async () => {
		// Two attempts per request; both fail.
		const { fetch, requests } = tranco({ failLatest: 2 });
		await expect(loadPopularDomains({ fetch })).rejects.toThrow();
		expect((await loadPopularDomains({ fetch })).has("x.com")).toBe(true);
		expect(requests.filter((url) => url === LATEST)).toHaveLength(3);
	});

	test("refuses a truncated list instead of letting most brands through", async () => {
		const { fetch } = tranco({ domains: ["google.com", "x.com"] });
		await expect(loadPopularDomains({ fetch })).rejects.toThrow("held only 2 domains");
	});

	test("refuses a list that is not available or has a malformed id", async () => {
		await expect(loadPopularDomains({ fetch: tranco({ available: false }).fetch })).rejects.toThrow("did not name an available latest list");
		resetPopularDomains();
		const traversal = tranco({ listId: "../../admin" });
		await expect(loadPopularDomains({ fetch: traversal.fetch })).rejects.toThrow("did not name an available latest list");
		expect(traversal.requests).toEqual([LATEST]);
	});

	test("judges each host by its own site, platform tenants and path tenants included", () => {
		const popular = new Set(["x.com", "twimg.com", "workers.dev", "dpdns.org", "google.com", "co.uk"]);
		expect(isPopularSite("x.com", popular)).toBe(true);
		expect(isPopularSite("WWW.X.COM.", popular)).toBe(true);
		expect(isPopularSite("abs.twimg.com", popular)).toBe(true);
		expect(isPopularSite("accounts.google.com", popular)).toBe(true);
		// Tenants of a ranked platform are separate sites.
		expect(isPopularSite("x-clone.workers.dev", popular)).toBe(false);
		expect(isPopularSite("quiz.int.vidio.com.ntc.fzstore.dpdns.org", popular)).toBe(false);
		// Path tenants are sites of their own, whatever their host's rank.
		expect(isPopularSite("sites.google.com", popular)).toBe(false);
		// Lookalikes are not the brand.
		expect(isPopularSite("x-com.email", popular)).toBe(false);
		expect(isPopularSite("assistdeparments-x.com", popular)).toBe(false);
		expect(isPopularSite("x.com.evil.example", popular)).toBe(false);
		// A public suffix alone is never a site.
		expect(isPopularSite("co.uk", popular)).toBe(false);
		expect(isPopularSite("", popular)).toBe(false);
		expect(isPopularSite("8.8.8.8", popular)).toBe(false);
	});

	test("parses CSVs with many blank or comma-less lines in linear time", async () => {
		const validCount = POPULAR_DOMAIN_COUNT / 2;
		const lines: string[] = [
			"x.com",
			"2,google.com\r",
			...Array.from({ length: validCount }, (_, index) => `${index + 3},d${index}.com`),
		];
		// Both blank lines and non-empty comma-less lines would trigger O(N^2) scanning if indexOf(",", start) crosses newlines.
		const csv = `${lines.join("\n")}\n${" \r\n".repeat(50_000)}${"\n".repeat(150_000)}`;
		const fetch = async (url: string) => {
			if (url === LATEST) return Response.json({ list_id: "Y895G", available: true });
			return new Response(csv, { headers: { "content-type": "text/csv" } });
		};
		const startedAt = performance.now();
		const loaded = await loadPopularDomains({ fetch });
		const elapsedMs = performance.now() - startedAt;
		expect(loaded.has("x.com")).toBe(true);
		expect(loaded.has("google.com")).toBe(true);
		expect(loaded.size).toBe(validCount + 2);
		expect(elapsedMs).toBeLessThan(2_000);
	});
});
