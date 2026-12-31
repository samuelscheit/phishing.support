import { CaptchaError, waitForCaptchaToken, type CaptchaKind } from "../../../browser/captcha_state";
import { acquireFabricPatchrightSession, BrowserUnavailableError, isEgressDown, type FabricEgress, type FabricPatchrightSession } from "../../../browser/fabric";
import { errorSummary } from "../../../util/error_text";
import { sleep, type Sleep } from "../../../util/sleep";
import { snippet } from "../../../util/text";
import { OperationCanceledError, raceAbort, throwIfOperationCanceled } from "../../worker/cancellation";
import { boundedCleanup } from "../login_session/session";
import { parseJson } from "../../../util/values";
import { defangMarkup } from "../../../malware/defang";
import { ProviderSubmissionNotSentError } from "../submission_contracts";

/**
 * A provider form that sits behind a Cloudflare managed challenge (and often a
 * captcha widget): plain HTTP cannot even load it, but a real Chrome from
 * Browser Fabric passes both on its own (its solver handles the widget,
 * `browser/captcha_state.ts`). This opens the form in such a
 * browser and lets the provider read the page and post requests from inside it,
 * so the page's cookies (`cf_clearance`), user agent and egress apply.
 *
 * Every stage that can fail names itself (`BrowserFormError.stage`), so a
 * caller that runs this before its durable marker can retry safely.
 */
export type BrowserFormStage = "browser" | "load" | "challenge" | "form" | "captcha" | "page" | "request";

export class BrowserFormError extends Error {
	constructor(readonly stage: BrowserFormStage, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "BrowserFormError";
	}
}

/** A main-frame response observed on a Patchright page during native `<form>` navigation. */
export interface BrowserFormPageResponse {
	status(): number;
	url(): string;
	headers(): Record<string, string>;
	text(): Promise<string>;
	frame(): unknown;
	request(): {
		method(): string;
		isNavigationRequest?(): boolean;
		resourceType?(): string;
	};
}

/**
 * What the helper needs of a browser page; patchright's `Page` satisfies it.
 * Patchright runs `evaluate` in an isolated world unless `isolatedContext` is
 * false: it shares the DOM, but none of the page's own JavaScript globals.
 */
