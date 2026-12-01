import { deadline } from "../../util/async";
import { fetchAs, type FetchLike } from "../../http/fetch";
import { serviceUserAgent } from "../../network/service_identity";
import { sanitizeAbuseChTags } from "./malwarebazaar";

/** Documented URLhaus query API endpoint (v1). */
export const URLHAUS_LOOKUP_API = "https://urlhaus-api.abuse.ch/v1/url/";
/** Documented URLhaus bulk submission API endpoint. */
export const URLHAUS_SUBMIT_API = "https://urlhaus.abuse.ch/api/";
const LOOKUP_TIMEOUT_MS = 15_000;
const SUBMIT_TIMEOUT_MS = 30_000;

/**
 * URLhaus shares the abuse.ch Authentication Portal key with MalwareBazaar.
 * `URLHAUS_AUTH_KEY` overrides it when set separately.
 */
export function urlhausAuthKey(environment: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
	return environment.URLHAUS_AUTH_KEY?.trim() || environment.MALWAREBAZAAR_AUTH_KEY?.trim() || undefined;
}

export type UrlhausLookupResult =
	| { provider: "urlhaus"; state: "known"; verdict: "malicious"; id?: string; referenceUrl?: string }
	| { provider: "urlhaus"; state: "not_found" }
	| { provider: "urlhaus"; state: "unavailable"; reason: string }
	| { provider: "urlhaus"; state: "not_configured" };

export type UrlhausSubmitResult =
	| { state: "submitted"; id?: string; referenceUrl?: string }
	| { state: "not_attempted"; reason: "not_configured" | "invalid_url" }
	| { state: "failed"; reason: string };

function isHttpUrl(value: string): boolean {
	try {
		const parsed = new URL(value);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

function validUrlhausReference(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const parsed = new URL(value);
		if (parsed.protocol === "https:" && parsed.hostname === "urlhaus.abuse.ch") return parsed.toString();
	} catch {
		return undefined;
	}
	return undefined;
}

/**
 * Query URLhaus for an existing record of a payload URL.
 * Only `no_results` maps to `not_found`; every other error or malformed answer
 * fails closed as `unavailable`.
 */
export async function lookupUrlhaus(params: {
	url: string;
	authKey: string | undefined;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<UrlhausLookupResult> {
	const provider = "urlhaus" as const;
	if (!params.authKey?.trim()) return { provider, state: "not_configured" };
	if (!isHttpUrl(params.url)) return { provider, state: "unavailable", reason: "invalid URL" };
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(URLHAUS_LOOKUP_API, {
			method: "POST",
			headers: { "Auth-Key": params.authKey.trim(), accept: "application/json" },
			body: new URLSearchParams({ url: params.url }),
			signal: deadline(LOOKUP_TIMEOUT_MS, params.signal),
		});
	} catch {
		return { provider, state: "unavailable", reason: "transport failure" };
	}
	const parsed = await response.json().catch(() => undefined) as {
		query_status?: unknown;
		id?: unknown;
		url?: unknown;
		urlhaus_reference?: unknown;
	} | undefined;
	if (!response.ok || !parsed) return { provider, state: "unavailable", reason: `HTTP ${response.status}` };
	if (parsed.query_status === "no_results") return { provider, state: "not_found" };
	if (parsed.query_status === "ok") {
		const echoed = typeof parsed.url === "string" && parsed.url === params.url;
		const referenceUrl = validUrlhausReference(parsed.urlhaus_reference);
		const id = typeof parsed.id === "string" && /^\d+$/.test(parsed.id) ? parsed.id : typeof parsed.id === "number" && Number.isInteger(parsed.id) ? String(parsed.id) : undefined;
		if (echoed || referenceUrl) {
			return { provider, state: "known", verdict: "malicious", ...(id ? { id } : {}), ...(referenceUrl ? { referenceUrl } : {}) };
		}
	}
	return { provider, state: "unavailable", reason: typeof parsed.query_status === "string" ? parsed.query_status : "unexpected response" };
}

/**
 * Submit an active malware distribution URL to URLhaus (`threat: "malware_download"`).
 * Per abuse.ch submission policy, call this only for a live URL we just
 * downloaded a confirmed malware payload from (ClickFix, hidden exploit loader,
 * or scanner-confirmed malware), never for dead URLs or unverified downloads.
 */
export async function submitToUrlhaus(params: {
	url: string;
	authKey: string | undefined;
	tags?: readonly string[];
	anonymous?: boolean;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<UrlhausSubmitResult> {
	if (!params.authKey?.trim()) return { state: "not_attempted", reason: "not_configured" };
	if (!isHttpUrl(params.url)) return { state: "not_attempted", reason: "invalid_url" };
	const tags = sanitizeAbuseChTags(params.tags);
	const body = JSON.stringify({
		anonymous: params.anonymous ? "1" : "0",
		submission: [
			{
				url: params.url,
				threat: "malware_download",
				...(tags.length ? { tags } : {}),
			},
		],
	});
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(URLHAUS_SUBMIT_API, {
			method: "POST",
			headers: { "Auth-Key": params.authKey.trim(), "content-type": "application/json", accept: "application/json, text/plain" },
			body,
			signal: deadline(SUBMIT_TIMEOUT_MS, params.signal),
		});
	} catch {
		return { state: "failed", reason: "transport failure" };
	}
	const text = (await response.text().catch(() => "")).trim();
	if (!response.ok) return { state: "failed", reason: text ? `HTTP ${response.status}: ${text.slice(0, 120)}` : `HTTP ${response.status}` };
	// URLhaus's bulk submission endpoint returns plain text ("inserted", etc.) or JSON.
	try {
		const parsed = JSON.parse(text) as { query_status?: unknown; id?: unknown; urlhaus_reference?: unknown } | undefined;
		if (parsed && typeof parsed === "object") {
			const status = typeof parsed.query_status === "string" ? parsed.query_status.toLowerCase() : "";
			if (status === "ok" || status === "inserted" || status === "already_known") {
				const id = typeof parsed.id === "string" && /^\d+$/.test(parsed.id) ? parsed.id : typeof parsed.id === "number" && Number.isInteger(parsed.id) ? String(parsed.id) : undefined;
				const referenceUrl = validUrlhausReference(parsed.urlhaus_reference) ?? (id ? `https://urlhaus.abuse.ch/url/${id}/` : undefined);
				return { state: "submitted", ...(id ? { id } : {}), ...(referenceUrl ? { referenceUrl } : {}) };
			}
			return { state: "failed", reason: status || "unexpected response" };
		}
	} catch {
		// Fall through to plain-text parsing.
	}
	const lowered = text.toLowerCase();
	if (lowered === "inserted" || lowered === "ok" || lowered === "already_known" || lowered.startsWith("inserted")) {
		return { state: "submitted" };
	}
	return { state: "failed", reason: text.slice(0, 120) || "empty response" };
}
