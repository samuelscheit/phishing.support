import type { CaptchaKind } from "../../../browser/captcha_state";
import type { FabricEgress } from "../../../browser/fabric";
import { MINUTE_MS } from "../../../util/date_time";
import { ProviderSubmissionNotSentError } from "../submission_contracts";
import { openBrowserForm, type BrowserFormDependencies } from "./browser_form";

/**
 * How long after a refused bot check the report is tried again, at least. A
 * score (reCAPTCHA v3, Enterprise) differs from browser to browser: of five
 * opened in a row on 2026-12-31 from the same residential address, GoDaddy
 * refused the second and accepted the one 20 s later. The forms also limit
 * requests per minute.
 */
export const CAPTCHA_RETRY_MS = 2 * MINUTE_MS;

/**
 * A form's server refused the captcha the report carried, or its solver did
 * not pass it: the check comes before the report is read, so nothing was
 * filed, and the job tries again with a new browser and a new token.
 */
export function captchaRefusal(provider: string, detail: string): ProviderSubmissionNotSentError {
	return new ProviderSubmissionNotSentError(`${provider}'s captcha check refused our browser, so nothing was filed: ${detail}`, CAPTCHA_RETRY_MS);
}

export type CaptchaTokenPage = {
	/** The provider's name, for errors. */
	provider: string;
	/** Names the Fabric session. */
	operation: string;
	/** The provider's own form page, which renders the widget. */
	url: string;
	/** Present once the page has rendered past any Cloudflare check. */
	formSelector: string;
	kind: CaptchaKind;
	/** See `BrowserFormOptions.egress`. */
	egress?: FabricEgress;
	widgetSelector?: string;
	timeoutMs?: number;
};

/**
 * A token for a provider that files over plain HTTP but gates a step on a
 * reCAPTCHA or Turnstile widget: open the provider's form page in a Fabric
 * Chrome, let the browser's solver pass the widget,
 * read the token from its response field and release the browser. It files
 * nothing, so it runs in a preflight before the durable marker; the browser
 * is released on every path. A reCAPTCHA token lives about two minutes, so
 * the request that carries it must follow at once.
 */
export async function captchaTokenFromPage(page: CaptchaTokenPage, signal: AbortSignal | undefined, dependencies: BrowserFormDependencies = {}): Promise<string> {
	const session = await openBrowserForm({ provider: page.provider, operation: page.operation, url: page.url, formSelector: page.formSelector, ...(page.egress ? { egress: page.egress } : {}), ...(signal ? { signal } : {}) }, dependencies);
	try {
		return await session.waitForCaptchaToken(page.kind, {
			...(page.widgetSelector ? { widgetSelector: page.widgetSelector } : {}),
			...(page.timeoutMs ? { timeoutMs: page.timeoutMs } : {}),
		});
	} finally {
		await session.close();
	}
}

/**
 * Runs inside a provider's page: waits for the page's own invisible
 * reCAPTCHA v3 script (`grecaptcha`, or `grecaptcha.enterprise` for
 * reCAPTCHA Enterprise), then asks it for a token of the form's action. It
 * must run in the page's world, where the script's global is. No closures;
 * one serializable argument. A v3 token lives two minutes: take it last.
 */
export async function recaptchaTokenProbe(argument: { siteKey: string; action: string; timeoutMs: number; enterprise?: boolean }): Promise<string> {
	type Grecaptcha = { ready(callback: () => void): void; execute(siteKey: string, options: { action: string }): Promise<string> };
	const deadline = Date.now() + argument.timeoutMs;
	const scoped = window as unknown as { grecaptcha?: Grecaptcha & { enterprise?: Grecaptcha } };
	const loaded = () => argument.enterprise ? scoped.grecaptcha?.enterprise : scoped.grecaptcha;
	while (!loaded()?.execute) {
		if (Date.now() >= deadline) throw new Error(`grecaptcha${argument.enterprise ? ".enterprise" : ""} did not load`);
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	const grecaptcha = loaded()!;
	return await new Promise<string>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("grecaptcha.execute timed out")), Math.max(1_000, deadline - Date.now()));
		grecaptcha.ready(() => {
			grecaptcha.execute(argument.siteKey, { action: argument.action }).then(
				(token) => { clearTimeout(timer); resolve(token); },
				(error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))); },
			);
		});
	});
}
