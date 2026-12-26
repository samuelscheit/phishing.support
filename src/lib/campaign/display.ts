import type { Locale } from "../i18n/locale";
import type { DossierIndicator } from "../referral/dossier";
import type { CampaignIndicatorKind } from "./schema";

/** All site evidence uses the same labels, whether shown as a count, in a public record or in a filing. */
export const INDICATOR_LABELS = {
	operator_server: { de: "Server oder Dienstkonto", en: "Server or service account", count: ["server", "servers"] },
	payment_receiver: { de: "Zahlungsempfänger", en: "Payment account", count: ["payment", "payments"] },
	delivery_command: { de: "Befehl zur Ausführung", en: "Delivery command", count: ["delivery", "deliveries"] },
	kit_fingerprint: { de: "Kit-Datei oder Seitenvorlage", en: "Kit file or page template", count: ["kit file", "kit files"] },
	ad_pixel: { de: "Tracking-Pixel", en: "Tracking pixel", count: ["ad pixel", "ad pixels"] },
	ad_account: { de: "Werbekonto", en: "Advertiser account", count: ["advertiser", "advertisers"] },
	origin_ip: { de: "Server-IP", en: "Server IP", count: ["origin IP", "origin IPs"] },
	registered_domain: { de: "Registrierte Domain", en: "Registered domain", count: ["domain", "domains"] },
} satisfies Record<CampaignIndicatorKind, { de: string; en: string; count: [string, string] }>;

export const INDICATOR_DETAIL_LABEL = Object.fromEntries(Object.entries(INDICATOR_LABELS).map(([kind, label]) => [kind, label.en]));

/** Eligibility for clustering and an actual match between distinct sites are different facts. */
export function indicatorScope(indicator: Pick<DossierIndicator, "kind" | "links" | "sites">) {
	if (!indicator.links || indicator.kind === "origin_ip") return "context";
	return indicator.sites.length > 1 ? "direct" : "single";
}

export const SCOPE_LABEL = {
	direct: { en: "Direct match", de: "Direkter Treffer" },
	single: { en: "One site", de: "Einzelfund" },
	context: { en: "Context only", de: "Nur Kontext" },
} satisfies Record<ReturnType<typeof indicatorScope>, Record<Locale, string>>;

const UTC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Human-readable indicator count, e.g. `2 domains`, `31 kit files`, `1 server`. */
export function formatCampaignIndicator(kind: string, count: number): string {
	const forms = Object.hasOwn(INDICATOR_LABELS, kind) ? INDICATOR_LABELS[kind as CampaignIndicatorKind].count : undefined;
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
