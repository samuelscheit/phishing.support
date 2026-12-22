import type { Page } from "rebrowser-puppeteer-core";

import { getBrowser } from "../../../browser";
import { errorSummary } from "../../../util/error_text";
import { sleep } from "../../../util/sleep";
import { formPage } from "../kit/form_page";
import { ProviderSubmissionRetryLaterError } from "../submission_contracts";
import { X_DSA_PROVIDER } from "./definition";
import type { XDsaReport } from "./payload";

/** Structured outcome read from X's DSA form after pressing "Submit". */
export type XDsaSubmitOutcome = {
	confirmed: boolean;
	toasts: string[];
	refusedFields: string[];
	mainText: string;
};

/** A browser on X's DSA notice form, driven one step at a time. */
export type XDsaSession = {
	/** Open the form and have X mail its code to `email`. */
	requestCode(email: string): Promise<void>;
	/** Verify the code and fill every field of the notice, up to "Submit". */
	fill(code: string, report: XDsaReport): Promise<void>;
	/** Press "Submit"; resolves with the structured outcome the form then shows. */
	submit(): Promise<XDsaSubmitOutcome>;
	close(): Promise<void>;
};

export type XDsaSessionOptions = {
	reportUrl?: string;
	signal?: AbortSignal;
	gotoRetryDelayMs?: number;
	sendCodeReactionMs?: number;
	codeResponseTimeoutMs?: number;
	declarationAttemptTimeoutMs?: number;
	submitTimeoutMs?: number;
};

const FIELD = {
	email: 'input[name="f-email@Form_Email__c"]',
	code: 'input[autocomplete="one-time-code"]',
	name: 'input[name="f-name@name"]',
	account: 'input[name="f-reported-screen-name@Reported_Screen_Name__c"]',
	content: 'textarea[name="f-reported-content@DSA_Report_reported_content__c"]',
	country: 'button[id$="f-countries@DSA_Report_Countries__c"]',
	reason: 'button[id$="f-reason@DSA_Report_reported_reason__c"]',
	details: 'textarea[name="f-details@DSA_Report_details__c"]',
} as const;

/**
 * The form's answers to "Send Code" that sent none: its challenge failed
 * ("We couldn’t send a code to that email address"), or X refused another
 * code so soon ("Something went wrong. Please try again later.").
 */
