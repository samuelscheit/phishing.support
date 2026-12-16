import { describe, expect, test } from "bun:test";

import { isLlmRateLimited, LlmRateLimitedError, llmRateLimitRetryAfterMs } from "./rate_limit";

describe("llmRateLimitRetryAfterMs", () => {
	const NOW = Date.parse("2026-12-15T15:16:10.000Z");

	test("recognizes gateway adapter cooldown 429 messages and parses retry-in seconds", () => {
		const msg = 'failed: Error: HTTP 429: {"detail":"all adapters are in cooldown for alias \'gpt-5.5\'; retry in 60s: codex until 2026-12-15T15:17:09.930979Z: All Codex accounts have reached their usage limit; next reset at 2026-12-16T06:07:08Z"}';
		expect(llmRateLimitRetryAfterMs(msg, NOW)).toBe(60_000);
		expect(llmRateLimitRetryAfterMs(new Error(msg), NOW)).toBe(60_000);
		expect(isLlmRateLimited(msg)).toBeTrue();
	});

	test("parses ISO `until` timestamps when `retry in Ns` is absent", () => {
		const msg = '429 {"detail":"all adapters are in cooldown: codex until 2026-12-15T15:21:10.000Z"}';
		expect(llmRateLimitRetryAfterMs(msg, NOW)).toBe(5 * 60_000);
	});

	test("recognizes OpenAI SDK 429 errors and respects Retry-After headers", () => {
		const error = Object.assign(new Error("429 Too Many Requests"), {
			status: 429,
			headers: new Headers({ "retry-after": "120" }),
		});
		expect(llmRateLimitRetryAfterMs(error, NOW)).toBe(120_000);
		expect(isLlmRateLimited(error)).toBeTrue();
	});

	test("clamps LlmRateLimitedError wait duration and ignores non-rate-limit errors", () => {
		expect(llmRateLimitRetryAfterMs(new LlmRateLimitedError("cooldown", 1_000), NOW)).toBe(5_000);
		expect(llmRateLimitRetryAfterMs(new LlmRateLimitedError("cooldown", 5 * 3_600_000), NOW)).toBe(3_600_000);
		expect(llmRateLimitRetryAfterMs(new Error("HTTP 500: internal server error"), NOW)).toBeUndefined();
		expect(llmRateLimitRetryAfterMs(new Error("HTTP 429: Cloudflare rejected submission"), NOW)).toBeUndefined();
	});
});
