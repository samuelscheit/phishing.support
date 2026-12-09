import type { LookupResult } from "./policy";
import { sleep, type Sleep } from "../../util/sleep";
import { deadline } from "../../util/async";
import { fetchAs, type FetchLike } from "../../http/fetch";
import { serviceUserAgent } from "../../network/service_identity";
import { VIRUSTOTAL_API } from "../../network/virustotal";

const LOOKUP_TIMEOUT_MS = 15_000;
const SHA256 = /^[a-f0-9]{64}$/;
const HTTP_URL = /^https?:\/\//i;
/** Require multiple AV/URL engines before a VirusTotal URL report alone satisfies malware proof. */
export const VIRUSTOTAL_URL_MALICIOUS_THRESHOLD = 2;

export type VirusTotalRescanResult =
	| { state: "submitted"; analysisId: string }
	| { state: "not_configured" }
	| { state: "failed"; reason: string };

export type VirusTotalUrlLookupResult =
	| { provider: "virustotal_url"; state: "known"; verdict: "malicious" | "suspicious" | "benign"; analysisId: string; maliciousCount: number; suspiciousCount: number }
	| { provider: "virustotal_url"; state: "not_found" }
	| { provider: "virustotal_url"; state: "unavailable"; reason: string }
	| { provider: "virustotal_url"; state: "not_configured" };

export type VirusTotalUrlSubmitResult =
	| { state: "submitted"; analysisId: string; urlId: string }
	| { state: "not_configured" }
	| { state: "failed"; reason: string };

/** VirusTotal v3 URL identifier: unpadded base64url of the exact URL string. */
export function virusTotalUrlId(url: string): string {
	return Buffer.from(url, "utf8").toString("base64url");
}

/**
 * Hash lookup against the VirusTotal file report. Only a 200 with a verdict, or
 * the documented 404 NotFoundError, changes what the policy may do. A quota,
 * credential, server, or transport failure is `unavailable`, never "no verdict":
 * an outage must not be read as permission to upload.
 */