export interface BrowserFormPage {
	goto(url: string, options: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
	evaluate<Result, Argument>(pageFunction: (argument: Argument) => Result | Promise<Result>, argument: Argument, options?: undefined, isolatedContext?: boolean): Promise<Result>;
	close(): Promise<void>;
	url?(): string;
	mainFrame?(): unknown;
	content?(): Promise<string>;
	waitForLoadState?(state: "domcontentloaded", options?: { timeout?: number }): Promise<void>;
	on?(event: "response", listener: (response: BrowserFormPageResponse) => void): void;
	off?(event: "response", listener: (response: BrowserFormPageResponse) => void): void;
}

export type BrowserFormFile = { filename: string; mimeType: string; base64: string };
/** One multipart part: text, or a file. A name may repeat (`upload[]`). */
export type BrowserFormField = readonly [name: string, value: string | BrowserFormFile];
/** `url` is the final URL of the page's fetch after the redirects it followed (always set by the real session). */
/** `headers` are the answer's, names lower-cased. */
export type BrowserFormResponse = { status: number; text: string; json: unknown; url?: string; headers: Record<string, string> };

export type BrowserFormOptions = {
	/** The provider's name, for errors. */
	provider: string;
	/** Names the Fabric session. */
	operation: string;
	url: string;
	/** Present once the real form has rendered, i.e. the challenge is over. */
	formSelector: string;
	/**
	 * The Fabric egress the browser leaves through; default `reporting` (the
	 * server IP). `CHALLENGE_EGRESS` is for a form whose human check refuses a
	 * datacenter visitor (Turnstile, a reCAPTCHA v3 threshold).
	 */
	egress?: FabricEgress;
	signal?: AbortSignal;
	challengeTimeoutMs?: number;
	loadTimeoutMs?: number;
};

type CaptchaTokenOptions = { widgetSelector?: string; timeoutMs?: number };

export type BrowserFormSession = {
	/** The form's named inputs (hidden and honeypot ones too) whose name matches `namePattern`, as the page renders them. */
	readFormFields(namePattern: string, formSelector?: string): Promise<BrowserFormField[]>;
	/** A global of the page's own scripts, by dotted path (`dnd_cf7_uploader.ajax_nonce`); undefined when absent. */
	readGlobal(path: string): Promise<unknown>;
	/** Wait until the browser's solver has passed the page's `kind` widget (scrolled into view meanwhile) and return its token. */
	waitForCaptchaToken(kind: CaptchaKind, options?: CaptchaTokenOptions): Promise<string>;
	/** POST multipart from inside the page; the answer's status, text and parsed JSON (undefined when it is none). */
	postForm(url: string, fields: readonly BrowserFormField[], timeoutMs?: number, headers?: Readonly<Record<string, string>>): Promise<BrowserFormResponse>;
	close(): Promise<void>;
};

/** A session of a single-page form that first needs a choice (a `<select>`) before its fields render. */
export type BrowserFormChoiceSession = BrowserFormSession & {
	/** Choose `value` in the `<select>` matching `selector`, firing the events a framework's model listens to; false when the select or the option is absent. */
	selectOption(selector: string, value: string): Promise<boolean>;
};

/**
 * Native browser `<form>` navigation submit, for HTML forms whose POST may
 * draw a Cloudflare 403 challenge: because the browser itself navigates to the
 * challenge page, Browser Fabric proceeds through it (`cf_clearance`) and the
 * helper re-submits once after the challenge clears.
 */
export type BrowserFormNavigationSession = {
	submitForm(url: string, fields: readonly BrowserFormField[], timeoutMs?: number): Promise<BrowserFormResponse>;
};

/** Whether an HTTP answer is a Cloudflare edge challenge that blocked the request before it reached the origin. */
export function isCloudflareChallengeResponse(answer: Pick<BrowserFormResponse, "status" | "text" | "headers">): boolean {
	if (answer.status !== 403) return false;
	if (answer.headers?.["cf-mitigated"]?.toLowerCase() === "challenge") return true;
	return /just a moment|attention required|cloudflare|cf-chl/i.test(answer.text);
}

/**
 * The error for a report Cloudflare refused at its edge (a challenge its
 * request cannot pass, or its firewall's block page), or undefined for any
 * answer of the form itself. The form never saw the report, so nothing was
 * filed and the job may send it again.
 */
export function blockedAtEdge(provider: string, answer: Pick<BrowserFormResponse, "status" | "text" | "headers">): ProviderSubmissionNotSentError | undefined {
	return isCloudflareChallengeResponse(answer)
		? new ProviderSubmissionNotSentError(`${provider}'s Cloudflare protection blocked the report before it reached the form (HTTP ${answer.status}); nothing was filed.`)
		: undefined;
}

/** The fields as they are sent: markup a text quotes would have the form's firewall refuse the report. */
function sentFields(fields: readonly BrowserFormField[]): BrowserFormField[] {
	return fields.map(([name, value]): BrowserFormField => [name, typeof value === "string" ? defangMarkup(value) : value]);
}

export type BrowserFormDependencies = {
	acquire?: (options: BrowserFormOptions) => Promise<Pick<FabricPatchrightSession, "context" | "release" | "cancel">>;
	now?: () => number;
	sleep?: Sleep;
};

const BROWSER_FORM_DEFAULTS = {
	challengeTimeoutMs: 60_000,
	loadTimeoutMs: 45_000,
	/**
	 * Turnstile passes in about 10 s; a reCAPTCHA v2 from a datacenter IP
	 * often takes the solver's image rounds (~90 s) and then Fabric's
	 * DeathByCaptcha fallback, so `solved` can come minutes in.
	 */
	captchaTimeoutMs: 240_000,
	requestTimeoutMs: 60_000,
	pollMs: 500,
} as const;

/**
 * The widget, scrolled into view on every look so the solver can see and
 * click it: Turnstile's container (it renders only once in view) and
 * reCAPTCHA's checkbox frame (its container is often the page's own).
 */
const CAPTCHA_WIDGET: Record<CaptchaKind, string> = {
	turnstile: ".cf-turnstile",
	recaptcha: 'iframe[src*="/recaptcha/"][src*="/anchor"]',
	mcaptcha: "#mcaptcha-widget__iframe",
};
const CAPTCHA_NAME: Record<CaptchaKind, string> = {
	turnstile: "Cloudflare Turnstile",
	recaptcha: "reCAPTCHA",
	mcaptcha: "mCaptcha",
};

/**
 * `isolatedContext` for a probe that needs the page's own JavaScript state (a
 * global its scripts set, `grecaptcha`). Everything that reads or drives only
 * the DOM keeps Patchright's default isolated world, which the page's scripts
 * cannot observe.
 */
const PAGE_WORLD = false;

// The functions below run inside the page: no closures, one serializable argument.

function challengeProbe(selectors: { form: string }): { challenge: boolean; form: boolean; title: string } {
	const title = (document.title ?? "").replace(/\s+/g, " ").trim();
	const challenge = /just a moment|attention required|checking your browser/i.test(title)
		|| document.querySelector("#challenge-running, #challenge-stage, #challenge-form, #cf-challenge-running, .cf-browser-verification") !== null;
	return { challenge, form: document.querySelector(selectors.form) !== null, title };
}

function formFieldsProbe(argument: { form: string; pattern: string }): [string, string][] {
	const form = document.querySelector(argument.form) as HTMLFormElement | null;
	const pattern = new RegExp(argument.pattern);
	const fields: [string, string][] = [];
	for (const element of Array.from(form?.elements ?? []) as HTMLInputElement[]) {
		if (!element.name || !pattern.test(element.name) || ["file", "checkbox", "radio", "submit", "button"].includes(element.type)) continue;
		fields.push([element.name, element.value]);
	}
	return fields;
}

function globalProbe(path: string): unknown {
	let value: unknown = window;
	for (const key of path.split(".")) value = (value as Record<string, unknown> | null | undefined)?.[key];
	return value === undefined || value === null || ["string", "number", "boolean"].includes(typeof value) ? value : undefined;
}

function selectProbe(argument: { selector: string; value: string }): boolean {
	const select = document.querySelector(argument.selector) as HTMLSelectElement | null;
	if (!select || !Array.from(select.options).some((option) => option.value === argument.value)) return false;
	select.value = argument.value;
	select.dispatchEvent(new Event("input", { bubbles: true }));
	select.dispatchEvent(new Event("change", { bubbles: true }));
	return select.value === argument.value;
}

async function postProbe(argument: { url: string; fields: BrowserFormField[]; timeoutMs: number; headers?: Record<string, string> }): Promise<{ status: number; text: string; headers: Record<string, string>; url?: string }> {
	const body = new FormData();
	for (const [name, value] of argument.fields) {
		if (typeof value === "string") {
			body.append(name, value);
			continue;
		}
		const bytes = Uint8Array.from(atob(value.base64), (character) => character.charCodeAt(0));
		body.append(name, new Blob([bytes], { type: value.mimeType }), value.filename);
	}
	const response = await fetch(argument.url, { method: "POST", credentials: "include", headers: { accept: "application/json, */*;q=0.1", ...argument.headers }, body, signal: AbortSignal.timeout(argument.timeoutMs) });
	const headers: Record<string, string> = {};
	response.headers.forEach((value, name) => { headers[name.toLowerCase()] = value; });
	return { status: response.status, text: await response.text(), headers, ...(response.url ? { url: response.url } : {}) };
}

/**
 * Submit a multipart `<form>` as a real browser navigation so Cloudflare sees
 * a document POST (`Sec-Fetch-Mode: navigate`) and, if it answers 403 with a
 * managed challenge, the Fabric browser renders and proceeds through it.
 */
function submitFormProbe(argument: { url: string; fields: BrowserFormField[] }): void {
	const form = document.createElement("form");
	form.method = "POST";
	form.action = argument.url;
	form.enctype = "multipart/form-data";
	form.style.display = "none";
	for (const [name, value] of argument.fields) {
		if (typeof value === "string") {
			const field = value.includes("\n") || value.includes("\r") ? document.createElement("textarea") : document.createElement("input");
			if (field instanceof HTMLInputElement) field.type = "hidden";
			field.name = name;
			field.value = value;
			form.appendChild(field);
			continue;
		}
		const input = document.createElement("input");
		input.type = "file";
		input.name = name;
		const bytes = Uint8Array.from(atob(value.base64), (character) => character.charCodeAt(0));
		const transfer = new DataTransfer();
		transfer.items.add(new File([bytes], value.filename, { type: value.mimeType }));
		input.files = transfer.files;
		form.appendChild(input);
	}
	(document.body ?? document.documentElement).appendChild(form);
	HTMLFormElement.prototype.submit.call(form);
}

function lowerCaseHeaders(raw: Record<string, string>): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(raw)) headers[name.toLowerCase()] = value;
	return headers;
}