const CODE_NOT_SENT = /couldn['’]t send a code|Something went wrong/i;

/** Transient proxy/tunnel errors from the residential exit before the form even loads. */
const TUNNEL_ERROR = /\bERR_(?:TUNNEL|PROXY|SOCKS)_CONNECTION_FAILED\b/i;

/**
 * How long a refused code request or unreachable residential tunnel waits: X's
 * limit on codes for one address (production 2026-12-11: about nine requests
 * in two hours, then only "Something went wrong") lifts after hours; a failed
 * challenge or brief tunnel outage may pass sooner.
 */
const CODE_LIMIT_WAIT_MS = 2 * 60 * 60_000;
const CHALLENGE_WAIT_MS = 30 * 60_000;
const TUNNEL_WAIT_MS = 5 * 60_000;
const GOTO_RETRY_DELAY_MS = 2_000;

/** Progress/loading alert text that must never short-circuit submit waits or count as a failure. */
const PROGRESS_TOAST_SOURCE = "^(?:please wait|submitting|sending|processing|loading|verifying|working|one moment)\\b";
const NON_PROGRESS_HINT_SOURCE = "\\b(?:error|fail(?:ed)?|wrong|invalid|limit|unable|cannot|couldn['’]t|denied|refused|rejected|try again|too many|blocked|suspended)\\b";

/**
 * Runs in the page: collect visible, deduplicated, non-progress alert/toast
 * texts (`[data-sonner-toast]`, `[role="alert"]`) excluding any text that was
 * already visible before Submit. No closures.
 */
function readVisibleSubmitAlerts(argument: {
	preExisting: string[];
	progressSource: string;
	nonProgressSource: string;
}): string[] {
	const collapse = (raw: string | null | undefined) => (raw ?? "").replace(/\s+/g, " ").trim();
	const progressPattern = new RegExp(argument.progressSource, "i");
	const nonProgressPattern = new RegExp(argument.nonProgressSource, "i");
	const preExisting = new Set(argument.preExisting);
	const isVisible = (element: Element): boolean => {
		const htmlEl = element as HTMLElement;
		if (htmlEl.hidden || htmlEl.getAttribute("aria-hidden") === "true") return false;
		if (htmlEl.closest?.('[hidden], [aria-hidden="true"]')) return false;
		if (typeof getComputedStyle === "function") {
			for (let current: Element | null = htmlEl; current && current !== document.documentElement; current = current.parentElement) {
				const style = getComputedStyle(current);
				if (
					style.display === "none"
					|| style.visibility === "hidden"
					|| style.visibility === "collapse"
					|| Number(style.opacity) === 0
					|| style.clip === "rect(0px, 0px, 0px, 0px)"
					|| style.clipPath === "inset(50%)"
				) return false;
			}
		}
		const ownDisplay = typeof getComputedStyle === "function" ? getComputedStyle(htmlEl).display : "";
		if (ownDisplay !== "contents" && typeof htmlEl.getBoundingClientRect === "function") {
			const box = htmlEl.getBoundingClientRect();
			if (box.width <= 0 || box.height <= 0) return false;
			if (box.width <= 1 && box.height <= 1 && typeof getComputedStyle === "function") {
				const overflow = getComputedStyle(htmlEl).overflow;
				if (overflow === "hidden" || overflow === "clip") return false;
			}
		}
		return true;
	};
	const visibleText = (root: Element): string => {
		if (typeof root.childNodes === "object" && root.childNodes !== null && typeof root.childNodes.length === "number" && root.childNodes.length > 0) {
			const chunks: string[] = [];
			const walk = (node: Node): void => {
				if (node.nodeType === 3) {
					if (node.nodeValue) chunks.push(node.nodeValue);
					return;
				}
				if (node.nodeType === 1) {
					const childEl = node as Element;
					const tag = childEl.tagName?.toUpperCase();
					if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEMPLATE" || tag === "NOSCRIPT" || tag === "SVG") return;
					if (tag === "BR") {
						chunks.push(" ");
						return;
					}
					if (!isVisible(childEl)) return;
					const display = typeof getComputedStyle === "function" ? getComputedStyle(childEl).display : "";
					const isBlock = Boolean(display && display !== "inline" && display !== "contents");
					if (isBlock && chunks.length > 0) chunks.push(" ");
					for (const grand of childEl.childNodes) walk(grand);
					if (isBlock && chunks.length > 0) chunks.push(" ");
				}
			};
			for (const child of root.childNodes) walk(child);
			return collapse(chunks.join(""));
		}
		const htmlEl = root as HTMLElement;
		return collapse(typeof htmlEl.innerText === "string" ? htmlEl.innerText : root.textContent);
	};
	const results: string[] = [];
	const seen = new Set<string>();
	for (const element of document.querySelectorAll('[data-sonner-toast], [role="alert"]')) {
		if (element.parentElement?.closest('[data-sonner-toast], [role="alert"]')) continue;
		if (!isVisible(element)) continue;
		const text = visibleText(element);
		if (!text || preExisting.has(text) || seen.has(text)) continue;
		if (progressPattern.test(text) && !nonProgressPattern.test(text)) continue;
		seen.add(text);
		results.push(text);
	}
	return results;
}

/** Runs in the page: whether a dropdown's popup lists `option` visibly. No closures. */
function optionShown(option: string): boolean {
	return [...document.querySelectorAll<HTMLElement>("[role=option]")].some((element) => {
		const box = element.getBoundingClientRect();
		return box.width > 0 && box.height > 0 && element.innerText.trim() === option;
	});
}

/** Runs in the page: whether no dropdown popup is open any more. No closures. */
function popupClosed(): boolean {
	return ![...document.querySelectorAll<HTMLElement>("[role=option]")].some((element) => {
		const box = element.getBoundingClientRect();
		return box.width > 0 && box.height > 0;
	});
}

/** Runs in the page: whether a visible, enabled button with caption `label` is present. No closures. */
function enabledButtonShown(label: string): boolean {
	return [...document.querySelectorAll<HTMLButtonElement>("button")].some((button) => {
		const box = button.getBoundingClientRect();
		return box.width > 0
			&& box.height > 0
			&& button.innerText.trim() === label
			&& !button.disabled
			&& button.getAttribute("aria-disabled") !== "true";
	});
}

/** Runs in the page: whether the marked good-faith declaration checkbox is checked. No closures. */
function declarationChecked(): boolean {
	const element = document.querySelector<HTMLElement>("[data-ps-declaration]");
	if (!element) return false;
	return element.getAttribute("aria-checked") === "true"
		|| element.hasAttribute("data-checked")
		|| (element instanceof HTMLInputElement && element.checked)
		|| Boolean(element.querySelector("input[type=checkbox]:checked"));
}

/**
 * Navigate to X's DSA form over the residential egress. A transient tunnel
 * blip is retried once; if the residential tunnel remains unreachable, defer
 * cleanly without spending job retries.
 */
async function gotoWithTunnelRetry(page: Page, url: string, options: XDsaSessionOptions): Promise<void> {
	const delayMs = options.gotoRetryDelayMs ?? GOTO_RETRY_DELAY_MS;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			await page.goto(url, { waitUntil: "networkidle2", timeout: 60_000 });
			return;
		} catch (error) {
			if (!TUNNEL_ERROR.test(errorSummary(error))) throw error;
			if (attempt === 0) {
				await sleep(delayMs, options.signal);
				continue;
			}
			throw new ProviderSubmissionRetryLaterError(
				`X's report form could not be reached through the residential egress (${errorSummary(error)}); nothing was filed.`,
				TUNNEL_WAIT_MS,
			);
		}
	}
}

