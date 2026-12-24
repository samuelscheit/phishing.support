import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { isBrowserUnavailable } from "../browser/fabric";
import { openRepositorySession, repositoryAdsOf, repositorySearchUrl, serverComponentData } from "./repository";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), "utf8");

describe("X Ads Repository pages", () => {
	test("a search lists each ad with its advertiser, payer, status and landing page, and how many pages there are", () => {
		const page = repositoryAdsOf(fixture("adrepo_list_notchy"));
		expect(page).toMatchObject({ total: 6, page: 1, pageCount: 1 });
		expect(page.ads.map((ad) => [ad.adId, ad.status, ad.advertiserScreenName, ad.landingUrl])).toEqual([
			["2130972106921853002", "ACTIVE", "joshraymond", "https://notchy.s.gy/dev"],
			["2130972106888204402", "ACTIVE", "joshraymond", "https://notchy.s.gy/dev"],
			["2130972106879807797", "ACTIVE", "joshraymond", "https://notchy.s.gy/dev"],
			["2130972106909155800", "ACTIVE", "joshraymond", "https://notchy.s.gy/dev"],
			["2130972106875678980", "AD_DELETED", "joshraymond", "https://notchy.s.gy/dev"],
			["2130735016074211706", "INACTIVE", "joshraymond", "https://notchy.s.gy/dev"],
		]);
		expect(page.ads[0]).toMatchObject({ advertiserName: "Josh Raymond", payerName: "Josh Raymond", firstImpressionDate: "2026-12-10", lastImpressionDate: "2026-12-11" });
		expect(page.ads[0]!.text).toStartWith("About to start a refactor with your coding assistant?");
	});

	test("an ad without a website card has no landing page; a later page of a search says which it is", () => {
		const page = repositoryAdsOf(fixture("adrepo_list_macbook"));
		expect(page).toMatchObject({ total: 15, page: 1, pageCount: 2 });
		expect(page.ads).toHaveLength(12);
		const textOnly = page.ads.find((ad) => ad.adId === "2131134258341458020")!;
		expect(textOnly.advertiserScreenName).toBe("cettocdx");
		expect(textOnly).not.toHaveProperty("landingUrl");
		expect(page.ads.find((ad) => ad.adId === "2130758631649927443")?.landingUrl).toBe("https://sidepulse.io/pro?ref=x2");
	});

	test("one ad's own page is read as its single record, a removed ad's too", () => {
		expect(repositoryAdsOf(fixture("adrepo_ad_notchy")).ads).toEqual([expect.objectContaining({ adId: "2130972106921853002", advertiserScreenName: "joshraymond", landingUrl: "https://notchy.s.gy/dev", reach: 39190 })]);
		expect(repositoryAdsOf(fixture("adrepo_ad_deleted")).ads).toEqual([expect.objectContaining({ adId: "2121241225483149656", advertiserScreenName: "Momeks", landingUrl: "https://macmorrow.app/" })]);
	});

	test("a page without records, a challenge page or malformed data yields no ads", () => {
		expect(repositoryAdsOf("<!DOCTYPE html><title>Just a moment...</title>")).toEqual({ ads: [], total: 0, page: 1, pageCount: 1 });
		expect(repositoryAdsOf(`<script>self.__next_f.push([1,"0:{\\"result\\":{\\"ads\\":[{\\"adId\\":\\"x\\"}],\\"total\\":1,\\"page\\":1,\\"pageCount\\":1}}"])</script>`).ads).toEqual([]);
		expect(repositoryAdsOf(`<script>self.__next_f.push([1,"0:{\\"result\\":{\\"ads\\":[{"])</script>`)).toEqual({ ads: [], total: 0, page: 1, pageCount: 1 });
		expect(serverComponentData(`<script>self.__next_f.push([1,"a\\"b"])</script><script>self.__next_f.push([1,"c"])</script>`)).toBe("a\"bc");
	});

	test("a search covers every EU member state, by word and page", () => {
		const url = new URL(repositorySearchUrl("notchy", 2));
		expect(url.origin + url.pathname).toBe("https://ads.x.com/ads-repository");
		expect(url.searchParams.get("q")).toBe("notchy");
		expect(url.searchParams.get("page")).toBe("2");
		expect(url.searchParams.get("period")).toBe("30d");
		expect(url.searchParams.get("countries")!.split(",")).toHaveLength(27);
		expect(new URL(repositorySearchUrl("a b")).searchParams.has("page")).toBe(false);
	});

	test("openRepositorySession wraps ready-wait timeouts with actual page URL and document title, and closes the browser (#82)", async () => {
		let closed = 0;
		const fakeBrowser = {
			defaultBrowserContext: () => ({
				newPage: async () => ({
					goto: async () => {},
					waitForFunction: async () => {
						throw new Error("Waiting failed: 60000ms exceeded");
					},
					evaluate: async () => "Just a moment...",
					title: async () => "Just a moment...",
					url: () => "https://ads.x.com/ads-repository?__cf_chl_rt_tk=abc",
				}),
			}),
			close: async () => { closed += 1; },
		};
		const error = await openRepositorySession({ openBrowser: async () => fakeBrowser as never, readyTimeoutMs: 60_000 })
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(
			'X Ads Repository did not become ready within 60 s (url: https://ads.x.com/ads-repository?__cf_chl_rt_tk=abc, title: "Just a moment...")',
		);
		expect((error as Error).cause).toBeInstanceOf(Error);
		expect(closed).toBe(1);

		// Falls back cleanly when evaluate throws and preserves non-timeout reasons too.
		const brokenBrowser = {
			defaultBrowserContext: () => ({
				newPage: async () => ({
					goto: async () => {},
					waitForFunction: async () => {
						throw new Error("Execution context was destroyed");
					},
					evaluate: async () => { throw new Error("detached"); },
					title: async () => "503 Service Unavailable",
					url: () => "https://ads.x.com/ads-repository",
				}),
			}),
			close: async () => { closed += 1; },
		};
		await expect(openRepositorySession({ openBrowser: async () => brokenBrowser as never }))
			.rejects.toThrow('X Ads Repository failed while waiting to load (Execution context was destroyed) (url: https://ads.x.com/ads-repository, title: "503 Service Unavailable")');
		expect(closed).toBe(2);
	});

	test("opens on the exit Cloudflare's check lets through, not the server IP (#86)", async () => {
		const opened: string[] = [];
		await expect(openRepositorySession({ openBrowser: async (egress) => { opened.push(egress); throw new Error("no browser in tests"); } })).rejects.toThrow("no browser in tests");
		expect(opened).toEqual(["residential"]);
	});

	test("waits for a browser when its exit is down: X was never asked", async () => {
		let closed = 0;
		const browserFailing = (message: string) => ({
			defaultBrowserContext: () => ({ newPage: async () => ({ goto: async () => { throw new Error(message); } }) }),
			close: async () => { closed += 1; },
		}) as never;
		const down = await openRepositorySession({ openBrowser: async () => browserFailing("net::ERR_TUNNEL_CONNECTION_FAILED at https://ads.x.com/ads-repository") }).catch((caught: unknown) => caught);
		expect(isBrowserUnavailable(down)).toBeTrue();
		const other = await openRepositorySession({ openBrowser: async () => browserFailing("net::ERR_CONNECTION_RESET") }).catch((caught: unknown) => caught);
		expect(isBrowserUnavailable(other)).toBeFalse();
		expect(closed).toBe(2);
	});
});