/** Whether a page `response` event belongs to a main-frame document navigation (never background XHR/fetch/subresources). */
function isMainFrameDocumentNavigation(response: BrowserFormPageResponse, mainFrame: unknown): boolean {
	if (response.frame() !== mainFrame) return false;
	const request = response.request();
	if (typeof request.isNavigationRequest === "function" && !request.isNavigationRequest()) return false;
	if (typeof request.resourceType === "function" && request.resourceType() !== "document") return false;
	return true;
}

function responseStatusOf(response: unknown): number | undefined {
	if (response && typeof (response as { status?: unknown }).status === "function") {
		const code = (response as { status(): unknown }).status();
		if (typeof code === "number" && Number.isFinite(code)) return code;
	}
	return undefined;
}

async function acquireSession(options: BrowserFormOptions): Promise<Pick<FabricPatchrightSession, "context" | "release" | "cancel">> {
	const launch = acquireFabricPatchrightSession({ operation: options.operation }, { egress: options.egress ?? "reporting", leaseMode: "clone" });
	return raceAbort(launch, options.signal, () => {
		void launch.then((late) => late.cancel().catch(() => undefined)).catch(() => undefined);
	}, `${options.provider} browser form was canceled.`).catch((error: unknown) => {
		if (error instanceof OperationCanceledError) throw error;
		// A missing browser stays the cause: the worker reschedules it without spending the job's attempts.
		throw new BrowserFormError("browser", `${options.provider}: ${errorSummary(error)}`, { cause: error });
	});
}

