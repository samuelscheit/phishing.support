import { describe, expect, test } from "bun:test";

import { isLlmRateLimited, LlmRateLimitedError, llmRateLimitRetryAfterMs } from "./rate_limit";

describe("llmRateLimitRetryAfterMs", () => {
	const NOW = Date.parse("2026-12-15T15:16:10.000Z");

	test("recognizes gateway adapter cooldown 429 messages and takes the max future delay across retry-in, until, and next-reset-at", () => {
		const multiHour = 'failed: Error: HTTP 429: {"detail":"all adapters are in cooldown for alias \'gpt-5.5\'; retry in 60s: codex until 2026-12-15T15:17:09.930979Z: All Codex accounts have reached their usage limit; next reset at 2026-12-16T06:07:08Z"}';
		// next reset at is ~15h out -> clamped to 60m instead of waking every 60s.
		expect(llmRateLimitRetryAfterMs(multiHour, NOW)).toBe(60 * 60_000);
		expect(llmRateLimitRetryAfterMs(new Error(multiHour), NOW)).toBe(60 * 60_000);
		expect(isLlmRateLimited(multiHour)).toBeTrue();

		// Shorter future reset (20m) beats `retry in 60s` and `until` (+5m).
		const twentyMin = 'HTTP 429: all adapters are in cooldown; retry in 60s: codex until 2026-12-15T15:21:10.000Z; next reset at 2026-12-15T15:36:10.000Z';
		expect(llmRateLimitRetryAfterMs(twentyMin, NOW)).toBe(20 * 60_000);

		// When `until` / `next reset at` are absent or in the past, `retry in Ns` wins.
		const retryOnly = 'HTTP 429: {"detail":"all adapters are in cooldown; retry in 90s"}';
		expect(llmRateLimitRetryAfterMs(retryOnly, NOW)).toBe(90_000);
		const pastReset = 'HTTP 429: all adapters are in cooldown; retry in 60s; next reset at 2026-12-15T15:00:00Z';
		expect(llmRateLimitRetryAfterMs(pastReset, NOW)).toBe(60_000);
	});

	test("parses ISO `until` timestamps when `retry in Ns` is absent", () => {
		const msg = '429 {"detail":"all adapters are in cooldown: codex until 2026-12-15T15:21:10.000Z"}';
		expect(llmRateLimitRetryAfterMs(msg, NOW)).toBe(5 * 60_000);
	});

	test("recognizes OpenAI SDK 429 errors and takes max of Retry-After headers and message timestamps", () => {
		const error = Object.assign(new Error("429 Too Many Requests"), {
			status: 429,
			headers: new Headers({ "retry-after": "120" }),
		});
		expect(llmRateLimitRetryAfterMs(error, NOW)).toBe(120_000);
		expect(isLlmRateLimited(error)).toBeTrue();

		const longerMessage = Object.assign(
			new Error("429 all adapters are in cooldown; retry in 60s; next reset at 2026-12-15T15:46:10.000Z"),
			{ status: 429, headers: new Headers({ "retry-after": "60" }) },
		);
		expect(llmRateLimitRetryAfterMs(longerMessage, NOW)).toBe(30 * 60_000);
	});

	test("recognizes post-200 SSE usage-limit, overloaded, rate-limit, and Codex websocket 401 errors without HTTP 429 status", () => {
		const sseUsageLimit = Object.assign(new Error("Analysis stream failed: The usage limit has been reached"), { status: undefined });
		const sseOverloaded = Object.assign(new Error("Analysis stream failed: Our servers are currently overloaded. Please try again later."), { status: undefined });
		const sseRateLimit = Object.assign(new Error("Analysis stream failed: Rate limit reached for gpt-5.5"), { status: undefined });
		const codexWs401 = Object.assign(new Error("Codex websocket rejected the request with HTTP 401"), { status: undefined });
		const wrappedCodexWs401 = new Error("Analysis stream failed: Codex websocket rejected the request with HTTP 401", { cause: codexWs401 });
		const sdkCodeOnly = Object.assign(new Error("stream aborted"), { status: undefined, error: { code: "rate_limit_exceeded" } });

		for (const error of [sseUsageLimit, sseOverloaded, sseRateLimit, codexWs401, wrappedCodexWs401, sdkCodeOnly]) {
			expect(llmRateLimitRetryAfterMs(error, NOW)).toBe(60_000);
			expect(isLlmRateLimited(error)).toBeTrue();
		}
	});

	test("clamps LlmRateLimitedError wait duration and ignores non-rate-limit errors", () => {
		expect(llmRateLimitRetryAfterMs(new LlmRateLimitedError("cooldown", 1_000), NOW)).toBe(5_000);
		expect(llmRateLimitRetryAfterMs(new LlmRateLimitedError("cooldown", 5 * 3_600_000), NOW)).toBe(3_600_000);
		expect(llmRateLimitRetryAfterMs(new Error("HTTP 500: internal server error"), NOW)).toBeUndefined();
		expect(llmRateLimitRetryAfterMs(new Error("HTTP 429: Cloudflare rejected submission"), NOW)).toBeUndefined();
		expect(llmRateLimitRetryAfterMs(Object.assign(new Error("Invalid API key"), { status: 401, code: "invalid_api_key" }), NOW)).toBeUndefined();
	});

	test("never classifies permanent HTTP 4xx errors as rate-limited even when their message mentions usage or rate limits", () => {
		const permanent400 = Object.assign(new Error("The usage limit has been reached"), { status: 400 });
		const message400 = new Error("Analysis stream failed: HTTP 400 Invalid input: rate limit");
		const wrapped400 = new Error("Analysis stream failed: The usage limit has been reached", { cause: permanent400 });
		const permanent401 = Object.assign(new Error("Rate limit reached"), { status: 401 });
		const permanent403 = Object.assign(new Error("Our servers are currently overloaded"), { status: 403 });
		const permanent403CodexText = Object.assign(new Error("Codex websocket rejected the request with HTTP 401"), { status: 403 });
		const permanent404 = Object.assign(new Error("all adapters are in cooldown"), { status: 404 });
		const permanent422 = Object.assign(new Error("usage limit reached"), { status: 422 });

		for (const error of [permanent400, message400, wrapped400, permanent401, permanent403, permanent403CodexText, permanent404, permanent422]) {
			expect(llmRateLimitRetryAfterMs(error, NOW)).toBeUndefined();
			expect(isLlmRateLimited(error)).toBeFalse();
		}

		// Exact transient Codex websocket 401 still enters cooldown even with status 401.
		const codexWs401 = Object.assign(new Error("Codex websocket rejected the request with HTTP 401"), { status: 401 });
		expect(llmRateLimitRetryAfterMs(codexWs401, NOW)).toBe(60_000);
	});

	test("preserves nested error.error cooldown hints when outer { status: 429 } matches and does not inflate shorter explicit hints via cause defaults", () => {
		const nestedErrorHint = Object.assign(new Error("429 Too Many Requests"), {
			status: 429,
			error: {
				code: "rate_limit_exceeded",
				message: "All Codex accounts have reached their usage limit; next reset at 2026-12-15T15:46:10.000Z",
			},
		});
		expect(llmRateLimitRetryAfterMs(nestedErrorHint, NOW)).toBe(30 * 60_000);

		const nestedRetryIn = Object.assign(new Error("429 Too Many Requests"), {
			status: 429,
			error: { code: "rate_limit_exceeded", message: "retry in 900s" },
		});
		expect(llmRateLimitRetryAfterMs(nestedRetryIn, NOW)).toBe(900_000);

		const shortExplicitWithBareCause = Object.assign(new Error("HTTP 429: retry in 10s"), {
			status: 429,
			cause: Object.assign(new Error("429"), { status: 429 }),
		});
		expect(llmRateLimitRetryAfterMs(shortExplicitWithBareCause, NOW)).toBe(10_000);
	});
});