/**
 * Pick `option` in one of the form's dropdowns: it opens on a real click and
 * lists its options in a popup, which must be gone before the next dropdown
 * opens, or that click only closes it.
 */
async function choose(page: Page, view: ReturnType<typeof formPage>, dropdown: string, option: string): Promise<void> {
	// A click while the page still settles from the last field (its validation, a closing popup) is lost: open again.
	let listed = false;
	for (let attempt = 0; attempt < 3 && !listed; attempt++) {
		await view.click(dropdown);
		listed = await page.waitForFunction(optionShown, { timeout: 5_000 }, option).then(() => true, () => false);
	}
	if (!listed) throw new Error(`X's report form did not list "${option}" in ${dropdown}; it showed: ${(await view.text()).slice(-300)}`);
	await view.clickText(option, "[role=option]");
	await page.waitForFunction((selector, wanted) => document.querySelector(selector)?.textContent?.trim() === wanted, { timeout: 10_000 }, dropdown, option)
		.catch(() => { throw new Error(`X's report form did not take "${option}" in ${dropdown}.`); });
	const closed = await page.waitForFunction(popupClosed, { timeout: 5_000 }).then(() => true, () => false);
	if (!closed) await page.keyboard.press("Escape");
}

/**
 * Check the radio button captioned `caption`: the form's radios are Base UI
 * elements (`role=radio`) beside their caption, and only a click on the
 * radio itself is sure to check it.
 */
async function pick(page: Page, caption: string): Promise<void> {
	const marked = await page.evaluate((wanted) => {
		document.querySelector("[data-ps-radio]")?.removeAttribute("data-ps-radio");
		const radio = [...document.querySelectorAll<HTMLElement>("main [role=radio]")].find((candidate) => {
			const box = candidate.getBoundingClientRect();
			// The caption is the text of the nearest ancestor that has any.
			let holder = candidate.parentElement;
			while (holder && !holder.textContent?.trim()) holder = holder.parentElement;
			return box.width > 0 && box.height > 0 && holder?.textContent?.trim() === wanted;
		});
		radio?.setAttribute("data-ps-radio", "");
		radio?.scrollIntoView({ block: "center" });
		return Boolean(radio);
	}, caption);
	if (!marked) throw new Error(`X's report form has no "${caption}" choice.`);
	for (let attempt = 0; attempt < 2; attempt++) {
		await page.click("[data-ps-radio]");
		const checked = await page.waitForFunction(() => document.querySelector("[data-ps-radio]")?.getAttribute("aria-checked") === "true", { timeout: 5_000 }).then(() => true, () => false);
		if (checked) return;
	}
	throw new Error(`X's report form did not take the "${caption}" choice.`);
}

