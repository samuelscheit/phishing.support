import { sleep } from "../util/sleep";
import { fetchAs, type FetchLike } from "../http/fetch";
import { serviceUserAgent } from "./service_identity";

/**
 * Bounded fetch primitives for evidence collection.  A failed third-party
 * service must never hold an analysis worker indefinitely: every attempt has
 * a real deadline (including body reads) and transient failures are retried a
 * finite number of times. Every client here is a service API meant for
 * programs (RDAP, RIPEstat, urlscan, Netcraft, …), so requests carry the
 * service's own User-Agent.
 */

/** All evidence clients use absolute string URLs, which keeps test adapters small and deterministic. */
export type BoundedRequestOptions = {
	fetch?: FetchLike;
	timeoutMs?: number;
	attempts?: number;
	retryDelayMs?: number;
	maxResponseBytes?: number;
};

export type RetryWithTimeoutOptions = Pick<BoundedRequestOptions, "timeoutMs" | "attempts" | "retryDelayMs"> & {
	label: string;
	shouldRetry?: (error: unknown) => boolean;
};

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_ATTEMPTS = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export class RequestTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RequestTimeoutError";
	}
}

export class RequestStatusError extends Error {
	constructor(
		readonly status: number,
		readonly url: string,
		/** When the server said it can be asked again (`Retry-After`, urlscan's `X-Rate-Limit-Reset-After`). */
		readonly retryAfterMs?: number,
	) {
		super(`Request to ${new URL(url).hostname} failed with HTTP ${status}.`);
		this.name = "RequestStatusError";
	}
}

/** How long a refusing server asks to be left alone, in milliseconds, when it says so. */
export function retryAfterMs(headers: Headers): number | undefined {
	for (const name of ["retry-after", "x-rate-limit-reset-after"]) {
		const value = headers.get(name)?.trim();
		if (!value) continue;
		const seconds = Number(value);
		if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
		const at = Date.parse(value);
		if (Number.isFinite(at)) return Math.max(0, at - Date.now());
	}
	return undefined;
}

function positiveInteger(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function settings(options: BoundedRequestOptions) {
	return {
		timeoutMs: positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS),
		attempts: positiveInteger(options.attempts, DEFAULT_ATTEMPTS),
		retryDelayMs: Math.max(0, Number.isFinite(options.retryDelayMs) ? Math.floor(options.retryDelayMs!) : DEFAULT_RETRY_DELAY_MS),
		maxResponseBytes: positiveInteger(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES),
	};
}

function isRetryable(error: unknown): boolean {
	if (!(error instanceof RequestStatusError)) return true;
	return error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500;
}

async function withAttemptDeadline<T>(
	operation: (signal: AbortSignal) => Promise<T>,
	timeoutMs: number,
	label: string,
): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new RequestTimeoutError(`${label} timed out after ${timeoutMs}ms.`));
		}, timeoutMs);
	});

	try {
		// The race is intentional.  Test doubles and some broken HTTP clients can
		// ignore AbortSignal; waiting for them anyway would recreate the stuck-job
		// failure this module prevents.
		return await Promise.race([operation(controller.signal), timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function readResponseBody(response: Response, maxBytes: number): Promise<Buffer> {
	const lengthHeader = Number(response.headers.get("content-length"));
	if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
		void response.body?.cancel().catch(() => undefined);
		throw new Error("Response exceeded its size limit.");
	}
	if (!response.body) return Buffer.alloc(0);

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let byteLength = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			byteLength += value.byteLength;
			if (byteLength > maxBytes) {
				void reader.cancel().catch(() => undefined);
				throw new Error("Response exceeded its size limit.");
			}
			// Copy each chunk via new Uint8Array(value) (not .slice(), which aliases Node/Bun Buffers) so streams reusing a backing buffer cannot overwrite earlier bytes.
			chunks.push(new Uint8Array(value));
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, byteLength);
}

/**
 * Fetch a body with a deadline that covers connection and streaming body
 * consumption, then decode it. `404` is represented as `undefined`; callers
 * can use it for RDAP's normal not-found response without treating it as an
 * outage.
 */
async function fetchDecoded<T>(url: string, init: RequestInit, options: BoundedRequestOptions, decode: (body: Buffer) => T): Promise<T | undefined> {
	const config = settings(options);
	const fetchImplementation = fetchAs(serviceUserAgent, options.fetch);
	let lastError: unknown;

	for (let attempt = 1; attempt <= config.attempts; attempt++) {
		try {
			return await withAttemptDeadline(async (signal) => {
				// The caller's own signal (a whole check's deadline) ends the attempt too.
				const response = await fetchImplementation(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
				if (response.status === 404) {
					void response.body?.cancel().catch(() => undefined);
					return undefined;
				}
				if (!response.ok) {
					void response.body?.cancel().catch(() => undefined);
					throw new RequestStatusError(response.status, url, retryAfterMs(response.headers));
				}
				return decode(await readResponseBody(response, config.maxResponseBytes));
			}, config.timeoutMs, `Request to ${new URL(url).hostname}`);
		} catch (error) {
			lastError = error;
			if (attempt === config.attempts || !isRetryable(error)) break;
			if (config.retryDelayMs > 0) await sleep(config.retryDelayMs);
		}
	}

	throw lastError instanceof Error ? lastError : new Error(`Request to ${new URL(url).hostname} failed.`);
}

/** Fetch a JSON endpoint within the bounds of `fetchDecoded`. */
export async function fetchJson<T>(url: string, init: RequestInit, options: BoundedRequestOptions = {}): Promise<T | undefined> {
	return fetchDecoded(url, init, options, (body) => {
		try {
			return JSON.parse(body.toString("utf8")) as T;
		} catch {
			throw new Error(`Response from ${new URL(url).hostname} was not valid JSON.`);
		}
	});
}

/** Fetch a UTF-8 text document within the bounds of `fetchDecoded`. */
export async function fetchText(url: string, init: RequestInit, options: BoundedRequestOptions = {}): Promise<string | undefined> {
	return fetchDecoded(url, init, options, (body) => body.toString("utf8"));
}

/** Bound arbitrary asynchronous work whose implementation can ignore cancellation. */
export function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
	return withAttemptDeadline(async () => operation(), timeoutMs, label);
}

/** Retry bounded non-fetch work such as the Node DNS resolver. */
export async function retryWithTimeout<T>(operation: () => Promise<T>, options: RetryWithTimeoutOptions): Promise<T> {
	const config = settings(options);
	let lastError: unknown;
	for (let attempt = 1; attempt <= config.attempts; attempt++) {
		try {
			return await withTimeout(operation, config.timeoutMs, options.label);
		} catch (error) {
			lastError = error;
			if (attempt === config.attempts || options.shouldRetry?.(error) === false) break;
			if (config.retryDelayMs > 0) await sleep(config.retryDelayMs);
		}
	}
	throw lastError instanceof Error ? lastError : new Error(`${options.label} failed.`);
}
