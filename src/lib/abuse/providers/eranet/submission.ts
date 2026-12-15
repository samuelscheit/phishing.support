import type { HTTPRequest, HTTPResponse, Page } from "rebrowser-puppeteer-core";

import { getBrowser } from "../../../browser";
import { waitForCaptchaOutcome, type CaptchaWaitOptions } from "../../../browser/captcha_state";
import { serviceContactPhone } from "../../../network/service_identity";
import { abuseEmailCaseUrl } from "../../mail/draft";
import { createDraft, reportAccessOf, type VerifiedOf, type RouteDeps } from "../kit/draft";
import { evidenceReferenceOf, evidenceFileOf, type EvidenceDependencies } from "../kit/evidence";
import { snippet } from "../../../util/text";
import { preparedState, withPreflight } from "../kit/session";
import { databaseLeases, withExclusive, type Leases } from "../kit/exclusive";
import { codeMailbox, codeRefusal, mailedCodeReader, type MailedCodeReader } from "../kit/mailed_code";
import { ProviderSubmissionNeedsHumanError, ProviderSubmissionRejectedError, type ProviderSubmissionContext, type ProviderSubmissionPreflight, type ProviderSubmissionSuccess } from "../submission_contracts";
import { ERANET_PROVIDER } from "./definition";
import {
	buildEranetSubmissionPayload,
	ERANET_EVIDENCE_CONTRACT,
	storedEranetSubmissionPayload,
	type EranetSubmissionPayload,
} from "./payload";
import { parseJsonRecord } from "../../../util/values";

/** A file sent through the form's upload endpoint. */
type EranetUpload = { type: string; filename: string; mimeType: string; base64: string };

/**
 * One visitor session on Eranet's form. The form accepts its mailed code only
 * inside the browser session that requested it: the page sets session cookies
 * (PHPSESSHASH, locale) a bare API client never gets, and the API answers
 * `VerifyCode.NotFound.Code` without them. Calls therefore run from a page
 * on eranet.com, the way the form itself makes them.
 */
export type EranetSession = {
	call(path: string, body: { json: Record<string, unknown> } | { upload: EranetUpload }): Promise<EranetResponse>;
	/** Ask for the mailed code; the browser's solver passes the form's slider on the way. */
	requestCode(email: string, signal?: AbortSignal): Promise<EranetResponse>;
	close(): Promise<void>;
};

export type EranetDependencies = RouteDeps & {
	openSession?: () => Promise<EranetSession>;
	readCode?: MailedCodeReader;
	getArtifact?: EvidenceDependencies["getArtifact"];
	now?: () => Date;
	/** Who holds the code mailbox (`codeMailbox`). */
	leases?: Leases;
	environment?: Readonly<Record<string, string | undefined>>;
};

/** The reporter mailbox Eranet mails its codes to, held by one submission or supplement at a time. */
export const ERANET_CODE_MAILBOX = codeMailbox(ERANET_PROVIDER.codeMail, ERANET_PROVIDER.reporter.email);

/** Eranet's refusal of the code a request carried: `VerifyCode.NotFound.Code` (production 2026-11-02). */
const CODE_REFUSAL = /^VerifyCode\./;

type EranetPreflightState = { session: EranetSession; code: string; screenshots: string[] };

/** Eranet's API answers HTTP 200 with `error` set on every failure. */
type EranetResponse = { RequestId?: string; error?: string; Error?: string; Data?: Record<string, unknown> };

/**
 * How long the code request may take: Fabric's `generic-drag-verify` adapter
 * drags the slider, the page posts its track to `/api/user/SlideCaptcha`,
 * and only then asks `GetEmailCode` with the `CaptchaVerifyCode` it got back.
 */
const CODE_RESPONSE_TIMEOUT_MS = 90_000;

/** Where the form asks for its code, and where its slider is scored. */
const CODE_PATH = "/domain/abuse/GetEmailCode";
const SLIDE_PATH = "/api/user/SlideCaptcha";
/** The form's email field and its "Send Code" button, and how long the page may take to render them. */
const EMAIL_FIELD = "#phishingReport_email";
const CODE_BUTTON = ".send-code-btn";
const FORM_RENDER_TIMEOUT_MS = 30_000;

