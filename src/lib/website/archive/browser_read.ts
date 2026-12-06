import type { Browser, HTTPResponse } from "rebrowser-puppeteer-core";

import type { SafeResponse } from "../../abuse/resolver/http";
import { getBrowser, getBrowserPage } from "../../browser";
import type { FabricEgress } from "../../browser/fabric";
import { settleInterstitial, turnedAway, WEBSITE_INTERSTITIAL_SETTLE_MS } from "./interstitial";

const NAVIGATION_TIMEOUT_MS = 30_000;

/**
 * A query parameter only a Cloudflare challenge adds to the address it asks
 * for again once passed (`?__cf_chl_tk=…`, `__cf_chl_f_tk`, `__cf_chl_rt_tk`):
 * the challenge's own request, never a hop of the site.
 */
const CHALLENGE_TOKEN = /^__cf_chl_/;

export type BrowserReadOptions = {
	signal: AbortSignal;
	egress: FabricEgress;
	maxBytes: number;
	/** How long a bot check is waited out; the visit's wait by default. */
	settleMs?: number;
};

export type BrowserReadDependencies = { getBrowser?: (egress: FabricEgress, options: { signal?: AbortSignal }) => Promise<Browser> };

/**
 * A page as a browser loads it, for a site whose bot check turns a plain
 * request away (rollingslots.com behind a Cloudflare challenge: its redirect
 * to its own German mirror was never seen, case 387304365628592244). The
 * challenge is waited out as the visit waits one out (`settleInterstitial`).
 * Undefined when it never clears, or the page is a block or bare error page
 * (`turnedAway`). `hops` are the addresses the document was redirected
 * through by HTTP, from the one asked for, without a challenge's own
 * requests: a script's navigation is no hop. `body` is the document as
 * rendered. The browser is leased for this read alone.
 */
export async function readInBrowser(url: string, options: BrowserReadOptions, dependencies: BrowserReadDependencies = {}): Promise<SafeResponse | undefined> {
	const { signal } = options;
	const browser = await (dependencies.getBrowser ?? getBrowser)(options.egress, { signal });
	const close = () => void browser.close().catch(() => undefined);
	signal.addEventListener("abort", close, { once: true });
	try {
		const context = browser.defaultBrowserContext();
		const [existing] = await context.pages();
		const { page } = await getBrowserPage(existing ?? await context.newPage());
		let latest: HTTPResponse | null = null;
		page.on("response", (response) => {
			if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) latest = response;
		});
		const loaded = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
		signal.throwIfAborted();
		if (!loaded) return undefined;
		const settled = (await settleInterstitial(page, () => latest, loaded, { dismissed: false, settleMs: options.settleMs ?? WEBSITE_INTERSTITIAL_SETTLE_MS, signal })) ?? loaded;
		signal.throwIfAborted();
		if (await turnedAway(page, settled)) return undefined;
		const requested = [...settled.request().redirectChain().map((request) => request.url()), settled.url()];
		const hops = requested.filter((hop) => ![...new URL(hop).searchParams.keys()].some((key) => CHALLENGE_TOKEN.test(key)));
		const headers = new Headers(Object.entries(settled.headers()).map(([name, value]): [string, string] => [name, value.replace(/\n/g, ", ")]));
		return { url: settled.url(), hops: hops.length ? hops : [settled.url()], status: settled.status(), headers, body: Buffer.from(await page.content()).subarray(0, options.maxBytes) };
	} finally {
		signal.removeEventListener("abort", close);
		close();
	}
}
