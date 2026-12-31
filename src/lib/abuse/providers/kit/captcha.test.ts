import { afterEach, describe, expect, test } from "bun:test";

import { retryDelayMs, MAX_RETRIES } from "../../worker/retry";
import { ProviderSubmissionNotSentError } from "../submission_contracts";
import { captchaRefusal, CAPTCHA_RETRY_MS, recaptchaTokenProbe } from "./captcha";

describe("recaptchaTokenProbe (runs in the page)", () => {
	const scoped = globalThis as unknown as Record<string, unknown>;
	const saved = scoped.window;
	afterEach(() => { scoped.window = saved; });
	const script = (executed: unknown[], token: string) => ({ ready: (callback: () => void) => callback(), execute: async (...args: unknown[]) => { executed.push(args); return token; } });

	test("waits for the page's script, then executes with the site key and action", async () => {
		const executed: unknown[] = [];
		const page: Record<string, unknown> = {};
		scoped.window = page;
		setTimeout(() => { page.grecaptcha = script(executed, "TOKEN"); }, 300);
		expect(await recaptchaTokenProbe({ siteKey: "K", action: "a", timeoutMs: 5_000 })).toBe("TOKEN");
		expect(executed).toEqual([["K", { action: "a" }]]);
	});

	test("Enterprise asks grecaptcha.enterprise, never the classic API beside it, and waits until it loads", async () => {
		const classic: unknown[] = [];
		const enterprise: unknown[] = [];
		const grecaptcha: Record<string, unknown> = script(classic, "CLASSIC");
		scoped.window = { grecaptcha };
		setTimeout(() => { grecaptcha.enterprise = script(enterprise, "ENTERPRISE"); }, 300);
		expect(await recaptchaTokenProbe({ siteKey: "K", action: "submit_report", timeoutMs: 5_000, enterprise: true })).toBe("ENTERPRISE");
		expect(enterprise).toEqual([["K", { action: "submit_report" }]]);
		expect(classic).toEqual([]);
	});

	test("a script that never loads, and an execute that rejects or hangs, fail", async () => {
		scoped.window = {};
		await expect(recaptchaTokenProbe({ siteKey: "K", action: "a", timeoutMs: 400 })).rejects.toThrow("grecaptcha did not load");
		scoped.window = { grecaptcha: script([], "CLASSIC") };
		await expect(recaptchaTokenProbe({ siteKey: "K", action: "a", timeoutMs: 400, enterprise: true })).rejects.toThrow("grecaptcha.enterprise did not load");
		scoped.window = { grecaptcha: { ready: (callback: () => void) => callback(), execute: async () => { throw new Error("invalid site key"); } } };
		await expect(recaptchaTokenProbe({ siteKey: "K", action: "a", timeoutMs: 2_000 })).rejects.toThrow("invalid site key");
		scoped.window = { grecaptcha: { enterprise: { ready: (callback: () => void) => callback(), execute: async () => { throw "browser-error"; } } } };
		await expect(recaptchaTokenProbe({ siteKey: "K", action: "a", timeoutMs: 2_000, enterprise: true })).rejects.toThrow("browser-error");
		scoped.window = { grecaptcha: { ready: () => undefined, execute: async () => "never" } };
		await expect(recaptchaTokenProbe({ siteKey: "K", action: "a", timeoutMs: 1_000 })).rejects.toThrow("timed out");
	});
});

describe("a form whose bot check refuses our browser", () => {
	test("filed nothing: the job tries the same report again, no sooner than two minutes later", () => {
		const refusal = captchaRefusal("GoDaddy", "Captcha verification failed. Please try again.");
		expect(refusal).toBeInstanceOf(ProviderSubmissionNotSentError);
		expect(refusal.message).toBe("GoDaddy's captcha check refused our browser, so nothing was filed: Captcha verification failed. Please try again.");
		expect(Array.from({ length: MAX_RETRIES }, (_, count) => retryDelayMs(refusal, count))).toEqual([...Array.from({ length: MAX_RETRIES - 1 }, () => CAPTCHA_RETRY_MS), 128_000]);
	});

	test("a report that never left for another reason keeps the job's own backoff", () => {
		expect(retryDelayMs(new ProviderSubmissionNotSentError("The form sent no request."), 0)).toBe(1_000);
	});
});