type CodeAnswer = { status: number; text: string } | { error: string };

const pathOf = (url: string) => {
	try {
		return new URL(url).pathname;
	} catch {
		return "";
	}
};

/**
 * Click the form's "Send Code" (`.send-code-btn`) once. Since 2026-12 the
 * eranet.com form (`localStorage.Source` other than "nowcn") opens its
 * "Security Verification" drag slider (`#dragContainer`) first and sends
 * `GetEmailCode` only with the `CaptchaVerifyCode` that `SlideCaptcha`
 * returns for an accepted track; an empty or missing one is refused with
 * `InvaildAbuseDomain.VerifyCodeError` (issue #39). Fabric's solver passes
 * the slider and the page then posts the request itself (an XHR, production
 * 2026-12-09: about 6 s after the click), so the page is only watched from
 * the browser's side, where CDP sees an XHR and a fetch alike: the first
 * `GetEmailCode` answer is the result. A slide Eranet refuses resets the
 * slider for the solver to try again; its reason names the failure if no
 * answer ever comes. The solver giving up (`data-captcha-state="failed"`)
 * throws at once.
 */
export async function requestEranetCodeOnPage(page: Pick<Page, "evaluate" | "on" | "off" | "waitForSelector">, email: string, wait: Omit<CaptchaWaitOptions, "label" | "timeoutMs"> & { timeoutMs?: number } = {}): Promise<EranetResponse> {
	let answer: CodeAnswer | undefined;
	let refusedSlide: string | undefined;
	const onResponse = (response: HTTPResponse) => {
		const path = pathOf(response.url());
		if (path.endsWith(CODE_PATH)) {
			const status = response.status();
			response.text().then((text) => { answer ??= { status, text }; }, (error: unknown) => { answer ??= { error: `its answer was unreadable: ${String(error)}` }; });
		} else if (path === SLIDE_PATH) {
			response.text().then((text) => {
				const refusal = parseJsonRecord(text)?.Error;
				if (typeof refusal === "string" && refusal) refusedSlide = refusal;
				else if (response.status() < 200 || response.status() >= 300) refusedSlide = `HTTP ${response.status()}`;
			}, () => undefined);
		}
	};
	const onFailed = (request: HTTPRequest) => {
		if (pathOf(request.url()).endsWith(CODE_PATH)) answer ??= { error: `the code request failed: ${request.failure()?.errorText ?? "no reason"}` };
	};
	// The form renders after the page's own data loads, which can be after `networkidle2` (production 2026-12-09).
	for (const [selector, name] of [[EMAIL_FIELD, "email field"], [CODE_BUTTON, "code button"]] as const) {
		const shown = await page.waitForSelector(selector, { timeout: FORM_RENDER_TIMEOUT_MS }).then(() => true, () => false);
		if (!shown) throw new Error(`Eranet's form could not request a code: the page has no ${name}`);
	}
	page.on("response", onResponse);
	page.on("requestfailed", onFailed);
	try {
		const missing = await page.evaluate((address, fieldSelector, buttonSelector) => {
			const input = document.querySelector(fieldSelector) as HTMLInputElement | null;
			const button = document.querySelector(buttonSelector) as HTMLButtonElement | null;
			if (!input) return "email field";
			if (!button) return "code button";
			// The form is React's: set the value the way typing does, so its store holds it when the click reads it.
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, address);
			input.dispatchEvent(new Event("input", { bubbles: true }));
			button.click();
			return undefined;
		}, email, EMAIL_FIELD, CODE_BUTTON);
		if (missing) throw new Error(`Eranet's form could not request a code: the page has no ${missing}`);
		try {
			await waitForCaptchaOutcome(page, () => answer !== undefined, { label: "Eranet's code request", ...wait, timeoutMs: wait.timeoutMs ?? CODE_RESPONSE_TIMEOUT_MS });
		} catch (error) {
			if (refusedSlide && error instanceof Error) error.message += `; Eranet refused the slide: ${refusedSlide}`;
			throw error;
		}
	} finally {
		page.off("response", onResponse);
		page.off("requestfailed", onFailed);
	}
	if (!answer || "error" in answer) throw new Error(`Eranet's form could not request a code: ${answer && "error" in answer ? answer.error : "no answer"}`);
	return parsedResponse(CODE_PATH, answer.status, answer.text);
}

