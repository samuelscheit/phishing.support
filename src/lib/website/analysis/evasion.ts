import { siteOf } from "../../network/registered_domain";
import type { WebsiteKitResource, WebsiteNavigationHop } from "../types";

/**
 * Concrete client-side evasion and anti-analysis techniques observed directly
 * in a captured page's HTML, its loaded script URLs, or a redirector hop's raw
 * HTML body. Every finding is factual and strictly attributed to the single URL
 * where it was observed so the analysis never blends hosts.
 */

const ANTI_ANALYSIS_SCRIPT_URL = /\b(disable-devtool|devtools-detect|console-ban|anti-debug)\b/i;
const BOT_META_NAMES = /\b(?:googlebot|bingbot|slurp|duckduckbot|baiduspider|yandexbot|applebot)\b/i;

function siteOfUrl(raw: string): string | undefined {
	try {
		const parsed = new URL(raw);
		if (!/^https?:$/i.test(parsed.protocol) || !parsed.hostname) return undefined;
		return siteOf(parsed.hostname).site;
	} catch {
		return undefined;
	}
}

/** Anti-analysis script URLs (e.g. `disable-devtool`) from a capture's loaded resources. */
export function notableEvasionScriptUrls(resources: readonly WebsiteKitResource[] | undefined): string[] {
	const found: string[] = [];
	for (const resource of resources ?? []) {
		if (ANTI_ANALYSIS_SCRIPT_URL.test(resource.url) && !found.includes(resource.url)) {
			found.push(resource.url);
		}
	}
	return found;
}

/** Extract external domains declared in Open Graph `og:url` or JSON-LD `"url"` that differ from the page's own site. */
function decoyMetadataSites(pageUrl: string, html: string): string[] {
	const ownSite = siteOfUrl(pageUrl);
	if (!ownSite) return [];
	const foreign = new Set<string>();
	const ogUrl = html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["'](https?:\/\/[^"']+)["']/i)?.[1]
		?? html.match(/<meta[^>]+content=["'](https?:\/\/[^"']+)["'][^>]+property=["']og:url["']/i)?.[1];
	if (ogUrl) {
		const site = siteOfUrl(ogUrl);
		if (site && site !== ownSite) foreign.add(site);
	}
	for (const match of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]{0,8000}?)<\/script>/gi)) {
		const block = match[1] ?? "";
		for (const urlMatch of block.matchAll(/"url"\s*:\s*"(https?:\/\/[^"]+)"/gi)) {
			const site = siteOfUrl(urlMatch[1]!);
			if (site && site !== ownSite) foreign.add(site);
		}
	}
	return [...foreign];
}

/**
 * Client-side evasion techniques observed on one visited page. Empty when none
 * are present.
 */
