/**
 * Detection and retry-after parsing for transient LLM gateway rate limits,
 * adapter cooldowns (HTTP 429), and post-200 SSE stream capacity/auth blips.
 * Used so website visits, email analyses, and browser-agent provider portal
 * runs defer cleanly via `jobWaitOf` / backoff instead of failing for good.
 */
import { MINUTE_MS } from "../util/date_time";

const MIN_LLM_RETRY_AFTER_MS = 5_000;
const DEFAULT_LLM_RETRY_AFTER_MS = MINUTE_MS;
const MAX_LLM_RETRY_AFTER_MS = 60 * MINUTE_MS;

/** User-facing status info stored on a submission while it waits out an AI rate limit or cooldown. */
export const WAITING_FOR_AI_RATE_LIMIT_INFO = "Waiting for the AI service (rate limit).";

export class LlmRateLimitedError extends Error {
	readonly retryAfterMs: number;
	constructor(message: string, retryAfterMs = DEFAULT_LLM_RETRY_AFTER_MS) {
		super(message);
		this.name = "LlmRateLimitedError";
		this.retryAfterMs = clampRetryAfterMs(retryAfterMs);
	}
}

function clampRetryAfterMs(ms: number): number {
	if (!Number.isFinite(ms)) return DEFAULT_LLM_RETRY_AFTER_MS;
	return Math.max(MIN_LLM_RETRY_AFTER_MS, Math.min(MAX_LLM_RETRY_AFTER_MS, Math.ceil(ms)));
}

function headerRetryAfterMs(headers: unknown, nowMs: number): number | undefined {
	if (!headers || typeof headers !== "object") return undefined;
	const get = (name: string): string | null | undefined => {
		if ("get" in headers && typeof (headers as { get?: unknown }).get === "function") {
			return (headers as { get(n: string): string | null }).get(name);
		}
		const record = headers as Record<string, unknown>;
		const direct = record[name] ?? record[name.toLowerCase()];
		return typeof direct === "string" ? direct : undefined;
	};
	const msHeader = get("retry-after-ms");
	if (msHeader) {
		const parsed = Number(msHeader);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	const retryAfter = get("retry-after");
	if (!retryAfter) return undefined;
	const seconds = Number(retryAfter);
	if (Number.isFinite(seconds) && seconds > 0) return seconds * 1_000;
	const dateMs = Date.parse(retryAfter);
	if (Number.isFinite(dateMs) && dateMs > nowMs) return dateMs - nowMs;
	return undefined;
}

const ISO_TIMESTAMP_PATTERN = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})";
const RETRY_IN_RE = /\bretry in\s+(\d+(?:\.\d+)?)\s*s\b/gi;
const TIMESTAMP_DELAY_RE = new RegExp(`\\b(?:until|next reset at)\\s+(${ISO_TIMESTAMP_PATTERN})`, "gi");

/**
 * Parses every retry-after hint in a gateway/provider message (`retry in Ns`,
 * `until <ISO>`, `next reset at <ISO>`) and returns the longest future delay
 * so multi-hour outages sleep appropriately instead of hammering every 60s.
 */
function messageRetryAfterMs(message: string, nowMs: number): number | undefined {
	let maxDelayMs: number | undefined;
	const consider = (delayMs: number) => {
		if (!Number.isFinite(delayMs) || delayMs <= 0) return;
		maxDelayMs = maxDelayMs === undefined ? delayMs : Math.max(maxDelayMs, delayMs);
	};
	for (const match of message.matchAll(RETRY_IN_RE)) {
		consider(Number(match[1]) * 1_000);
	}
	for (const match of message.matchAll(TIMESTAMP_DELAY_RE)) {
		const targetMs = Date.parse(match[1]!);
		if (Number.isFinite(targetMs) && targetMs > nowMs) consider(targetMs - nowMs);
	}
	return maxDelayMs;
}

const LLM_429_HINT = /\b(?:all adapters are in cooldown|rate[ -]?limit(?:ed)?|usage limit|too many requests|quota exceeded|overloaded)\b/i;

/**
 * Unmistakable LLM SSE / gateway / Codex transient capacity or websocket auth
 * failures that arrive after HTTP 200 (with `status: undefined`) or as gateway
 * detail strings without an HTTP 429 prefix.
 */
export const CODEX_WEBSOCKET_401_RE = /\bcodex websocket rejected the request with http 401\b/i;

const LLM_SSE_TRANSIENT_MESSAGE = new RegExp(
	[
		"\\ball adapters are in cooldown\\b",
		"\\b(?:the )?usage limit has been reached\\b",
		"\\ball codex accounts have reached their usage limit\\b",
		"\\bour servers are currently overloaded\\b",
		"\\bcodex websocket rejected the request with http 401\\b",
		"\\banalysis stream failed:.*\\b(?:rate[ -]?limit(?:ed)?|usage limit|overloaded|too many requests|quota exceeded)\\b",
	].join("|"),
	"i",
);

const LLM_LIMIT_CODES = new Set([
	"overloaded",
	"overloaded_error",
	"rate_limit_error",
	"rate_limit_exceeded",
	"server_is_overloaded",
	"usage_limit_reached",
]);

