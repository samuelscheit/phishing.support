/**
 * Extract ad-network tracking pixel IDs embedded in first-party kit scripts or
 * page HTML. A malvertising operator typically reuses the same X Ads account
 * (and Pixel ID) across rotated domains and burner X handles, making the pixel
 * ID a strong campaign-linking indicator.
 */

const X_PIXEL_TWQ = /\btwq\s*\(\s*['"](?:config|init)['"]\s*,\s*['"]([a-z0-9]{4,16})['"]\s*\)/gi;
const X_PIXEL_ADSCT = /\b(?:analytics\.twitter\.com|t\.co)\/i\/adsct\?[^"'`\s]*\btxn_id=([a-z0-9]{4,16})\b/gi;

/**
 * Extract normalized X (Twitter) Ads Pixel IDs (`x-pixel:<id>`) from JS or HTML
 * source text. Matches `twq('config', '<id>')`, `twq('init', '<id>')`, and
 * `adsct?txn_id=<id>` beacons.
 */
export function extractXPixelIds(source: string): string[] {
	if (!source || (!source.includes("twq") && !source.includes("adsct"))) return [];
	const found = new Set<string>();
	for (const pattern of [X_PIXEL_TWQ, X_PIXEL_ADSCT]) {
		pattern.lastIndex = 0;
		for (const match of source.matchAll(pattern)) {
			const id = match[1]?.toLowerCase();
			if (id) found.add(id);
		}
	}
	return [...found].sort();
}