/**
 * Check the good-faith declaration checkbox at the bottom of the form. Right
 * after typing the details textarea the page may still be validating/reflowing,
 * so filter to visible checkboxes and retry like `pick()` and `choose()`.
 */
async function checkDeclaration(page: Page, attemptTimeoutMs = 3_000): Promise<void> {
	const marked = await page.evaluate(() => {
		document.querySelector("[data-ps-declaration]")?.removeAttribute("data-ps-declaration");
		const visible = [...document.querySelectorAll<HTMLElement>("main [role=checkbox], main input[type=checkbox]")].filter((candidate) => {
			const box = candidate.getBoundingClientRect();
			return box.width > 0 && box.height > 0;
		});
		const preferred = visible.find((candidate) => {
			let holder = candidate.parentElement;
			while (holder && !holder.textContent?.trim()) holder = holder.parentElement;
			return /good faith|accurate|complete/i.test(holder?.textContent ?? "");
		}) ?? visible.at(-1);
		preferred?.setAttribute("data-ps-declaration", "");
		preferred?.scrollIntoView({ block: "center" });
		return Boolean(preferred);
	});
	if (!marked) throw new Error("X's report form has no visible good-faith declaration checkbox.");
	for (let attempt = 0; attempt < 3; attempt++) {
		if (await page.evaluate(declarationChecked)) return;
		if (attempt < 2) {
			await page.click("[data-ps-declaration]");
		} else {
			await page.evaluate(() => {
				document.querySelector<HTMLElement>("[data-ps-declaration]")?.click();
			});
		}
		const checked = await page.waitForFunction(declarationChecked, { timeout: attemptTimeoutMs }).then(() => true, () => false);
		if (checked) return;
	}
	throw new Error("X's report form did not take the good-faith declaration.");
}