export function detectPageEvasionSignals(page: {
	url: string;
	html: string;
	kitResources?: readonly WebsiteKitResource[];
}): string[] {
	const { url, html } = page;
	const signals: string[] = [];

	// Anti-DevTools library in HTML or loaded scripts.
	const scriptMatches = new Set<string>(notableEvasionScriptUrls(page.kitResources));
	for (const match of html.matchAll(/<script[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
		if (ANTI_ANALYSIS_SCRIPT_URL.test(match[1]!)) scriptMatches.add(match[1]!);
	}
	if (scriptMatches.size > 0) {
		signals.push(`loads anti-DevTools script (${[...scriptMatches].join(", ")})`);
	} else if (/\bdisable-devtool-auto\b/i.test(html)) {
		signals.push("enables disable-devtool-auto");
	}

	// Keyboard / right-click DevTools and view-source blocking.
	const blocksContextMenu = /contextmenu[\s\S]{0,80}preventDefault/i.test(html) || /oncontextmenu\s*=\s*["'][^"']*return\s+false/i.test(html);
	const blocksDevtoolKeys = /(?:keyCode\s*={2,3}\s*123|key\s*={2,3}\s*["']F12["'])/.test(html)
		|| (/ctrlKey[\s\S]{0,80}shiftKey[\s\S]{0,80}(?:['"]I['"]|73)/i.test(html) && /return\s+false|preventDefault/i.test(html));
	if (blocksContextMenu && blocksDevtoolKeys) {
		signals.push("blocks right-click context menu and DevTools/source keyboard shortcuts (e.g. F12 / Ctrl+Shift+I)");
	} else if (blocksDevtoolKeys) {
		signals.push("blocks DevTools/source keyboard shortcuts (e.g. F12 / Ctrl+Shift+I)");
	} else if (blocksContextMenu) {
		signals.push("disables the right-click context menu");
	}

	// Inline DevTools dimension probes (outerWidth - innerWidth / outerHeight - innerHeight) and DOM wiping.
	const probesWindowDimensions = /outerWidth\s*-\s*(?:window\.)?innerWidth|outerHeight\s*-\s*(?:window\.)?innerHeight/i.test(html);
	const wipesDom = /documentElement\.innerHTML\s*=\s*["']{2}|document\.body\.innerHTML\s*=\s*["']{2}|documentElement\.style\.display\s*=\s*["']none["']/i.test(html);
	if (probesWindowDimensions && wipesDom) {
		signals.push("probes outerWidth/innerWidth or outerHeight/innerHeight for DevTools and wipes/hides the DOM");
	} else if (probesWindowDimensions) {
		signals.push("probes outerWidth/innerWidth or outerHeight/innerHeight for DevTools");
	}

	// Copy / selection blocking.
	if (
		/onselectstart\s*=\s*[\s\S]{0,60}return\s+false/i.test(html)
		|| /selectstart[\s\S]{0,80}preventDefault/i.test(html)
		|| /body\s*\{[^}]*user-select\s*:\s*none/i.test(html)
	) {
		signals.push("disables text selection");
	}

	// Explicit multi-crawler exclusion meta tags.
	if (/<meta[^>]+name=["']robots["'][^>]+noindex[^>]+nofollow/i.test(html) && BOT_META_NAMES.test(html)) {
		signals.push("includes crawler-exclusion meta tags targeting search bots");
	}

	// Mismatched decoy Open Graph / JSON-LD metadata pointing to another site.
	const decoySites = decoyMetadataSites(url, html);
	if (decoySites.length > 0) {
		signals.push(`embeds decoy SEO/JSON-LD metadata referencing unrelated site(s): ${decoySites.join(", ")}`);
	}

	return signals;
}

/**
 * Evasion techniques observed in raw intermediate redirector hop bodies (e.g.
 * `<meta name="referrer" content="no-referrer">` paired with an instant
 * `<meta http-equiv="refresh" content="0; ...">`).
 */
export function detectHopBodyEvasionSignals(
	hops: readonly WebsiteNavigationHop[],
	hopBodies: ReadonlyArray<{ hopIndex: number; body: Buffer }> | undefined,
): Array<{ url: string; signals: string[] }> {
	if (!hopBodies?.length) return [];
	const byIndex = new Map(hops.map((hop) => [hop.index, hop]));
	const results: Array<{ url: string; signals: string[] }> = [];
	for (const { hopIndex, body } of hopBodies) {
		const hop = byIndex.get(hopIndex);
		if (!hop) continue;
		const html = body.toString("utf-8", 0, Math.min(body.byteLength, 32_768));
		const signals: string[] = [];
		if (!hop.contentCaptured) {
			const stripsReferrer = /<meta[^>]+name=["']referrer["'][^>]+content=["']no-referrer["']/i.test(html)
				|| /<meta[^>]+content=["']no-referrer["'][^>]+name=["']referrer["']/i.test(html);
			const metaRefresh = /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["']\s*0\s*;/i.test(html);
			if (stripsReferrer && metaRefresh) {
				signals.push("uses a no-referrer meta-refresh redirector hop");
			} else if (metaRefresh) {
				signals.push("uses an instant meta-refresh redirector hop");
			}
		}
		for (const signal of detectPageEvasionSignals({ url: hop.url, html })) {
			if (!signals.includes(signal)) signals.push(signal);
		}
		if (signals.length) results.push({ url: hop.url, signals });
	}
	return results;
}
