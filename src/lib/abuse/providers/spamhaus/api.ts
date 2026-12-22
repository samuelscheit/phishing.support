import { fetchJson, RequestStatusError, retryAfterMs } from "../../../network/bounded_fetch";
import { fetchAs, type FetchLike } from "../../../http/fetch";
import { serviceUserAgent } from "../../../network/service_identity";
import { sha256Hex } from "../../../util/hash";
import { asRecord } from "../../../util/values";
import { snippet } from "../../../util/text";
import { raceAbort, throwIfOperationCanceled } from "../../worker/cancellation";
import {
	ProviderSubmissionDuplicateError,
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionRejectedError,
	ProviderSubmissionRetryLaterError,
} from "../submission_contracts";

/**
 * Spamhaus Threat Intel Community submission API
 * (https://submit.spamhaus.org/api/, read 2026-12-06): `Authorization:
 * Bearer <key>` on every call; `POST submissions/add/{ip,domain,url,email}`
 * with `{threat_type, reason (≤ 3,999), source: {object}}`; `GET
 * submissions/list?items=&page=` lists the account's own submissions of the
 * last 30 days with whether a dataset lists them.
 */
export const SPAMHAUS_API_BASE = "https://submit.spamhaus.org/portal/api/v1/";

type SpamhausSubmissionKind = "domain" | "url" | "email";

/** Spamhaus returns a hyphenated UUID in production; its docs still show 64-hex IDs. */
const SUBMISSION_ID = /^(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{32}|[a-f0-9]{64})$/;
const LIST_PAGE_ITEMS = 100;
/** 100 items of at most 150 KB raw email each, with room for the JSON around them. */
const LIST_MAX_BODY_BYTES = 24 * 1024 * 1024;
/** 30 days of submissions; a deployment files far fewer than this many pages. */
const LIST_MAX_PAGES = 50;
const LIST_TIMEOUT_MS = 30_000;
/** Shared in-process TTL for `submissions/list` pages so concurrent/nearby polls do not hammer Spamhaus into 429s. */
export const SPAMHAUS_LIST_CACHE_TTL_MS = 3 * 60_000;
/** Spamhaus publishes no limit figures; an answer without Retry-After waits this long. */
const DEFAULT_RETRY_AFTER_MS = 15 * 60_000;

/**
 * Spamhaus explicitly rejected a `submissions/add/domain` request as an invalid
 * domain (for example a subdomain whose apex has no DNS A/AAAA/MX records, #72).
 * Callers with an observed URL may fall back once to `submissions/add/url`.
 */
export class SpamhausInvalidDomainError extends ProviderSubmissionRejectedError {
	constructor(message: string) {
		super(message);
		this.name = "SpamhausInvalidDomainError";
	}
}

function spamhausRateLimitError(action: string, waitMs: number | undefined, detail?: string): ProviderSubmissionRetryLaterError {
	return new ProviderSubmissionRetryLaterError(
		`Spamhaus refused ${action} at its rate limit (HTTP 429), to be tried later${detail ? `: ${detail}` : "."}`,
		waitMs ?? DEFAULT_RETRY_AFTER_MS,
	);
}

/** The deployment's API key; undefined when it is not configured. */
export function spamhausApiKey(environment: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
	const key = environment.SPAMHAUS_SUBMISSION_API_KEY?.trim();
	if (!key) return undefined;
	if (/\s/.test(key)) throw new Error("SPAMHAUS_SUBMISSION_API_KEY must be one API key without whitespace.");
	return key;
}

/** The key, or a refusal for a person: a route pinned while it was set outlives its removal. */
export function requireSpamhausApiKey(environment?: Readonly<Record<string, string | undefined>>): string {
	const key = spamhausApiKey(environment);
	if (!key) throw new ProviderSubmissionNeedsHumanError("Spamhaus submissions need SPAMHAUS_SUBMISSION_API_KEY, which is not set.");
	return key;
}

export type SpamhausSubmissionRequest = {
	kind: SpamhausSubmissionKind;
	threatType: string;
	reason: string;
	object: string;
};

export type SpamhausAcceptedSubmission = { id: string };

/** One entry of `submissions/list`, as far as this integration reads it. */
export type SpamhausListedSubmission = {
	id: string;
	kind: string;
	object: string;
	/** Datasets that list it (`["DBL"]`); empty while none does. */
	listed: string[];
	lastCheck?: Date;
	submittedAt?: Date;
};

const answerDetail = (body: string) => {
	const message = asRecord(parseJson(body))?.message;
	return typeof message === "string" && message.trim() ? message.trim() : snippet(body, 500) || "no detail";
};

