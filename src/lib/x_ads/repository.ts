import type { Browser, Page } from "rebrowser-puppeteer-core";

import { getBrowser } from "../browser";
import { BrowserUnavailableError, CHALLENGE_EGRESS, isEgressDown, type FabricEgress } from "../browser/fabric";
import { errorSummary } from "../util/error_text";
import { snippet } from "../util/text";
import { asRecord } from "../util/values";

/**
 * X's DSA Ads Repository (ads.x.com/ads-repository, Art. 39 DSA): every ad
 * shown in the EU, with its advertiser, its payer, its status and where it
 * sends readers, searchable by word (ad text, advertiser, brand, payer).
 * Promoted-only posts of hijacked accounts show nowhere else. Its pages are
 * rendered on the server: each carries its records as React Server
 * Component data, which `repositoryAdsOf` reads. They sit behind a
 * Cloudflare check, so they are read from inside a Fabric browser.
 */
export const X_ADS_REPOSITORY_URL = "https://ads.x.com/ads-repository";

/** Every EU member state, the repository's "All EU member states". */
const EU_COUNTRIES = "AT,BE,BG,HR,CY,CZ,DK,EE,FI,FR,DE,GR,HU,IE,IT,LV,LT,LU,MT,NL,PL,PT,RO,SK,SI,ES,SE";

/** One ad as the repository lists it. Its ID is its post's ID while the post exists. */
export type RepositoryAd = {
	adId: string;
	/** `ACTIVE`, `INACTIVE` (stopped), `AD_DELETED` (the post is gone from X). */
	status: string;
	advertiserScreenName: string;
	advertiserName: string;
	payerName?: string;
	text: string;
	/** Where its website card sends readers; undefined for an ad without one. */
	landingUrl?: string;
	firstImpressionDate?: string;
	lastImpressionDate?: string;
	reach?: number;
};

/** A listing page: its ads, and how many pages the search has. */
export type RepositoryPage = { ads: RepositoryAd[]; total: number; page: number; pageCount: number };

export function repositorySearchUrl(query: string, page = 1, period: "7d" | "30d" = "30d"): string {
	const params = new URLSearchParams({ countries: EU_COUNTRIES, period, q: query });
	if (page > 1) params.set("page", String(page));
	return `${X_ADS_REPOSITORY_URL}?${params.toString().replaceAll("%2C", ",")}`;
}

/** The page's React Server Component stream: the string chunks its `self.__next_f.push([1, "…"])` scripts hand the client. */
export function serverComponentData(html: string): string {
	const chunks: string[] = [];
	for (const match of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
		try {
			chunks.push(JSON.parse(match[1]!) as string);
		} catch {
			// A chunk that is no string literal carries no records.
		}
	}
	return chunks.join("");
}

/** The JSON value that starts at `start` (an object or array), by balanced brackets outside strings; undefined when it does not close. */
function jsonValueAt(text: string, start: number): unknown {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index++) {
		const character = text[index]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === "\"") inString = false;
			continue;
		}
		if (character === "\"") inString = true;
		else if (character === "{" || character === "[") depth++;
		else if (character === "}" || character === "]") {
			depth--;
			if (depth === 0) {
				try {
					return JSON.parse(text.slice(start, index + 1));
				} catch {
					return undefined;
				}
			}
		}
	}
	return undefined;
}

function httpUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}

function repositoryAd(value: unknown): RepositoryAd | undefined {
	const ad = asRecord(value);
	const post = asRecord(ad?.post);
	if (typeof ad?.adId !== "string" || !/^\d{1,20}$/.test(ad.adId) || typeof ad.advertiserScreenName !== "string" || !/^[A-Za-z0-9_]{1,15}$/.test(ad.advertiserScreenName)) return undefined;
	const landingUrl = httpUrl(post?.landingUrl);
	const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
	return {
		adId: ad.adId,
		status: typeof ad.status === "string" ? ad.status : "UNKNOWN",
		advertiserScreenName: ad.advertiserScreenName,
		advertiserName: text(ad.advertiserName) ?? ad.advertiserScreenName,
		...(text(ad.payerName) ? { payerName: text(ad.payerName) } : {}),
		text: text(post?.text) ?? "",
		...(landingUrl ? { landingUrl } : {}),
		...(text(ad.firstImpressionDate) ? { firstImpressionDate: text(ad.firstImpressionDate) } : {}),
		...(text(ad.lastImpressionDate) ? { lastImpressionDate: text(ad.lastImpressionDate) } : {}),
		...(typeof ad.reach === "number" ? { reach: ad.reach } : {}),
	};
}

