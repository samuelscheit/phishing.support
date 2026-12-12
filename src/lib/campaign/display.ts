const INDICATOR_FORMS: Record<string, readonly [singular: string, plural: string]> = {
	kit_fingerprint: ["kit file", "kit files"],
	registered_domain: ["domain", "domains"],
	operator_server: ["server", "servers"],
	payment_receiver: ["payment", "payments"],
	delivery_command: ["delivery", "deliveries"],
	ad_pixel: ["ad pixel", "ad pixels"],
	ad_account: ["advertiser", "advertisers"],
	origin_ip: ["origin IP", "origin IPs"],
};

export const INDICATOR_DETAIL_LABEL: Record<string, string> = {
	operator_server: "Operator server",
	payment_receiver: "Payment receiver",
	delivery_command: "Delivery command",
	kit_fingerprint: "Kit file",
	ad_pixel: "Ad pixel",
	ad_account: "Advertiser account",
	registered_domain: "Registered domain",
	origin_ip: "Origin server",
};

const UTC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Human-readable indicator count, e.g. `2 domains`, `31 kit files`, `1 server`. */
export function formatCampaignIndicator(kind: string, count: number): string {
	const forms = INDICATOR_FORMS[kind];
	if (forms) return `${count} ${count === 1 ? forms[0] : forms[1]}`;
	const fallback = kind.replaceAll("_", " ");
	return `${count} ${fallback}${count === 1 ? "" : "s"}`;
}

/** Extract a clean hostname from a URL string (stripping `www.`), or undefined if unparseable. */
export function primaryHostFromUrls(urls: readonly string[]): string | undefined {
	for (const raw of urls) {
		try {
			const host = new URL(raw).hostname.replace(/^www\./i, "");
			if (host) return host;
		} catch {
			// Try the next sample URL.
		}
	}
	return undefined;
}

/** Short muted `#id` label for snowflake campaign IDs while preserving full ID in tooltips/search. */
export function shortCampaignId(id: string): string {
	return id.length > 8 ? `#${id.slice(-6)}` : `#${id}`;
}

/**
 * Human-readable campaign heading: prefers stored `title`, then first impersonated brand,
 * then primary domain from `sampleUrls`, and finally a short campaign ID fallback.
 */
export function campaignDisplayTitle(input: {
	id: string;
	title?: string | null;
	sampleUrls: readonly string[];
	impersonates?: readonly string[];
}): string {
	const trimmed = input.title?.trim();
	if (trimmed) return trimmed;
	const brand = input.impersonates?.find((item) => item.trim().length > 0)?.trim();
	if (brand) return brand;
	const host = primaryHostFromUrls(input.sampleUrls);
	if (host) return host;
	return `Campaign ${shortCampaignId(input.id)}`;
}

/**
 * Format a URL for compact display inside a list row: drops scheme noise and collapses
 * lengthy tracking query strings (`> 24` chars) while keeping host and path legible.
 */
export function formatDisplayUrl(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		const path = parsed.pathname === "/" ? "" : parsed.pathname;
		const query = parsed.search
			? parsed.search.length > 24
				? "?…"
				: parsed.search
			: "";
		const hash = parsed.hash && parsed.search.length <= 24 && parsed.hash.length <= 16 ? parsed.hash : "";
		return `${parsed.host}${path}${query}${hash}`;
	} catch {
		return rawUrl;
	}
}

function formatUtcShortDate(date: Date, includeYear: boolean): string {
	const month = UTC_MONTHS[date.getUTCMonth()];
	const day = date.getUTCDate();
	return includeYear ? `${month} ${day}, ${date.getUTCFullYear()}` : `${month} ${day}`;
}

function formatUtcTime(date: Date): string {
	return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
}

/**
 * Compact, hydration-safe UTC date range for campaign rows.
 * Same UTC day shows `Dec 6, 18:26 – 18:50 UTC`; multi-day shows `Oct 31 – Dec 6, 2026`.
 */
export function formatCampaignDateRange(firstSeenAt: string | Date, lastSeenAt: string | Date): string {
	const first = firstSeenAt instanceof Date ? firstSeenAt : new Date(firstSeenAt);
	const last = lastSeenAt instanceof Date ? lastSeenAt : new Date(lastSeenAt);
	if (Number.isNaN(first.getTime()) || Number.isNaN(last.getTime())) return "";

	const sameYear = first.getUTCFullYear() === last.getUTCFullYear();
	const sameDay = sameYear && first.getUTCMonth() === last.getUTCMonth() && first.getUTCDate() === last.getUTCDate();
	if (sameDay) {
		const t1 = formatUtcTime(first);
		const t2 = formatUtcTime(last);
		const datePart = formatUtcShortDate(first, true);
		return t1 === t2 ? `${datePart}, ${t1} UTC` : `${datePart}, ${t1}–${t2} UTC`;
	}
	if (sameYear) {
		return `${formatUtcShortDate(first, false)} – ${formatUtcShortDate(last, true)}`;
	}
	return `${formatUtcShortDate(first, true)} – ${formatUtcShortDate(last, true)}`;
}