/** Describe a missing or unrecognized id without echoing the per-case `reason` text (which truncates `id` and splits error fingerprints). */
const invalidIdDetail = (json: Record<string, unknown> | undefined, body: string): string => {
	if (!json) return `non-JSON body (${snippet(body, 200) || "empty"})`;
	if (json.id === undefined) return `missing id (keys: ${Object.keys(json).sort().join(", ") || "none"})`;
	if (typeof json.id === "string") return `unexpected id ${JSON.stringify(snippet(json.id, 80))}`;
	return `unexpected id type ${json.id === null ? "null" : typeof json.id}`;
};

function parseJson(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

/**
 * File one submission: the irreversible call. Spamhaus's documented answers
 * are mapped to the executor's outcomes; anything else after the request
 * left stays ambiguous (a plain Error), so `findSubmission` settles it.
 *
 * - 200 with a UUID or hex `id`: filed.
 * - 208 `submission already reported` (also as a 2xx body with `status: 208`):
 *   `duplicate`, the object is reported.
 * - 400 naming the threat type: the pinned code is no longer accepted, a person must re-pin it.
 * - other 400: Spamhaus refused this object (invalid address, unparseable email).
 * - 401/403: the key is revoked or the account not allowed: a person.
 * - 429: refused for now; filed later.
 */
export async function postSpamhausSubmission(
	request: SpamhausSubmissionRequest,
	options: { apiKey: string; signal?: AbortSignal; fetch?: FetchLike; duplicate: () => ProviderSubmissionDuplicateError },
): Promise<SpamhausAcceptedSubmission> {
	const response = await fetchAs(serviceUserAgent, options.fetch)(new URL(`submissions/add/${request.kind}`, SPAMHAUS_API_BASE).toString(), {
		method: "POST",
		redirect: "error",
		...(options.signal ? { signal: options.signal } : {}),
		headers: {
			accept: "application/json",
			"content-type": "application/json",
			authorization: `Bearer ${options.apiKey}`,
		},
		body: JSON.stringify({ threat_type: request.threatType, reason: request.reason, source: { object: request.object } }),
	});
	if (response.status === 429) {
		const waitMs = retryAfterMs(response.headers);
		const body = await response.text().catch(() => "");
		throw spamhausRateLimitError("the submission", waitMs, answerDetail(body));
	}
	const body = await response.text();
	const json = asRecord(parseJson(body));
	if (response.status === 208 || (response.ok && json?.status === 208)) throw options.duplicate();
	if (response.status === 401 || response.status === 403) {
		throw new ProviderSubmissionNeedsHumanError(`Spamhaus refused the API key (HTTP ${response.status}): ${answerDetail(body)}. Renew SPAMHAUS_SUBMISSION_API_KEY.`);
	}
	if (response.status === 400) {
		const detail = answerDetail(body);
		if (/threat[\s_-]?type/i.test(detail)) {
			throw new ProviderSubmissionNeedsHumanError(`Spamhaus no longer accepts the pinned threat type "${request.threatType}" for ${request.kind} submissions (HTTP 400: ${detail}). Re-pin it from lookup/threats-types.`);
		}
		const message = `Spamhaus refused the ${request.kind} submission (HTTP 400): ${detail}`;
		if (request.kind === "domain" && /invalid domain/i.test(detail)) {
			throw new SpamhausInvalidDomainError(message);
		}
		throw new ProviderSubmissionRejectedError(message);
	}
	if (!response.ok) throw new Error(`Spamhaus answered the submission with HTTP ${response.status}: ${snippet(body, 500) || "no detail"}`);
	const id = typeof json?.id === "string" ? json.id.trim().toLowerCase() : undefined;
	if (!id || !SUBMISSION_ID.test(id)) throw new Error(`Spamhaus answered the submission without a valid submission id: ${invalidIdDetail(json, body)}`);
	return { id };
}

function date(value: unknown): Date | undefined {
	if (typeof value !== "string") return undefined;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function listedSubmission(value: unknown): SpamhausListedSubmission | undefined {
	const record = asRecord(value);
	const id = typeof record?.id === "string" ? record.id.trim().toLowerCase() : undefined;
	const kind = typeof record?.submission_type === "string" ? record.submission_type.trim().toLowerCase() : undefined;
	const object = asRecord(record?.source)?.object;
	if (!record || !id || !SUBMISSION_ID.test(id) || !kind || typeof object !== "string") return undefined;
	const listed = Array.isArray(record.listed) ? record.listed.filter((name): name is string => typeof name === "string" && name.trim() !== "").map((name) => name.trim()) : [];
	const lastCheck = date(record.last_check);
	const submittedAt = date(record.submission_ts);
	return { id, kind, object, listed, ...(lastCheck ? { lastCheck } : {}), ...(submittedAt ? { submittedAt } : {}) };
}

/** Maximum object length retained in the in-process `submissions/list` cache (drops 150 KB raw email bodies). */
const MAX_CACHED_OBJECT_CHARS = 2_048;

type SpamhausListPage = {
	entries: SpamhausListedSubmission[];
	rawCount: number;
};

/**
 * One consistent snapshot generation for a `(fetch, apiKey)` bucket: every
 * page cached under this generation shares a single `expiresAt` timestamp so
 * page 1 never refreshes ahead of a stale page 2 (which could skip entries
 * pushed across a page boundary).
 */
type SpamhausListGeneration = {
	expiresAt: number;
	pages: Map<number, SpamhausListPage>;
	inflight: Map<number, Promise<SpamhausListPage | undefined>>;
};

let listCache = new WeakMap<FetchLike, Map<string, SpamhausListGeneration>>();

/** Clear the in-process `submissions/list` cache (intended for tests). */
export function resetSpamhausListCache(): void {
	listCache = new WeakMap();
}

/** Snapshot of cached state for one fetch implementation (for tests verifying eviction and bounded retention). */
export function spamhausListCacheStats(fetchImpl: FetchLike = globalThis.fetch): { buckets: number; pages: number; maxObjectLength: number } {
	const byKey = listCache.get(fetchImpl);
	if (!byKey) return { buckets: 0, pages: 0, maxObjectLength: 0 };
	let pages = 0;
	let maxObjectLength = 0;
	for (const generation of byKey.values()) {
		pages += generation.pages.size;
		for (const page of generation.pages.values()) {
			for (const entry of page.entries) {
				if (entry.object.length > maxObjectLength) maxObjectLength = entry.object.length;
			}
		}
	}
	return { buckets: byKey.size, pages, maxObjectLength };
}

function compactCachedEntry(entry: SpamhausListedSubmission): SpamhausListedSubmission {
	// Correspondence polling only matches by `id`; never retain raw email bodies (up to 150 KB each) or oversized objects in RAM.
	if (entry.kind === "email" || entry.object.length > MAX_CACHED_OBJECT_CHARS) {
		return { ...entry, object: "" };
	}
	return entry;
}

function evictExpiredBuckets(fetchImpl: FetchLike, byKey: Map<string, SpamhausListGeneration>, currentTime: number): void {
	for (const [keyHash, generation] of byKey) {
		if (generation.inflight.size === 0 && (generation.expiresAt <= currentTime || generation.pages.size === 0)) {
			byKey.delete(keyHash);
		}
	}
	if (byKey.size === 0) listCache.delete(fetchImpl);
}

function acquireListGeneration(
	fetchImpl: FetchLike,
	apiKey: string,
	currentTime: number,
	ttlMs: number,
): { byKey: Map<string, SpamhausListGeneration>; keyHash: string; generation: SpamhausListGeneration } {
	let byKey = listCache.get(fetchImpl);
	if (byKey) evictExpiredBuckets(fetchImpl, byKey, currentTime);
	if (!byKey) {
		byKey = new Map();
		listCache.set(fetchImpl, byKey);
	} else if (!listCache.has(fetchImpl)) {
		listCache.set(fetchImpl, byKey);
	}
	const keyHash = sha256Hex(apiKey);
	const existing = byKey.get(keyHash);
	if (existing && existing.expiresAt > currentTime) {
		return { byKey, keyHash, generation: existing };
	}
	const generation: SpamhausListGeneration = {
		expiresAt: currentTime + ttlMs,
		pages: new Map(),
		inflight: new Map(),
	};
	byKey.set(keyHash, generation);
	return { byKey, keyHash, generation };
}

async function fetchSpamhausListPage(
	page: number,
	options: { apiKey: string; signal?: AbortSignal; fetch?: FetchLike; compact?: boolean },
): Promise<SpamhausListPage | undefined> {
	const url = new URL("submissions/list", SPAMHAUS_API_BASE);
	url.searchParams.set("items", String(LIST_PAGE_ITEMS));
	url.searchParams.set("page", String(page));
	let entries: unknown;
	try {
		entries = await fetchJson<unknown>(url.toString(), {
			method: "GET",
			redirect: "error",
			headers: { accept: "application/json", authorization: `Bearer ${options.apiKey}` },
			...(options.signal ? { signal: options.signal } : {}),
		}, { ...(options.fetch ? { fetch: options.fetch } : {}), timeoutMs: LIST_TIMEOUT_MS, attempts: 1, retryDelayMs: 0, maxResponseBytes: LIST_MAX_BODY_BYTES });
	} catch (error) {
		if (error instanceof RequestStatusError && (error.status === 401 || error.status === 403)) throw new Error(`Spamhaus refused the API key while listing submissions (HTTP ${error.status}).`);
		if (error instanceof RequestStatusError && error.status === 429) {
			throw spamhausRateLimitError("listing submissions", error.retryAfterMs);
		}
		throw error;
	}
	if (entries === undefined) return undefined;
	if (!Array.isArray(entries)) throw new Error("Spamhaus answered submissions/list with something other than a list.");
	const parsed = entries
		.map(listedSubmission)
		.filter((entry): entry is SpamhausListedSubmission => entry !== undefined)
		.map((entry) => (options.compact ? compactCachedEntry(entry) : entry));
	return { entries: parsed, rawCount: entries.length };
}

export type FindSpamhausListedOptions = {
	apiKey: string;
	signal?: AbortSignal;
	fetch?: FetchLike;
	/** Skip cached pages (used for post-error receipt recovery so a just-filed submission is never hidden). */
	fresh?: boolean;
	/** Override cache TTL in milliseconds (defaults to `SPAMHAUS_LIST_CACHE_TTL_MS`). */
	cacheTtlMs?: number;
	/** Clock for cache expiry checks (defaults to `Date.now`). */
	now?: () => number;
};

export type SpamhausListScanResult = {
	match: SpamhausListedSubmission | undefined;
	/**
	 * True only when pagination reached a definitive end of the listing (an empty
	 * or short page with fewer than `LIST_PAGE_ITEMS` entries). False when stopped
	 * early by `found`, when Spamhaus returned an undefined/404 page, or when the
	 * `LIST_MAX_PAGES` cap was reached while pages were still full.
	 */
	complete: boolean;
};

/**
 * Walk the account's submissions of the last 30 days page by page until
 * `found` picks one or pagination ends: read-only, never another submission.
 * Entries this integration cannot read are skipped, not trusted. Pages are
 * coalesced (singleflight) and cached in one consistent generation per
 * fetch/API key with a shared expiry timestamp so concurrent/nearby
 * correspondence polls share one listing snapshot without pagination skew or
 * 429 bursts.
 */
export async function scanSpamhausListedSubmissions(
	found: (submission: SpamhausListedSubmission) => boolean,
	options: FindSpamhausListedOptions,
): Promise<SpamhausListScanResult> {
	throwIfOperationCanceled(options.signal, "Spamhaus submission list request was canceled.");
	const now = options.now ?? Date.now;
	const ttlMs = options.cacheTtlMs ?? SPAMHAUS_LIST_CACHE_TTL_MS;
	const effectiveFetch: FetchLike = options.fetch ?? globalThis.fetch;
	const slot = options.fresh ? undefined : acquireListGeneration(effectiveFetch, options.apiKey, now(), ttlMs);

	for (let page = 1; page <= LIST_MAX_PAGES; page++) {
		throwIfOperationCanceled(options.signal, "Spamhaus submission list request was canceled.");
		let pageData: SpamhausListPage | undefined;
		if (!slot) {
			pageData = await fetchSpamhausListPage(page, {
				apiKey: options.apiKey,
				...(options.signal ? { signal: options.signal } : {}),
				...(options.fetch ? { fetch: options.fetch } : {}),
			});
		} else {
			const { byKey, generation } = slot;
			const cached = generation.pages.get(page);
			if (cached) {
				pageData = cached;
			} else {
				let flight = generation.inflight.get(page);
				if (!flight) {
					flight = fetchSpamhausListPage(page, {
						apiKey: options.apiKey,
						...(options.fetch ? { fetch: options.fetch } : {}),
						compact: true,
					})
						.then((result) => {
							if (result && generation.expiresAt > now()) generation.pages.set(page, result);
							return result;
						})
						.finally(() => {
							if (generation.inflight.get(page) === flight) generation.inflight.delete(page);
							evictExpiredBuckets(effectiveFetch, byKey, now());
						});
					// Prevent unhandled rejection if every awaiting caller cancels before the shared fetch settles.
					void flight.catch(() => undefined);
					generation.inflight.set(page, flight);
				}
				pageData = await raceAbort(flight, options.signal, undefined, "Spamhaus submission list request was canceled.");
			}
		}
		if (!pageData) return { match: undefined, complete: false };
		const match = pageData.entries.find(found);
		if (match) return { match, complete: false };
		if (pageData.rawCount < LIST_PAGE_ITEMS) return { match: undefined, complete: true };
	}
	return { match: undefined, complete: false };
}

/** Convenience wrapper returning only the first matching listed submission. */
export async function findSpamhausListedSubmission(
	found: (submission: SpamhausListedSubmission) => boolean,
	options: FindSpamhausListedOptions,
): Promise<SpamhausListedSubmission | undefined> {
	return (await scanSpamhausListedSubmissions(found, options)).match;
}