/** The ads of a listing page (`"result":{"ads":[…],"total",…}`) or of one ad's page (`{"ad":{…}}`). */
export function repositoryAdsOf(html: string): RepositoryPage {
	const data = serverComponentData(html);
	const listed = data.indexOf("\"result\":{\"ads\":");
	if (listed >= 0) {
		const result = asRecord(jsonValueAt(data, listed + "\"result\":".length));
		const ads = Array.isArray(result?.ads) ? result.ads.map(repositoryAd).filter((ad): ad is RepositoryAd => Boolean(ad)) : [];
		const number = (value: unknown, fallback: number) => (typeof value === "number" ? value : fallback);
		return { ads, total: number(result?.total, ads.length), page: number(result?.page, 1), pageCount: number(result?.pageCount, 1) };
	}
	const single = data.indexOf("{\"ad\":{\"adId\"");
	const ad = single >= 0 ? repositoryAd(asRecord(jsonValueAt(data, single))?.ad) : undefined;
	return ad ? { ads: [ad], total: 1, page: 1, pageCount: 1 } : { ads: [], total: 0, page: 1, pageCount: 1 };
}

/** A Fabric browser on the repository, past its Cloudflare check, that reads its pages from inside. */
export type RepositorySession = {
	search(query: string, page?: number): Promise<RepositoryPage>;
	close(): Promise<void>;
};

async function pageHtml(page: Page, url: string): Promise<string> {
	const answer = await page.evaluate(async (target) => {
		const response = await fetch(target, { credentials: "include" });
		return { status: response.status, text: await response.text() };
	}, url);
	if (answer.status !== 200) throw new Error(`X's Ads Repository answered ${answer.status} for ${url}.`);
	return answer.text;
}

const REPOSITORY_READY_TIMEOUT_MS = 60_000;

export type OpenRepositorySessionDependencies = {
	openBrowser?: (egress: FabricEgress) => Promise<Browser>;
	readyTimeoutMs?: number;
};

/** Open the repository from the exit its Cloudflare check lets through; an exit that is down is a missing browser, which the sweep waits for. */
export async function openRepositorySession(dependencies: OpenRepositorySessionDependencies = {}): Promise<RepositorySession> {
	const browser: Browser = await (dependencies.openBrowser ?? getBrowser)(CHALLENGE_EGRESS);
	const readyTimeoutMs = dependencies.readyTimeoutMs ?? REPOSITORY_READY_TIMEOUT_MS;
	try {
		const page = await browser.defaultBrowserContext().newPage();
		await page.goto(X_ADS_REPOSITORY_URL, { waitUntil: "networkidle2", timeout: 60_000 }).catch((error: unknown) => {
			throw isEgressDown(error) ? new BrowserUnavailableError(error) : error;
		});
		// The repository's own page renders its title once ready.
		try {
			await page.waitForFunction(() => document.title.includes("Ads Repository"), { timeout: readyTimeoutMs });
		} catch (cause) {
			const title = await page.evaluate(() => document.title).catch(() => page.title().catch(() => ""));
			const url = (() => { try { return page.url(); } catch { return ""; } })();
			const cleanTitle = snippet(title, 120) || "(empty)";
			const cleanUrl = url || "(unknown)";
			const isTimeout = cause instanceof Error && (cause.name === "TimeoutError" || /timed? ?out|exceeded/i.test(cause.message));
			const reason = isTimeout
				? `did not become ready within ${Math.round(readyTimeoutMs / 1000)} s`
				: `failed while waiting to load (${errorSummary(cause)})`;
			throw new Error(`X Ads Repository ${reason} (url: ${cleanUrl}, title: "${cleanTitle}")`, { cause });
		}
		return {
			search: async (query, number = 1) => repositoryAdsOf(await pageHtml(page, repositorySearchUrl(query, number))),
			close: () => browser.close().catch(() => undefined),
		};
	} catch (error) {
		await browser.close().catch(() => undefined);
		throw error;
	}
}