/**
 * Open the form in a Fabric Chrome over the chosen egress and wait until
 * Cloudflare's challenge is passed and the form has rendered. Throws a
 * `BrowserFormError` naming the stage; the browser is released on any failure.
 */
export async function openBrowserForm(options: BrowserFormOptions, dependencies: BrowserFormDependencies = {}): Promise<BrowserFormChoiceSession & BrowserFormRequestSession & BrowserFormScripting & BrowserFormNavigationSession> {
	const now = dependencies.now ?? Date.now;
	const wait = dependencies.sleep ?? ((ms: number) => sleep(ms, options.signal));
	const { provider, signal } = options;
	const canceled = `${provider} browser form was canceled.`;
	const step = <T>(operation: Promise<T>) => raceAbort(operation, signal, undefined, canceled);
	const fabric = await (dependencies.acquire ? dependencies.acquire(options) : acquireSession(options));
	let page: BrowserFormPage | undefined;
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		if (page) await boundedCleanup(page.close());
		await boundedCleanup(fabric.release());
	};
	const run = async <T>(stage: BrowserFormStage, what: string, operation: Promise<T>): Promise<T> => {
		try {
			return await step(operation);
		} catch (error) {
			if (error instanceof OperationCanceledError || error instanceof BrowserFormError) throw error;
			// An exit that is down is a missing browser: the worker waits for it without spending the job's attempts.
			const cause = stage === "load" && isEgressDown(error) ? new BrowserUnavailableError(error) : undefined;
			throw new BrowserFormError(stage, `${provider}: ${what} (${errorSummary(error)})`, cause && { cause });
		}
	};
	/** Poll `probe` until it returns a value; a probe that throws (the page navigated mid-call) counts as not yet. */
	const until = async <T>(probe: () => Promise<T | undefined>, timeoutMs: number): Promise<{ value?: T; timedOut: boolean }> => {
		const deadline = now() + timeoutMs;
		for (;;) {
			throwIfOperationCanceled(signal, canceled);
			const value = await step(probe().catch(() => undefined));
			if (value !== undefined) return { value, timedOut: false };
			if (now() >= deadline) return { timedOut: true };
			await step(wait(BROWSER_FORM_DEFAULTS.pollMs));
		}
	};
	try {
		page = await run("browser", "the browser opened no page", fabric.context.newPage() as Promise<BrowserFormPage>);
		let lastStatus: number | undefined;
		const mainFrame = page.mainFrame?.();
		const onLoadResponse = page.on && page.off && mainFrame !== undefined
			? (response: BrowserFormPageResponse) => {
				if (!isMainFrameDocumentNavigation(response, mainFrame)) return;
				const status = responseStatusOf(response);
				if (status !== undefined) lastStatus = status;
			}
			: undefined;
		if (onLoadResponse) page.on?.("response", onLoadResponse);
		try {
			const gotoResponse = await run("load", "the form page did not load", page.goto(options.url, { waitUntil: "domcontentloaded", timeout: options.loadTimeoutMs ?? BROWSER_FORM_DEFAULTS.loadTimeoutMs }));
			lastStatus = responseStatusOf(gotoResponse) ?? lastStatus;
			const challengeTimeoutMs = options.challengeTimeoutMs ?? BROWSER_FORM_DEFAULTS.challengeTimeoutMs;
			let last: { challenge: boolean; form: boolean; title: string } | undefined;
			const open = page;
			const passed = await until(async () => {
				last = await open.evaluate(challengeProbe, { form: options.formSelector });
				return !last.challenge && last.form ? true : undefined;
			}, challengeTimeoutMs);
			if (passed.timedOut) {
				const seconds = `${Math.round(challengeTimeoutMs / 1000)} s`;
				if (last?.challenge === false) {
					const diagnostics = [
						lastStatus !== undefined ? `HTTP ${lastStatus}` : undefined,
						last.title ? `title: "${snippet(last.title, 120)}"` : undefined,
					].filter(Boolean);
					const detail = diagnostics.length > 0 ? ` (${diagnostics.join(", ")})` : "";
					throw new BrowserFormError("form", `${provider}: the form (${options.formSelector}) did not appear within ${seconds}${detail}`);
				}
				throw new BrowserFormError("challenge", `${provider}: the Cloudflare challenge was not passed within ${seconds}`);
			}
		} finally {
			if (onLoadResponse) page.off?.("response", onLoadResponse);
		}
	} catch (error) {
		await close();
		throw error;
	}
	const form = page;
	const challengeTimeoutMs = options.challengeTimeoutMs ?? BROWSER_FORM_DEFAULTS.challengeTimeoutMs;
	const loadTimeoutMs = options.loadTimeoutMs ?? BROWSER_FORM_DEFAULTS.loadTimeoutMs;

	/** Wait for the Fabric browser to clear an active Cloudflare challenge page on `form`. */
	async function waitForChallengeClear(pathname: string): Promise<void> {
		const cleared = await until(async () => {
			const probe = await form.evaluate(challengeProbe, { form: options.formSelector });
			return !probe.challenge ? true : undefined;
		}, challengeTimeoutMs);
		if (cleared.timedOut) {
			throw new BrowserFormError("challenge", `${provider}: the Cloudflare challenge on ${pathname} was not passed within ${Math.round(challengeTimeoutMs / 1000)} s`);
		}
	}

	/**
	 * Submit `fields` via a real `<form>` navigation and capture the POST and
	 * final main-frame responses. Returns whether the POST itself (before any
	 * origin redirect) drew a Cloudflare 403 challenge.
	 */
	async function navigateSubmit(targetUrl: string, fields: readonly BrowserFormField[], timeoutMs: number): Promise<{ answer: BrowserFormResponse; postChallenged: boolean }> {
		if (!form.on || !form.off || !form.mainFrame) {
			const fallback = await run("request", `the request to ${new URL(targetUrl).pathname} failed`, form.evaluate(postProbe, { url: targetUrl, fields: sentFields(fields), timeoutMs, headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" } }));
			const answer: BrowserFormResponse = { ...fallback, json: parseJson(fallback.text) };
			return { answer, postChallenged: false };
		}
		const mainFrame = form.mainFrame();
		const targetPath = new URL(targetUrl).pathname;
		let postResponse: BrowserFormPageResponse | undefined;
		let finalResponse: BrowserFormPageResponse | undefined;
		let resolveFinal!: (response: BrowserFormPageResponse) => void;
		const finalReady = new Promise<BrowserFormPageResponse>((resolve) => { resolveFinal = resolve; });
		const onResponse = (response: BrowserFormPageResponse) => {
			if (!isMainFrameDocumentNavigation(response, mainFrame)) return;
			const status = response.status();
			if (!postResponse && response.request().method().toUpperCase() === "POST") postResponse = response;
			if (status >= 300 && status < 400) return;
			if (!finalResponse) {
				finalResponse = response;
				resolveFinal(response);
			}
		};
		form.on("response", onResponse);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await run("request", `the form submission to ${targetPath} could not be started`, form.evaluate(submitFormProbe, { url: targetUrl, fields: sentFields(fields) }));
			const deadline = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new BrowserFormError("request", `${provider}: the submission to ${targetPath} timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
			});
			const received = await step(Promise.race([finalReady, deadline]));
			clearTimeout(timer);
			timer = undefined;
			await form.waitForLoadState?.("domcontentloaded", { timeout: Math.min(timeoutMs, 10_000) }).catch(() => undefined);
			const headers = lowerCaseHeaders(received.headers());
			const status = received.status();
			const finalUrl = received.url() || form.url?.();
			const text = (await received.text().catch(() => "")) || (await form.content?.().catch(() => "")) || "";
			const answer: BrowserFormResponse = { status, text, json: parseJson(text), headers, ...(finalUrl ? { url: finalUrl } : {}) };
			const postChallenged = postResponse === received && isCloudflareChallengeResponse(answer);
			return { answer, postChallenged };
		} finally {
			clearTimeout(timer);
			form.off("response", onResponse);
		}
	}

	return {
		readFormFields: (namePattern, formSelector) => run("page", "the form fields could not be read", form.evaluate(formFieldsProbe, { form: formSelector ?? options.formSelector, pattern: namePattern })),
		readGlobal: (path) => run("page", `the page value ${path} could not be read`, form.evaluate(globalProbe, path, undefined, PAGE_WORLD)),
		waitForCaptchaToken: (kind, captcha = {}) => step(waitForCaptchaToken(form, kind, {
			label: `${provider}'s ${CAPTCHA_NAME[kind]}`,
			timeoutMs: captcha.timeoutMs ?? BROWSER_FORM_DEFAULTS.captchaTimeoutMs,
			widgetSelector: captcha.widgetSelector ?? CAPTCHA_WIDGET[kind],
			pollMs: BROWSER_FORM_DEFAULTS.pollMs,
			now,
			sleep: wait,
			...(signal ? { signal } : {}),
		})).catch((error: unknown) => {
			throw error instanceof CaptchaError ? new BrowserFormError("captcha", error.message) : error;
		}),
		selectOption: (selector, value) => run("page", `the option ${value} of ${selector} could not be chosen`, form.evaluate(selectProbe, { selector, value })),
		postForm: async (url, fields, timeoutMs = BROWSER_FORM_DEFAULTS.requestTimeoutMs, headers) => {
			const answer = await run("request", `the request to ${new URL(url).pathname} failed`, form.evaluate(postProbe, { url, fields: sentFields(fields), timeoutMs, ...(headers ? { headers: { ...headers } } : {}) }));
			return { ...answer, json: parseJson(answer.text) };
		},
		submitForm: async (url, fields, timeoutMs = BROWSER_FORM_DEFAULTS.requestTimeoutMs) => {
			const targetUrl = new URL(url, form.url?.() || options.url).toString();
			const targetPath = new URL(targetUrl).pathname;
			const first = await navigateSubmit(targetUrl, fields, timeoutMs);
			if (!first.postChallenged) {
				// If the POST already succeeded (e.g. 302) and only the destination page hit a challenge,
				// wait for Fabric to clear it without ever re-POSTing.
				if (isCloudflareChallengeResponse(first.answer)) {
					await waitForChallengeClear(targetPath);
					const finalUrl = form.url?.() ?? first.answer.url;
					const text = (await form.content?.().catch(() => "")) ?? "";
					return { status: 200, text, json: parseJson(text), headers: {}, ...(finalUrl ? { url: finalUrl } : {}) };
				}
				return first.answer;
			}
			// Cloudflare blocked the POST at its edge (403 challenge), so nothing reached the origin.
			// Wait for the Fabric browser to proceed through the challenge (`cf_clearance`), reload the
			// form page to restore its origin/referer, and re-submit once.
			await waitForChallengeClear(targetPath);
			await run("load", "the form page did not reload after the Cloudflare challenge", form.goto(options.url, { waitUntil: "domcontentloaded", timeout: loadTimeoutMs }));
			await waitForChallengeClear(new URL(options.url).pathname);
			return (await navigateSubmit(targetUrl, fields, timeoutMs)).answer;
		},
		evaluate: (pageFunction, argument) => run("page", "the page script failed", form.evaluate(pageFunction, argument, undefined, PAGE_WORLD)),
		clickAll: (selector) => run("page", `${selector} could not be clicked`, form.evaluate(clickAllProbe, selector)),
		request: async (init) => {
			const timeoutMs = init.timeoutMs ?? BROWSER_FORM_DEFAULTS.requestTimeoutMs;
			const answer = await run("request", `the request to ${new URL(init.url).pathname} failed`, form.evaluate(requestProbe, { ...init, headers: { ...init.headers }, timeoutMs }));
			return { ...answer, json: parseJson(answer.text) };
		},
		close,
	};
}