function hasLlmLimitCode(record: Record<string, unknown> | undefined): boolean {
	if (!record) return false;
	for (const field of [record.code, record.type]) {
		if (typeof field === "string" && LLM_LIMIT_CODES.has(field.trim().toLowerCase())) return true;
	}
	return false;
}

function asStatusCode(value: unknown): number | undefined {
	const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
	return Number.isInteger(parsed) ? parsed : undefined;
}

const HTTP_4XX_MESSAGE_RE = /\bHTTP\s+(4\d\d)\b/gi;

function isPermanentClientStatusCode(status: number, message: string): boolean {
	if (status < 400 || status >= 500) return false;
	if (status === 408 || status === 409 || status === 429) return false;
	if (status === 401 && CODEX_WEBSOCKET_401_RE.test(message)) return false;
	return true;
}

function hasPermanentStatusInTree(error: unknown, seen: Set<unknown>): boolean {
	if (!error) return false;
	if (typeof error === "object") {
		if (seen.has(error)) return false;
		seen.add(error);
	}
	const record = typeof error === "object"
		? (error as Record<string, unknown> & { status?: unknown; statusCode?: unknown; message?: unknown; error?: unknown; cause?: unknown })
		: undefined;
	const message = typeof error === "string" ? error : typeof record?.message === "string" ? record.message : "";
	const status = asStatusCode(record?.status ?? record?.statusCode);
	if (status !== undefined && isPermanentClientStatusCode(status, message)) return true;
	for (const match of message.matchAll(HTTP_4XX_MESSAGE_RE)) {
		const parsed = Number(match[1]);
		if (isPermanentClientStatusCode(parsed, message)) return true;
	}
	if (record?.error && hasPermanentStatusInTree(record.error, seen)) return true;
	if (record?.cause && hasPermanentStatusInTree(record.cause, seen)) return true;
	return false;
}

/**
 * Whether `error` (or a nested `error` / `cause`) carries a permanent 4xx HTTP
 * client status (`400`, `403`, `404`, `422`, or non-Codex-websocket `401`).
 * Permanent client errors must never trigger retries or AI cooldown deferral
 * regardless of words like "usage limit" or "rate limit" in their text.
 */
export function hasPermanentClientHttpStatus(error: unknown): boolean {
	return hasPermanentStatusInTree(error, new Set());
}

function matchesRateLimit(error: unknown, seen: Set<unknown>): boolean {
	if (error instanceof LlmRateLimitedError) return true;
	if (!error) return false;
	if (typeof error === "object") {
		if (seen.has(error)) return false;
		seen.add(error);
	}
	const record = typeof error === "object"
		? (error as Record<string, unknown> & { status?: unknown; statusCode?: unknown; message?: unknown; error?: unknown; cause?: unknown })
		: undefined;
	const message = typeof error === "string" ? error : typeof record?.message === "string" ? record.message : "";
	const status = asStatusCode(record?.status ?? record?.statusCode);
	const is429Status = status === 429;
	const is429Message = /\b(?:HTTP\s+)?429\b/i.test(message) && LLM_429_HINT.test(message);
	const isTransientSseOrGateway = LLM_SSE_TRANSIENT_MESSAGE.test(message) || hasLlmLimitCode(record);
	if (is429Status || is429Message || isTransientSseOrGateway) return true;
	if (record?.error && matchesRateLimit(record.error, seen)) return true;
	if (record?.cause && matchesRateLimit(record.cause, seen)) return true;
	return false;
}

function explicitRetryAfterMs(error: unknown, nowMs: number, seen: Set<unknown>): number | undefined {
	if (error instanceof LlmRateLimitedError) return error.retryAfterMs;
	if (!error) return undefined;
	if (typeof error === "object") {
		if (seen.has(error)) return undefined;
		seen.add(error);
	}
	const record = typeof error === "object"
		? (error as Record<string, unknown> & { headers?: unknown; message?: unknown; error?: unknown; cause?: unknown })
		: undefined;
	const message = typeof error === "string" ? error : typeof record?.message === "string" ? record.message : "";
	const candidates = [
		headerRetryAfterMs(record?.headers, nowMs),
		messageRetryAfterMs(message, nowMs),
		record?.error ? explicitRetryAfterMs(record.error, nowMs, seen) : undefined,
		record?.cause ? explicitRetryAfterMs(record.cause, nowMs, seen) : undefined,
	].filter((value): value is number => value !== undefined);
	return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

/**
 * If `error` represents a transient LLM gateway rate limit, adapter cooldown
 * (HTTP 429), or post-200 SSE usage-limit / overloaded / Codex websocket 401
 * failure, returns how long to wait before retrying (clamped to [5s, 60m]).
 * Returns `undefined` for permanent 4xx errors and all other errors.
 */
export function llmRateLimitRetryAfterMs(error: unknown, nowMs = Date.now()): number | undefined {
	if (error instanceof LlmRateLimitedError) return clampRetryAfterMs(error.retryAfterMs);
	if (hasPermanentClientHttpStatus(error)) return undefined;
	if (!matchesRateLimit(error, new Set())) return undefined;
	const explicit = explicitRetryAfterMs(error, nowMs, new Set());
	return clampRetryAfterMs(explicit ?? DEFAULT_LLM_RETRY_AFTER_MS);
}

export function isLlmRateLimited(error: unknown): boolean {
	return llmRateLimitRetryAfterMs(error) !== undefined;
}
