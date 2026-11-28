import type { LookupResult } from "./policy";
import { deadline } from "../../util/async";
import { fetchAs, type FetchLike } from "../../http/fetch";
import { serviceUserAgent } from "../../network/service_identity";

/** Hatching Triage (tria.ge) public/researcher API v0 base URL. */
export const TRIAGE_API = "https://tria.ge/api/v0";
/** Direct file upload limit on the public/researcher API (100 MB). */
export const TRIAGE_DIRECT_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024;
const LOOKUP_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const SHA256 = /^[a-f0-9]{64}$/;

/** The key from `TRIAGE_API_KEY`, or undefined when unset or blank. */
export function triageApiKey(environment: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
	return environment.TRIAGE_API_KEY?.trim() || undefined;
}

export type TriageUploadResult =
	| { state: "submitted"; analysisId: string }
	| { state: "not_attempted"; reason: "too_large" | "not_configured" }
	| { state: "failed"; reason: string };

function verdictFromScore(score: number): "malicious" | "suspicious" | "benign" {
	if (score >= 7) return "malicious";
	if (score >= 4) return "suspicious";
	return "benign";
}

function authHeaders(apiKey: string): Record<string, string> {
	return { authorization: `Bearer ${apiKey.trim()}`, accept: "application/json" };
}

type TriageSearchItem = {
	id?: unknown;
	status?: unknown;
	score?: unknown;
};

type TriageOverview = {
	sample?: { id?: unknown; sha256?: unknown; score?: unknown; status?: unknown };
	analysis?: { score?: unknown };
};

/**
 * Check the verdict of one Hatching Triage sample by its sample ID.
 * Returns `unavailable` while the sandbox analysis is still running so it is
 * never mistaken for a clean verdict or a missing sample.
 */
export async function lookupTriageSample(params: {
	sha256: string;
	sampleId: string;
	apiKey: string | undefined;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<LookupResult> {
	const provider = "triage" as const;
	if (!params.apiKey?.trim()) return { provider, state: "not_configured" };
	if (!SHA256.test(params.sha256)) return { provider, state: "unavailable", reason: "invalid SHA-256" };
	if (!params.sampleId.trim()) return { provider, state: "unavailable", reason: "invalid sample id" };
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(`${TRIAGE_API}/samples/${encodeURIComponent(params.sampleId.trim())}/overview.json`, {
			method: "GET",
			headers: authHeaders(params.apiKey),
			signal: deadline(LOOKUP_TIMEOUT_MS, params.signal),
		});
	} catch {
		return { provider, state: "unavailable", reason: "transport failure" };
	}
	if (response.status === 404) return { provider, state: "unavailable", reason: "analysis pending" };
	if (!response.ok) return { provider, state: "unavailable", reason: `HTTP ${response.status}` };
	const body = await response.json().catch(() => undefined) as TriageOverview | undefined;
	const reportedSha = typeof body?.sample?.sha256 === "string" ? body.sample.sha256.toLowerCase() : undefined;
	if (reportedSha && reportedSha !== params.sha256) {
		return { provider, state: "unavailable", reason: "report does not match the queried hash" };
	}
	const score = typeof body?.analysis?.score === "number" ? body.analysis.score : typeof body?.sample?.score === "number" ? body.sample.score : undefined;
	if (score === undefined || !Number.isFinite(score)) {
		return { provider, state: "unavailable", reason: "analysis pending" };
	}
	return { provider, state: "known", verdict: verdictFromScore(score) };
}

/**
 * Hash lookup against Hatching Triage (`GET /v0/search?query=sha256:<hash>`).
 * An empty `data` array is the only `not_found` answer; pending analyses and
 * transport/HTTP errors are `unavailable` so they never trigger duplicate uploads.
 */
export async function lookupTriage(params: {
	sha256: string;
	apiKey: string | undefined;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<LookupResult> {
	const provider = "triage" as const;
	if (!params.apiKey?.trim()) return { provider, state: "not_configured" };
	if (!SHA256.test(params.sha256)) return { provider, state: "unavailable", reason: "invalid SHA-256" };
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(`${TRIAGE_API}/search?query=${encodeURIComponent(`sha256:${params.sha256}`)}`, {
			method: "GET",
			headers: authHeaders(params.apiKey),
			signal: deadline(LOOKUP_TIMEOUT_MS, params.signal),
		});
	} catch {
		return { provider, state: "unavailable", reason: "transport failure" };
	}
	if (!response.ok) return { provider, state: "unavailable", reason: `HTTP ${response.status}` };
	const body = await response.json().catch(() => undefined) as { data?: unknown } | undefined;
	if (!Array.isArray(body?.data)) return { provider, state: "unavailable", reason: "unexpected response" };
	const items = body.data as TriageSearchItem[];
	if (items.length === 0) return { provider, state: "not_found" };

	let bestScore: number | undefined;
	for (const item of items.slice(0, 5)) {
		if (typeof item.score === "number" && Number.isFinite(item.score) && (item.status === undefined || item.status === "reported")) {
			bestScore = bestScore === undefined ? item.score : Math.max(bestScore, item.score);
			continue;
		}
		if (item.status === "reported" && typeof item.id === "string" && item.id) {
			const overview = await lookupTriageSample({
				sha256: params.sha256,
				sampleId: item.id,
				apiKey: params.apiKey,
				...(params.fetch ? { fetch: params.fetch } : {}),
				...(params.signal ? { signal: params.signal } : {}),
			});
			if (overview.state === "known") {
				const mapped = overview.verdict === "malicious" ? 10 : overview.verdict === "suspicious" ? 5 : 1;
				bestScore = bestScore === undefined ? mapped : Math.max(bestScore, mapped);
			}
		}
	}
	if (bestScore === undefined) return { provider, state: "unavailable", reason: "analysis pending" };
	return { provider, state: "known", verdict: verdictFromScore(bestScore) };
}

/**
 * Submit one file to Hatching Triage for public behavioral sandbox analysis.
 * The caller has already decided through policy that this file may be uploaded.
 */
export async function uploadToTriage(params: {
	bytes: Buffer;
	apiKey: string | undefined;
	fileName: string;
	fetch?: FetchLike;
}): Promise<TriageUploadResult> {
	if (!params.apiKey?.trim()) return { state: "not_attempted", reason: "not_configured" };
	if (params.bytes.byteLength > TRIAGE_DIRECT_UPLOAD_LIMIT_BYTES) return { state: "not_attempted", reason: "too_large" };
	const form = new FormData();
	form.append("file", new Blob([new Uint8Array(params.bytes)], { type: "application/octet-stream" }), params.fileName);
	form.append("_json", JSON.stringify({ kind: "file" }));
	let response: Response;
	try {
		response = await fetchAs(serviceUserAgent, params.fetch)(`${TRIAGE_API}/samples`, {
			method: "POST",
			headers: authHeaders(params.apiKey),
			body: form,
			signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
		});
	} catch {
		return { state: "failed", reason: "transport failure" };
	}
	if (!response.ok) return { state: "failed", reason: `HTTP ${response.status}` };
	const body = await response.json().catch(() => undefined) as { id?: unknown } | undefined;
	if (typeof body?.id !== "string" || !body.id) {
		return { state: "failed", reason: "response has no sample id" };
	}
	return { state: "submitted", analysisId: body.id };
}