/** Build an `XDsaSession` over an already-opened page (exported for unit tests). */
export function createXDsaSession(page: Page, close: () => Promise<void>, options: XDsaSessionOptions = {}): XDsaSession {
	const view = formPage(page, "X's report form");
	const { form } = X_DSA_PROVIDER;
	const reportUrl = options.reportUrl ?? X_DSA_PROVIDER.reportUrl;
	const sendCodeReactionMs = options.sendCodeReactionMs ?? 8_000;
	const codeResponseTimeoutMs = options.codeResponseTimeoutMs ?? 90_000;
	const declarationAttemptTimeoutMs = options.declarationAttemptTimeoutMs ?? 3_000;
	const submitTimeoutMs = options.submitTimeoutMs ?? 120_000;
	return {
		requestCode: async (email) => {
			await gotoWithTunnelRetry(page, reportUrl, options);
			await page.waitForSelector(FIELD.email, { visible: true, timeout: 30_000 });
			await view.typeInto(FIELD.email, email);
			await page.keyboard.press("Tab");
			await view.waitForText("Send Code", "after the email address");
			await page.waitForFunction(enabledButtonShown, { timeout: 30_000 }, "Send Code")
				.catch(() => undefined);
			// A click while the form still settles after email blur can be dropped:
			// wait briefly for the form to react (disable/hide "Send Code" or show the
			// next step / refusal) and click again if "Send Code" stayed idle.
			for (let attempt = 0; attempt < 3; attempt++) {
				await view.clickText("Send Code", "button");
				const reacted = await page.waitForFunction(
					(notSent) => {
						const text = document.body.innerText;
						if (/Enter the code we sent/.test(text) || new RegExp(notSent, "i").test(text)) return true;
						const active = [...document.querySelectorAll<HTMLButtonElement>("button")].some((button) => {
							const box = button.getBoundingClientRect();
							return box.width > 0
								&& box.height > 0
								&& button.innerText.trim() === "Send Code"
								&& !button.disabled
								&& button.getAttribute("aria-disabled") !== "true";
						});
						return !active;
					},
					{ timeout: sendCodeReactionMs },
					CODE_NOT_SENT.source,
				).then(() => true, () => false);
				if (reacted) break;
			}
			// The form passes its Turnstile before it sends the code: that takes up to half a minute.
			await page.waitForFunction(
				(notSent) => /Enter the code we sent/.test(document.body.innerText) || new RegExp(notSent, "i").test(document.body.innerText),
				{ timeout: codeResponseTimeoutMs },
				CODE_NOT_SENT.source,
			).catch(() => undefined);
			const refusal = CODE_NOT_SENT.exec(await view.text());
			if (refusal) {
				throw new ProviderSubmissionRetryLaterError(
					`X's report form sent no code ("${refusal[0]}"); nothing was filed.`,
					/something went wrong/i.test(refusal[0]) ? CODE_LIMIT_WAIT_MS : CHALLENGE_WAIT_MS,
				);
			}
			await view.waitForText("Enter the code we sent", "after asking for the email code", 1_000);
		},
		fill: async (code, report) => {
			await view.typeInto(FIELD.code, code);
			await view.clickText("Verify", "button");
			await view.waitForText("Email address verified", "after the email code");
			await view.typeInto(FIELD.name, report.reporter.name);
			await pick(page, form.contentType[report.contentType]);
			await view.typeInto(FIELD.account, `@${report.handle}`);
			await page.waitForSelector(FIELD.content, { visible: true, timeout: 15_000 });
			// One URL per line.
			await view.typeInto(FIELD.content, report.postUrls.join("\n"));
			await choose(page, view, FIELD.country, report.country);
			await choose(page, view, FIELD.reason, form.reason);
			await view.waitForText("Subcategory", "after choosing the legal reason");
			await pick(page, report.subcategory);
			await view.typeInto(FIELD.details, report.details);
			await checkDeclaration(page, declarationAttemptTimeoutMs);
		},
		submit: async () => {
			// Snapshot already-visible alerts/toasts before clicking Submit so pre-existing
			// banners or live-region notices are never mistaken for a submit verdict.
			// Never swallow evaluation failures here: clicking Submit with an empty baseline
			// would misclassify stale alerts as new post-submit errors.
			const preExistingAlerts = await page.evaluate(readVisibleSubmitAlerts, {
				preExisting: [],
				progressSource: PROGRESS_TOAST_SOURCE,
				nonProgressSource: NON_PROGRESS_HINT_SOURCE,
			});
			await view.clickText("Submit", "button");
			// Filing passes the Turnstile again, then the form shows its confirmation, a visible refused field,
			// or a newly visible non-progress alert/toast.
			await page.waitForFunction(
				(success: string, preExistingList: string[], progressSource: string, nonProgressSource: string) => {
					const collapse = (raw: string | null | undefined) => (raw ?? "").replace(/\s+/g, " ").trim();
					const bodyText = document.body?.innerText ?? "";
					const straight = success.replace(/’/g, "'");
					if (bodyText.includes(success) || bodyText.includes(straight)) return true;

					const isVisible = (element: Element): boolean => {
						const htmlEl = element as HTMLElement;
						if (htmlEl.hidden || htmlEl.getAttribute("aria-hidden") === "true") return false;
						if (htmlEl.closest?.('[hidden], [aria-hidden="true"]')) return false;
						if (typeof getComputedStyle === "function") {
							for (let current: Element | null = htmlEl; current && current !== document.documentElement; current = current.parentElement) {
								const style = getComputedStyle(current);
								if (
									style.display === "none"
									|| style.visibility === "hidden"
									|| style.visibility === "collapse"
									|| Number(style.opacity) === 0
									|| style.clip === "rect(0px, 0px, 0px, 0px)"
									|| style.clipPath === "inset(50%)"
								) return false;
							}
						}
						const ownDisplay = typeof getComputedStyle === "function" ? getComputedStyle(htmlEl).display : "";
						if (ownDisplay !== "contents" && typeof htmlEl.getBoundingClientRect === "function") {
							const box = htmlEl.getBoundingClientRect();
							if (box.width <= 0 || box.height <= 0) return false;
							if (box.width <= 1 && box.height <= 1 && typeof getComputedStyle === "function") {
								const overflow = getComputedStyle(htmlEl).overflow;
								if (overflow === "hidden" || overflow === "clip") return false;
							}
						}
						return true;
					};
					const visibleText = (root: Element): string => {
						if (typeof root.childNodes === "object" && root.childNodes !== null && typeof root.childNodes.length === "number" && root.childNodes.length > 0) {
							const chunks: string[] = [];
							const walk = (node: Node): void => {
								if (node.nodeType === 3) {
									if (node.nodeValue) chunks.push(node.nodeValue);
									return;
								}
								if (node.nodeType === 1) {
									const childEl = node as Element;
									const tag = childEl.tagName?.toUpperCase();
									if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEMPLATE" || tag === "NOSCRIPT" || tag === "SVG") return;
									if (tag === "BR") {
										chunks.push(" ");
										return;
									}
									if (!isVisible(childEl)) return;
									const display = typeof getComputedStyle === "function" ? getComputedStyle(childEl).display : "";
									const isBlock = Boolean(display && display !== "inline" && display !== "contents");
									if (isBlock && chunks.length > 0) chunks.push(" ");
									for (const grand of childEl.childNodes) walk(grand);
									if (isBlock && chunks.length > 0) chunks.push(" ");
								}
							};
							for (const child of root.childNodes) walk(child);
							return collapse(chunks.join(""));
						}
						const htmlEl = root as HTMLElement;
						return collapse(typeof htmlEl.innerText === "string" ? htmlEl.innerText : root.textContent);
					};

					if ([...document.querySelectorAll('[aria-invalid="true"]')].some(isVisible)) return true;

					const preExisting = new Set(preExistingList);
					const progressPattern = new RegExp(progressSource, "i");
					const nonProgressPattern = new RegExp(nonProgressSource, "i");
					for (const element of document.querySelectorAll('[data-sonner-toast], [role="alert"]')) {
						if (element.parentElement?.closest('[data-sonner-toast], [role="alert"]')) continue;
						if (!isVisible(element)) continue;
						const text = visibleText(element);
						if (!text || preExisting.has(text)) continue;
						if (progressPattern.test(text) && !nonProgressPattern.test(text)) continue;
						return true;
					}
					return false;
				},
				{ timeout: submitTimeoutMs },
				form.success,
				preExistingAlerts,
				PROGRESS_TOAST_SOURCE,
				NON_PROGRESS_HINT_SOURCE,
			).catch(() => undefined);
			return page.evaluate((argument: {
				success: string;
				preExisting: string[];
				progressSource: string;
				nonProgressSource: string;
			}): XDsaSubmitOutcome => {
				const collapse = (raw: string | null | undefined) => (raw ?? "").replace(/\s+/g, " ").trim();
				const bodyText = document.body?.innerText ?? "";
				const straight = argument.success.replace(/’/g, "'");
				const confirmed = bodyText.includes(argument.success) || bodyText.includes(straight);

				const isVisible = (element: Element): boolean => {
					const htmlEl = element as HTMLElement;
					if (htmlEl.hidden || htmlEl.getAttribute("aria-hidden") === "true") return false;
					if (htmlEl.closest?.('[hidden], [aria-hidden="true"]')) return false;
					if (typeof getComputedStyle === "function") {
						for (let current: Element | null = htmlEl; current && current !== document.documentElement; current = current.parentElement) {
							const style = getComputedStyle(current);
							if (
								style.display === "none"
								|| style.visibility === "hidden"
								|| style.visibility === "collapse"
								|| Number(style.opacity) === 0
								|| style.clip === "rect(0px, 0px, 0px, 0px)"
								|| style.clipPath === "inset(50%)"
							) return false;
						}
					}
					const ownDisplay = typeof getComputedStyle === "function" ? getComputedStyle(htmlEl).display : "";
					if (ownDisplay !== "contents" && typeof htmlEl.getBoundingClientRect === "function") {
						const box = htmlEl.getBoundingClientRect();
						if (box.width <= 0 || box.height <= 0) return false;
						if (box.width <= 1 && box.height <= 1 && typeof getComputedStyle === "function") {
							const overflow = getComputedStyle(htmlEl).overflow;
							if (overflow === "hidden" || overflow === "clip") return false;
						}
					}
					return true;
				};
				const visibleText = (root: Element): string => {
					if (typeof root.childNodes === "object" && root.childNodes !== null && typeof root.childNodes.length === "number" && root.childNodes.length > 0) {
						const chunks: string[] = [];
						const walk = (node: Node): void => {
							if (node.nodeType === 3) {
								if (node.nodeValue) chunks.push(node.nodeValue);
								return;
							}
							if (node.nodeType === 1) {
								const childEl = node as Element;
								const tag = childEl.tagName?.toUpperCase();
								if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEMPLATE" || tag === "NOSCRIPT" || tag === "SVG") return;
								if (tag === "BR") {
									chunks.push(" ");
									return;
								}
								if (!isVisible(childEl)) return;
								const display = typeof getComputedStyle === "function" ? getComputedStyle(childEl).display : "";
								const isBlock = Boolean(display && display !== "inline" && display !== "contents");
								if (isBlock && chunks.length > 0) chunks.push(" ");
								for (const grand of childEl.childNodes) walk(grand);
								if (isBlock && chunks.length > 0) chunks.push(" ");
							}
						};
						for (const child of root.childNodes) walk(child);
						return collapse(chunks.join(""));
					}
					const htmlEl = root as HTMLElement;
					return collapse(typeof htmlEl.innerText === "string" ? htmlEl.innerText : root.textContent);
				};

				const preExisting = new Set(argument.preExisting);
				const progressPattern = new RegExp(argument.progressSource, "i");
				const nonProgressPattern = new RegExp(argument.nonProgressSource, "i");
				const toasts: string[] = [];
				const seenToasts = new Set<string>();
				for (const element of document.querySelectorAll('[data-sonner-toast], [role="alert"]')) {
					if (element.parentElement?.closest('[data-sonner-toast], [role="alert"]')) continue;
					if (!isVisible(element)) continue;
					const text = visibleText(element);
					if (!text || preExisting.has(text) || seenToasts.has(text)) continue;
					if (progressPattern.test(text) && !nonProgressPattern.test(text)) continue;
					seenToasts.add(text);
					toasts.push(text);
				}

				const refusedFields: string[] = [];
				const seenFields = new Set<string>();
				for (const field of document.querySelectorAll('[aria-invalid="true"]')) {
					if (!isVisible(field)) continue;
					const label = field.id
						? collapse(document.querySelector(`label[for="${CSS.escape(field.id)}"]`)?.textContent)
						: "";
					const name = label || collapse(field.getAttribute("aria-label")) || collapse(field.getAttribute("name")) || "field";
					const describedBy = (field.getAttribute("aria-describedby") ?? "")
						.split(/\s+/)
						.filter(Boolean)
						.map((id) => collapse(document.getElementById(id)?.textContent))
						.filter(Boolean)
						.join("; ");
					const entry = describedBy ? `${name} (${describedBy})` : name;
					if (seenFields.has(entry)) continue;
					seenFields.add(entry);
					refusedFields.push(entry);
				}

				const main = document.querySelector("main") as HTMLElement | null;
				const mainText = collapse(main ? (typeof main.innerText === "string" ? main.innerText : main.textContent) : bodyText);
				return { confirmed, toasts, refusedFields, mainText };
			}, {
				success: form.success,
				preExisting: preExistingAlerts,
				progressSource: PROGRESS_TOAST_SOURCE,
				nonProgressSource: NON_PROGRESS_HINT_SOURCE,
			});
		},
		close,
	};
}

/**
 * A Fabric browser on help.x.com's DSA form, over the residential egress:
 * the form's Turnstile fails from the server's address (definition.ts).
 */
export async function openXDsaSession(signal?: AbortSignal): Promise<XDsaSession> {
	const browser = await getBrowser("residential", { signal });
	try {
		const page = await browser.defaultBrowserContext().newPage();
		return createXDsaSession(page, () => browser.close().catch(() => undefined), { signal });
	} catch (error) {
		await browser.close().catch(() => undefined);
		throw error;
	}
}