function parsedResponse(path: string, status: number, text: string): EranetResponse {
	const parsed = parseJsonRecord(text) as EranetResponse | undefined;
	if (status < 200 || status >= 300 || !parsed) throw new Error(`Eranet ${path} failed with HTTP ${status}: ${snippet(text)}`);
	return parsed;
}

/** A Fabric browser page on the form, over the reporting egress; its fetches carry the form's own session. */
export async function openEranetBrowserSession(): Promise<EranetSession> {
	const browser = await getBrowser("reporting");
	try {
		const page = await browser.defaultBrowserContext().newPage();
		await page.goto(ERANET_PROVIDER.reportPageUrl, { waitUntil: "networkidle2", timeout: 60_000 });
		const apiPath = new URL(ERANET_PROVIDER.apiBaseUrl).pathname;
		return {
			call: async (path, body) => {
				const result = await page.evaluate(async (url, request) => {
					let init: RequestInit;
					if ("json" in request) {
						init = { method: "POST", credentials: "include", headers: { Accept: "application/json", "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(request.json) };
					} else {
						const bytes = Uint8Array.from(atob(request.upload.base64), (character) => character.charCodeAt(0));
						const form = new FormData();
						form.append("type", request.upload.type);
						form.append("file", new Blob([bytes], { type: request.upload.mimeType }), request.upload.filename);
						init = { method: "POST", credentials: "include", headers: { Accept: "application/json" }, body: form };
					}
					const response = await fetch(url, init);
					return { status: response.status, text: await response.text() };
				}, `${apiPath}/${path}`, body);
				return parsedResponse(path, result.status, result.text);
			},
			requestCode: (email, signal) => requestEranetCodeOnPage(page, email, signal ? { signal } : {}),
			close: () => browser.close().catch(() => undefined),
		};
	} catch (error) {
		await browser.close().catch(() => undefined);
		throw error;
	}
}

export function errorOf(body: EranetResponse): string | undefined {
	const error = body.error ?? body.Error;
	return typeof error === "string" && error ? error : undefined;
}

export const eranetDraft = createDraft({
	definition: ERANET_PROVIDER,
	reasonPrefix: "eranet",
	targetTypes: ["domain"],
	targetReason: "eranet_requires_a_domain_target",
	read: storedEranetSubmissionPayload,
	input: ({ report, target, evidenceArtifacts, accessSteps }, stored: EranetSubmissionPayload | undefined, dependencies: EranetDependencies) => ({
		target: target.normalizedTarget,
		observedUrl: stored?.target.observedUrl ?? target.observedUrls[0] ?? "",
		description: report.description,
		...reportAccessOf({ report, accessSteps }),
		allegationCategory: report.allegationCategory,
		website: report.legalBrandUrl ?? abuseEmailCaseUrl(report.submissionId) ?? "",
		...(report.legalBrandUrl ? { legalBrandUrl: report.legalBrandUrl } : {}),
		phone: serviceContactPhone(dependencies.environment),
		evidence: evidenceReferenceOf(ERANET_EVIDENCE_CONTRACT, evidenceArtifacts, stored),
	}),
	admit: (_data, input) => {
		if (!input.observedUrl) return "eranet_requires_an_observed_url";
		if (!input.website) return "eranet_requires_a_reference_website";
		if (!input.evidence) return "eranet_requires_a_screenshot";
		if (!input.phone) throw new ProviderSubmissionNeedsHumanError("Eranet's complaint form requires a contact phone: set ABUSE_REPORTER_PHONE to the service's phone number in international format (+49 …).");
		return undefined;
	},
	build: buildEranetSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

/**
 * Before the marker: upload the screenshot and obtain the mailed code. An
 * uploaded file and a sent code file no complaint, so every failure here is
 * a safe retry.
 */
export async function prepareEranetExternalSubmission(context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof eranetDraft>, dependencies: EranetDependencies = {}): Promise<ProviderSubmissionPreflight> {
	const { bytes } = await evidenceFileOf(ERANET_EVIDENCE_CONTRACT, "Eranet", payload.evidence, data, dependencies);
	return withExclusive(ERANET_CODE_MAILBOX, context, () => withPreflight(() => (dependencies.openSession ?? openEranetBrowserSession)(), async (session) => {
		const files = [{ filename: payload.evidence.filename, mimeType: payload.evidence.mimeType, content: bytes }];
		const { screenshots, code } = await uploadAndRequestCode(session, ERANET_PROVIDER.evidence.uploadType, files, context.signal, dependencies);
		return { session, code, screenshots } satisfies EranetPreflightState;
	}), dependencies.leases ?? databaseLeases);
}

/**
 * What every Eranet form needs before its one filing request: the screenshots
 * uploaded under the form's upload type, and the code Eranet mails to the
 * reporter. Neither files anything, so a failure here is a safe retry.
 */
export async function uploadAndRequestCode(
	session: EranetSession,
	uploadType: string,
	files: ReadonlyArray<{ filename: string; mimeType: string; content: Buffer }>,
	signal: AbortSignal | undefined,
	dependencies: Pick<EranetDependencies, "readCode" | "now">,
): Promise<{ screenshots: string[]; code: string }> {
	const screenshots: string[] = [];
	for (const file of files) {
		const uploaded = await session.call("UploadFile", { upload: { type: uploadType, filename: file.filename, mimeType: file.mimeType, base64: file.content.toString("base64") } });
		const filename = uploaded.Data?.filename;
		if (errorOf(uploaded) || typeof filename !== "string" || !filename) throw new Error(`Eranet screenshot upload failed: ${errorOf(uploaded) ?? "no file name returned"}`);
		screenshots.push(filename);
	}
	const requestedAt = (dependencies.now ?? (() => new Date()))();
	// A refused slider token (`InvaildAbuseDomain.VerifyCodeError`) sent nothing either: a safe retry.
	const sent = await session.requestCode(ERANET_PROVIDER.reporter.email, signal);
	if (errorOf(sent)) throw new Error(`Eranet did not send its verification code: ${errorOf(sent)}`);
	const code = await (dependencies.readCode ?? mailedCodeReader(ERANET_PROVIDER.codeMail))(requestedAt, signal);
	return { screenshots, code };
}

function complaintBody(payload: EranetSubmissionPayload, state: EranetPreflightState): Record<string, unknown> {
	return {
		Email: ERANET_PROVIDER.reporter.email,
		Code: state.code,
		DomainNames: [{ Domain: payload.target.domain, Link: payload.target.observedUrl }],
		ComplaintType: "phishing",
		SubTypes: payload.report.subTypes.join(","),
		Description: payload.report.description,
		Screenshot: state.screenshots,
		ContactType: ERANET_PROVIDER.reporter.contactType,
		Name: "",
		Phone: payload.reporter.phone,
		Certificate: "",
		Proof: "",
		Agent: false,
		AgentName: "",
		AgentPhone: "",
		AgentCertificate: "",
		Commission: "",
		Website: payload.report.website,
	};
}

/** The one irreversible call: CreateComplaint with the pinned draft and the preflight code. */
export async function submitEranetSubmission(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight): Promise<ProviderSubmissionSuccess> {
	const payload = eranetDraft.stored(context);
	const state = preparedState<EranetPreflightState>(preflight, (candidate) => !!candidate.session && typeof candidate.code === "string" && /^\d{6}$/.test(candidate.code) && Array.isArray(candidate.screenshots), "Eranet submission requires a prepared verification code and its browser session.");
	const created = await state.session.call("CreateComplaint", { json: complaintBody(payload, state) });
	const error = errorOf(created);
	// Eranet names every rejection; a named error filed nothing.
	if (error) throw codeRefusal(ERANET_PROVIDER.codeMail, error, CODE_REFUSAL) ?? new ProviderSubmissionRejectedError(`Eranet rejected the report: ${error}`);
	const orderNo = created.Data?.OrderNo;
	return {
		...(typeof orderNo === "string" && orderNo ? { confirmationId: orderNo } : {}),
		confirmationText: `Eranet accepted the report${typeof orderNo === "string" && orderNo ? ` (receipt ${orderNo})` : ""}.`,
		finalUrl: ERANET_PROVIDER.reportPageUrl,
		submittedTargets: [payload.target.host],
	};
}