type BrowserFormRequest = {
	method: "GET" | "POST" | "PUT";
	url: string;
	headers?: Readonly<Record<string, string>>;
	/** Sent as the JSON body. */
	json?: unknown;
	/** Sent as the raw binary body (e.g. Zendesk `/api/v2/uploads.json`, a signed storage URL). */
	binary?: { base64: string; mimeType: string };
	/**
	 * The page's cookies go along by default. `omit` for a host that allows any
	 * origin (`Access-Control-Allow-Origin: *`), such as a signed storage URL:
	 * the browser refuses a credentialed request to it.
	 */
	credentials?: "include" | "omit";
	timeoutMs?: number;
};

/** What a form needs beyond fields: clicking the page's own controls (a checkbox that reveals a captcha) and plain requests whose response headers matter (a CSRF handshake). */
export type BrowserFormRequestSession = {
	/** Click every element matching `selector` the way a pointer does; how many were clicked. */
	clickAll(selector: string): Promise<number>;
	/** A request from inside the page with its cookies; header names are lower-cased. */
	request(init: BrowserFormRequest): Promise<BrowserFormResponse & { headers: Record<string, string> }>;
};

function clickAllProbe(selector: string): number {
	const elements = Array.from(document.querySelectorAll(selector)) as HTMLElement[];
	for (const element of elements) {
		const box = element.getBoundingClientRect();
		element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window, clientX: box.left + 4, clientY: box.top + 4 }));
	}
	return elements.length;
}