export async function lookupVirusTotal(params: {
	sha256: string;
	apiKey: string | undefined;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<LookupResult> {
	const provider = "virustotal" as const;
	if (!params.apiKey?.trim()) return { provider, state: "not_configured" };
	if (!SHA256.test(params.sha256)) return { provider, state: "unavailable", reason: "invalid SHA-256" };
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(`${VIRUSTOTAL_API}/files/${params.sha256}`, {
			method: "GET",
			headers: { "x-apikey": params.apiKey.trim(), accept: "application/json" },
			signal: deadline(LOOKUP_TIMEOUT_MS, params.signal),
		});
	} catch {
		return { provider, state: "unavailable", reason: "transport failure" };
	}
	if (response.status === 404) {
		const body = await response.json().catch(() => undefined) as { error?: { code?: unknown } } | undefined;
		if (body?.error?.code === "NotFoundError") return { provider, state: "not_found" };
		return { provider, state: "unavailable", reason: "unexpected 404" };
	}
	if (!response.ok) return { provider, state: "unavailable", reason: `HTTP ${response.status}` };
	const body = await response.json().catch(() => undefined) as {
		data?: { id?: unknown; attributes?: { sha256?: unknown; last_analysis_stats?: { malicious?: unknown; suspicious?: unknown; harmless?: unknown; undetected?: unknown } } };
	} | undefined;
	const attributes = body?.data?.attributes;
	const stats = attributes?.last_analysis_stats;
	// A file report must echo the queried hash; otherwise it cannot be this file's verdict.
	if (typeof attributes?.sha256 !== "string" || attributes.sha256.toLowerCase() !== params.sha256) {
		return { provider, state: "unavailable", reason: "report does not match the queried hash" };
	}
	if (!stats || typeof stats.malicious !== "number" || typeof stats.suspicious !== "number") {
		return { provider, state: "unavailable", reason: "report has no analysis statistics" };
	}
	if (stats.malicious > 0) return { provider, state: "known", verdict: "malicious" };
	if (stats.suspicious > 0) return { provider, state: "known", verdict: "suspicious" };
	return { provider, state: "known", verdict: "benign" };
}

const ANALYSIS_POLL_MS = 20_000;
const ANALYSIS_WAIT_MS = 4 * 60_000;

/**
 * Wait for the public analysis of a file we just submitted, then read its
 * verdict from the file report. A provider that never finishes leaves the
 * report with the analysis link only; that is not a failure.
 */
export async function awaitVirusTotalVerdict(params: {
	sha256: string;
	analysisId: string;
	apiKey: string | undefined;
	fetch?: FetchLike;
	signal?: AbortSignal;
	sleep?: Sleep;
	waitMs?: number;
}): Promise<LookupResult> {
	const provider = "virustotal" as const;
	if (!params.apiKey?.trim()) return { provider, state: "not_configured" };
	const pause = params.sleep ?? sleep;
	const stopAt = Date.now() + (params.waitMs ?? ANALYSIS_WAIT_MS);
	while (Date.now() < stopAt) {
		params.signal?.throwIfAborted();
		try {
			const response = await fetchAs(serviceUserAgent, params.fetch)(`${VIRUSTOTAL_API}/analyses/${encodeURIComponent(params.analysisId)}`, {
				headers: { "x-apikey": params.apiKey.trim(), accept: "application/json" },
				signal: deadline(LOOKUP_TIMEOUT_MS, params.signal),
			});
			const body = response.ok ? await response.json().catch(() => undefined) as { data?: { attributes?: { status?: unknown } } } | undefined : undefined;
			if (body?.data?.attributes?.status === "completed") {
				return lookupVirusTotal({ sha256: params.sha256, apiKey: params.apiKey, ...(params.fetch ? { fetch: params.fetch } : {}), ...(params.signal ? { signal: params.signal } : {}) });
			}
		} catch (error) {
			if (params.signal?.aborted) throw error;
		}
		await pause(ANALYSIS_POLL_MS);
	}
	return { provider, state: "unavailable", reason: "analysis did not finish in time" };
}

/**
 * Ask VirusTotal to re-analyse an already-known file hash with current AV
 * vendor engines (`POST /files/{sha256}/analyse`). Callers should throttle
 * rescans (e.g. at most once every 6 hours per hash) to stay within API quotas.
 */
export async function rescanVirusTotal(params: {
	sha256: string;
	apiKey: string | undefined;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<VirusTotalRescanResult> {
	if (!params.apiKey?.trim()) return { state: "not_configured" };
	if (!SHA256.test(params.sha256)) return { state: "failed", reason: "invalid SHA-256" };
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(`${VIRUSTOTAL_API}/files/${params.sha256}/analyse`, {
			method: "POST",
			headers: { "x-apikey": params.apiKey.trim(), accept: "application/json" },
			signal: deadline(LOOKUP_TIMEOUT_MS, params.signal),
		});
	} catch {
		return { state: "failed", reason: "transport failure" };
	}
	if (!response.ok) return { state: "failed", reason: `HTTP ${response.status}` };
	const body = await response.json().catch(() => undefined) as { data?: { id?: unknown } } | undefined;
	if (typeof body?.data?.id !== "string" || !body.data.id) {
		return { state: "failed", reason: "response is not an analysis object" };
	}
	return { state: "submitted", analysisId: body.data.id };
}

/**
 * Look up a payload delivery URL on VirusTotal (`GET /urls/{base64url}`).
 * Requires at least `VIRUSTOTAL_URL_MALICIOUS_THRESHOLD` (2) malicious engines
 * before reporting `malicious` so a single noisy URL scanner cannot auto-release
 * a held malware report.
 */
export async function lookupVirusTotalUrl(params: {
	url: string;
	apiKey: string | undefined;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<VirusTotalUrlLookupResult> {
	const provider = "virustotal_url" as const;
	if (!params.apiKey?.trim()) return { provider, state: "not_configured" };
	const normalizedUrl = params.url.trim();
	if (!HTTP_URL.test(normalizedUrl)) return { provider, state: "unavailable", reason: "invalid URL" };
	const urlId = virusTotalUrlId(normalizedUrl);
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(`${VIRUSTOTAL_API}/urls/${encodeURIComponent(urlId)}`, {
			method: "GET",
			headers: { "x-apikey": params.apiKey.trim(), accept: "application/json" },
			signal: deadline(LOOKUP_TIMEOUT_MS, params.signal),
		});
	} catch {
		return { provider, state: "unavailable", reason: "transport failure" };
	}
	if (response.status === 404) {
		const body = await response.json().catch(() => undefined) as { error?: { code?: unknown } } | undefined;
		if (body?.error?.code === "NotFoundError") return { provider, state: "not_found" };
		return { provider, state: "unavailable", reason: "unexpected 404" };
	}
	if (!response.ok) return { provider, state: "unavailable", reason: `HTTP ${response.status}` };
	const body = await response.json().catch(() => undefined) as {
		data?: { id?: unknown; attributes?: { last_analysis_stats?: { malicious?: unknown; suspicious?: unknown } } };
	} | undefined;
	const stats = body?.data?.attributes?.last_analysis_stats;
	if (!stats || typeof stats.malicious !== "number" || typeof stats.suspicious !== "number") {
		return { provider, state: "unavailable", reason: "report has no analysis statistics" };
	}
	const reportId = typeof body?.data?.id === "string" && body.data.id ? body.data.id : urlId;
	const verdict = stats.malicious >= VIRUSTOTAL_URL_MALICIOUS_THRESHOLD
		? "malicious"
		: stats.malicious > 0 || stats.suspicious > 0
			? "suspicious"
			: "benign";
	return {
		provider,
		state: "known",
		verdict,
		analysisId: reportId,
		maliciousCount: stats.malicious,
		suspiciousCount: stats.suspicious,
	};
}

/** Submit a payload delivery URL to VirusTotal for scanning (`POST /urls`). */
export async function submitVirusTotalUrl(params: {
	url: string;
	apiKey: string | undefined;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<VirusTotalUrlSubmitResult> {
	if (!params.apiKey?.trim()) return { state: "not_configured" };
	const normalizedUrl = params.url.trim();
	if (!HTTP_URL.test(normalizedUrl)) return { state: "failed", reason: "invalid URL" };
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(`${VIRUSTOTAL_API}/urls`, {
			method: "POST",
			headers: {
				"x-apikey": params.apiKey.trim(),
				accept: "application/json",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ url: normalizedUrl }),
			signal: deadline(LOOKUP_TIMEOUT_MS, params.signal),
		});
	} catch {
		return { state: "failed", reason: "transport failure" };
	}
	if (!response.ok) return { state: "failed", reason: `HTTP ${response.status}` };
	const body = await response.json().catch(() => undefined) as { data?: { id?: unknown } } | undefined;
	if (typeof body?.data?.id !== "string" || !body.data.id) {
		return { state: "failed", reason: "response is not an analysis object" };
	}
	return { state: "submitted", analysisId: body.data.id, urlId: virusTotalUrlId(normalizedUrl) };
}
