/**
 * Detection and retry-after parsing for transient LLM gateway rate limits and
 * adapter cooldowns (HTTP 429). Used so both website visits and browser-agent
 * provider portal runs defer cleanly via `jobWaitOf` instead of failing for good.
 */
import { MINUTE_MS } from "../util/date_time";

const MIN_LLM_RETRY_AFTER_MS = 5_000;
const DEFAULT_LLM_RETRY_AFTER_MS = MINUTE_MS;
const MAX_LLM_RETRY_AFTER_MS = 60 * MINUTE_MS;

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

function messageRetryAfterMs(message: string, nowMs: number): number | undefined {
	const retryIn = message.match(/\bretry in\s+(\d+(?:\.\d+)?)\s*s\b/i);
	if (retryIn) {
		const seconds = Number(retryIn[1]);
		if (Number.isFinite(seconds) && seconds > 0) return seconds * 1_000;
	}
	const until = message.match(/\buntil\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i);
	if (until) {
		const targetMs = Date.parse(until[1]!);
		if (Number.isFinite(targetMs) && targetMs > nowMs) return targetMs - nowMs;
	}
	return undefined;
}

const LLM_429_HINT = /\b(?:all adapters are in cooldown|rate[ -]?limit(?:ed)?|usage limit|too many requests|quota exceeded)\b/i;

/**
 * If `error` represents a transient LLM gateway rate limit or adapter cooldown
 * (HTTP 429), returns how long to wait before retrying (clamped to [5s, 60m]).
 * Returns `undefined` for all other errors.
 */
export function llmRateLimitRetryAfterMs(error: unknown, nowMs = Date.now()): number | undefined {
	if (error instanceof LlmRateLimitedError) return clampRetryAfterMs(error.retryAfterMs);
	if (!error) return undefined;

	const record = typeof error === "object" ? (error as { status?: unknown; headers?: unknown; message?: unknown; cause?: unknown }) : undefined;
	const message = typeof error === "string" ? error : typeof record?.message === "string" ? record.message : "";
	const is429Status = record?.status === 429;
	const is429Message = /\b(?:HTTP\s+)?429\b/i.test(message) && LLM_429_HINT.test(message);

	if (!is429Status && !is429Message) {
		return record?.cause ? llmRateLimitRetryAfterMs(record.cause, nowMs) : undefined;
	}

	const fromHeader = headerRetryAfterMs(record?.headers, nowMs);
	if (fromHeader !== undefined) return clampRetryAfterMs(fromHeader);
	const fromMessage = messageRetryAfterMs(message, nowMs);
	if (fromMessage !== undefined) return clampRetryAfterMs(fromMessage);
	return DEFAULT_LLM_RETRY_AFTER_MS;
}

export function isLlmRateLimited(error: unknown): boolean {
	return llmRateLimitRetryAfterMs(error) !== undefined;
}