async function requestProbe(argument: BrowserFormRequest & { timeoutMs: number }): Promise<{ status: number; text: string; headers: Record<string, string> }> {
	const headers: Record<string, string> = { accept: "application/json, text/plain, */*", ...argument.headers };
	let body: BodyInit | undefined;
	if (argument.binary !== undefined) {
		headers["content-type"] = argument.binary.mimeType;
		const bytes = Uint8Array.from(atob(argument.binary.base64), (character) => character.charCodeAt(0));
		body = new Blob([bytes], { type: argument.binary.mimeType });
	} else if (argument.json !== undefined) {
		headers["content-type"] = "application/json";
		body = JSON.stringify(argument.json);
	}
	const response = await fetch(argument.url, {
		method: argument.method,
		credentials: argument.credentials ?? "include",
		headers,
		...(body !== undefined ? { body } : {}),
		signal: AbortSignal.timeout(argument.timeoutMs),
	});
	const received: Record<string, string> = {};
	response.headers.forEach((value, name) => { received[name.toLowerCase()] = value; });
	return { status: response.status, text: await response.text(), headers: received };
}

/**
 * Generic in-page script for forms whose protections the fixed helpers do not
 * cover (an invisible reCAPTCHA token, a cookie banner, a request with its own
 * headers). `pageFunction` runs inside the page, in its own JavaScript world
 * (its globals, such as `grecaptcha`, are visible): no closures, one
 * serializable argument and result. A failure is a `BrowserFormError` of
 * stage `page`.
 */
export type BrowserFormScripting = {
	evaluate<Result, Argument>(pageFunction: (argument: Argument) => Result | Promise<Result>, argument: Argument): Promise<Result>;
};
