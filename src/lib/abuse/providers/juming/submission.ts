import type { Page } from "rebrowser-puppeteer-core";

import { getBrowser } from "../../../browser";
import { waitForCaptchaOutcome, type CaptchaWaitOptions } from "../../../browser/captcha_state";
import { serviceContactPhone } from "../../../network/service_identity";
import { snippet } from "../../../util/text";
import { parseJsonRecord } from "../../../util/values";
import { abuseEmailCaseUrl } from "../../mail/draft";
import { createDraft, reportAccessOf, type RouteDeps, type VerifiedOf } from "../kit/draft";
import { evidenceFileOf, evidenceReferenceOf, type EvidenceDependencies } from "../kit/evidence";
import { databaseLeases, withExclusive, type Leases } from "../kit/exclusive";
import { codeMailbox, codeRefusal, mailedCodeReader, type MailedCodeReader } from "../kit/mailed_code";
import { preparedState, withPreflight } from "../kit/session";
import { ProviderSubmissionNeedsHumanError, ProviderSubmissionRejectedError, type ProviderSubmissionContext, type ProviderSubmissionPreflight, type ProviderSubmissionSuccess } from "../submission_contracts";
import { JUMING_PROVIDER } from "./definition";
import { buildJumingSubmissionPayload, JUMING_EVIDENCE_CONTRACT, storedJumingSubmissionPayload, type JumingSubmissionPayload } from "./payload";

/** Juming's form API answers HTTP 200 with `code` 1 (sometimes "1") on success; anything else names the failure in `msg`. */
export type JumingResponse = { code?: number | string; msg?: string; data?: unknown };

export type JumingUpload = { filename: string; mimeType: string; base64: string };

/**
 * One visitor session on Juming's form page. The code request needs the
 * token of the page's own slider, which lives in the page's script scope, so
 * every call runs there, exactly as the form makes it.
 */
export type JumingSession = {
	post(path: string, data: Record<string, string>): Promise<JumingResponse>;
	upload(file: JumingUpload): Promise<JumingResponse>;
	/** Ask for the mailed code; the browser's solver passes the form's slider on the way. */
	requestCode(email: string, signal?: AbortSignal): Promise<JumingResponse>;
	close(): Promise<void>;
};

export type JumingDependencies = RouteDeps & {
	openSession?: () => Promise<JumingSession>;
	readCode?: MailedCodeReader;
	getArtifact?: EvidenceDependencies["getArtifact"];
	now?: () => Date;
	/** Who holds the code mailbox (`codeMailbox`). */
	leases?: Leases;
	environment?: Readonly<Record<string, string | undefined>>;
};

/**
 * Juming's refusal of the code `tj_zxts` carried: "抱歉！邮箱验证码不正确或已失效"
 * (code -1, production 2026-12-06: two runs requested codes two seconds
 * apart and the second voided the first's), or "验证码错误".
 */
const CODE_REFUSAL = /验证码不正确|验证码已失效|验证码错误/;

type JumingPreflightState = { session: JumingSession; code: string; files: string[] };

/**
 * How long the code request may take: Fabric's `juming-slider` adapter passes
 * the slider, and the page posts the request about 7 s after its popup opened
 * (production, 2026-12-06).
 */
const CODE_RESPONSE_TIMEOUT_MS = 60_000;

/** Where the form posts: its code request, its screenshot upload and its complaint. */
const CODE_PATH = "/qt/zxts_fayxyz";
const UPLOAD_PATH = "/qt/jubao";
const COMPLAINT_PATH = "/qt/tj_zxts";

export function jumingSucceeded(response: JumingResponse): boolean {
	return String(response.code) === "1";
}

function failure(response: JumingResponse): string {
	return `${response.msg || "no message"} (code ${String(response.code ?? "none")})`;
}

function parsedResponse(path: string, status: number, text: string): JumingResponse {
	const parsed = parseJsonRecord(text) as JumingResponse | undefined;
	if (status < 200 || status >= 300 || !parsed) throw new Error(`Juming ${path} failed with HTTP ${status}: ${snippet(text)}`);
	return parsed;
}

type CodeWindow = { __jumingCode?: { status: number; text: string } | { error: string } };
type LayuiJquery = ((selector: unknown) => {
	length: number;
	val(value: string): unknown;
	trigger(event: string): unknown;
	off(events: string): { on(events: string, handler: (event: unknown, xhr: XMLHttpRequest, settings: { url?: string }) => void): unknown };
}) & { ajax(options: Record<string, unknown>): void };

/**
 * Click the form's "发送验证码" (`.jb_fsyzm`) once. Without a token it opens
 * the slider; once Fabric's solver passes it, the page stores `yzm_tlyz`,
 * closes the popup and clicks the button itself, which posts the code
 * request. A second click of ours would open a second slider, and leaving the
 * page while the solver works would lose it, so the page is only watched. The
 * answer is the first code request jQuery completes: `code` 1 sent the mail,
 * `-113` is a refused slider token (the page reopens the slider, which nobody
 * solves again), so it ends the wait like any other refusal, a safe retry.
 * The solver giving up (`data-captcha-state="failed"`) throws at once.
 */
export async function requestJumingCodeOnPage(page: Pick<Page, "evaluate">, email: string, wait: Omit<CaptchaWaitOptions, "label" | "timeoutMs"> & { timeoutMs?: number } = {}): Promise<JumingResponse> {
	await page.evaluate((address, path) => {
		const target = window as unknown as CodeWindow & { layui?: { jquery?: LayuiJquery } };
		target.__jumingCode = undefined;
		const jquery = target.layui?.jquery;
		if (!jquery) {
			target.__jumingCode = { error: "the page has no jQuery" };
			return;
		}
		const button = jquery(".jb_fsyzm");
		if (button.length === 0) {
			target.__jumingCode = { error: "the page has no code button" };
			return;
		}
		jquery(document).off("ajaxComplete.jumingCode").on("ajaxComplete.jumingCode", (_event, xhr, settings) => {
			if (!String(settings.url ?? "").endsWith(path) || target.__jumingCode) return;
			target.__jumingCode = { status: xhr.status, text: xhr.responseText ?? "" };
		});
		jquery("input[name=email]").val(address);
		button.trigger("click");
	}, email, CODE_PATH);
	let answer: CodeWindow["__jumingCode"];
	// A look that fails (the page navigating under it) is no answer yet.
	const answered = async () => (answer = await page.evaluate(() => (window as unknown as CodeWindow).__jumingCode).catch(() => undefined)) !== undefined;
	await waitForCaptchaOutcome(page, answered, { label: "Juming's code request", ...wait, timeoutMs: wait.timeoutMs ?? CODE_RESPONSE_TIMEOUT_MS });
	if (!answer || "error" in answer) throw new Error(`Juming's form could not request a code: ${answer && "error" in answer ? answer.error : "no answer"}`);
	return parsedResponse(CODE_PATH, answer.status, answer.text);
}

/** A Fabric browser page on the form, over the reporting egress. */
async function openJumingBrowserSession(): Promise<JumingSession> {
	const browser = await getBrowser("reporting");
	try {
		const page = await browser.defaultBrowserContext().newPage();
		await page.goto(JUMING_PROVIDER.pageUrl, { waitUntil: "networkidle2", timeout: 60_000 });
		return {
			post: async (path, data) => {
				const result = await page.evaluate((url, body) => new Promise<{ status: number; text: string }>((resolve) => {
					const jquery = (window as unknown as { layui?: { jquery?: LayuiJquery } }).layui?.jquery;
					if (!jquery) {
						resolve({ status: 0, text: "the page has no jQuery" });
						return;
					}
					jquery.ajax({
						url,
						type: "post",
						data: body,
						dataType: "text",
						timeout: 120_000,
						success: (text: string, _status: string, xhr: XMLHttpRequest) => resolve({ status: xhr.status, text }),
						error: (xhr: XMLHttpRequest) => resolve({ status: xhr.status, text: xhr.responseText ?? "" }),
					});
				}), path, data);
				return parsedResponse(path, result.status, result.text);
			},
			upload: async (file) => {
				// The form's layui upload: the file under `file`, with its fixed `zd` and `sc`.
				const result = await page.evaluate(async (url, upload) => {
					const bytes = Uint8Array.from(atob(upload.base64), (character) => character.charCodeAt(0));
					const form = new FormData();
					form.append("zd", "file");
					form.append("sc", "1");
					form.append("file", new Blob([bytes], { type: upload.mimeType }), upload.filename);
					const response = await fetch(url, { method: "POST", credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest" }, body: form });
					return { status: response.status, text: await response.text() };
				}, UPLOAD_PATH, file);
				return parsedResponse(UPLOAD_PATH, result.status, result.text);
			},
			requestCode: (email, signal) => requestJumingCodeOnPage(page, email, signal ? { signal } : {}),
			close: () => browser.close().catch(() => undefined),
		};
	} catch (error) {
		await browser.close().catch(() => undefined);
		throw error;
	}
}

export const jumingDraft = createDraft({
	definition: JUMING_PROVIDER,
	reasonPrefix: "juming",
	targetTypes: ["domain"],
	targetReason: "juming_requires_a_domain_target",
	read: storedJumingSubmissionPayload,
	input: ({ report, target, evidenceArtifacts, accessSteps }, stored: JumingSubmissionPayload | undefined, dependencies: JumingDependencies) => ({
		target: target.normalizedTarget,
		observedUrl: stored?.target.observedUrl ?? target.observedUrls[0] ?? "",
		description: report.description,
		...reportAccessOf({ report, accessSteps }),
		allegationCategory: report.allegationCategory,
		// The imitated brand's site, or for a page that imitates none the case page holding the evidence.
		legitimateWebsite: report.legalBrandUrl ?? abuseEmailCaseUrl(report.submissionId) ?? "",
		phone: serviceContactPhone(dependencies.environment),
		evidence: evidenceReferenceOf(JUMING_EVIDENCE_CONTRACT, evidenceArtifacts, stored),
	}),
	admit: (_data, input) => {
		if (!input.observedUrl) return "juming_requires_an_observed_url";
		if (!input.legitimateWebsite) return "juming_requires_a_reference_website";
		if (!input.evidence) return "juming_requires_a_screenshot";
		if (!input.phone) throw new ProviderSubmissionNeedsHumanError("Juming's complaint form requires a contact phone: set ABUSE_REPORTER_PHONE to the service's phone number in international format (+49 …).");
		return undefined;
	},
	build: buildJumingSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

/**
 * Before the marker: upload the screenshot, pass the slider, and read the
 * mailed code. An uploaded file and a sent code file no complaint, so every
 * failure here is a safe retry.
 */
export async function prepareJumingExternalSubmission(context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof jumingDraft>, dependencies: JumingDependencies = {}): Promise<ProviderSubmissionPreflight> {
	const { bytes } = await evidenceFileOf(JUMING_EVIDENCE_CONTRACT, "Juming", payload.evidence, data, dependencies);
	return withExclusive(codeMailbox(JUMING_PROVIDER.codeMail, JUMING_PROVIDER.reporter.email), context, () => withPreflight(dependencies.openSession ?? openJumingBrowserSession, async (session) => {
		const uploaded = await session.upload({ filename: payload.evidence.filename, mimeType: payload.evidence.mimeType, base64: bytes.toString("base64") });
		if (!jumingSucceeded(uploaded) || typeof uploaded.data !== "string" || !uploaded.data) throw new Error(`Juming screenshot upload failed: ${failure(uploaded)}`);
		const requestedAt = (dependencies.now ?? (() => new Date()))();
		const sent = await session.requestCode(JUMING_PROVIDER.reporter.email, context.signal);
		if (!jumingSucceeded(sent)) throw new Error(`Juming did not send its verification code: ${failure(sent)}`);
		const code = await (dependencies.readCode ?? mailedCodeReader(JUMING_PROVIDER.codeMail))(requestedAt, context.signal);
		return { session, code, files: [uploaded.data] } satisfies JumingPreflightState;
	}), dependencies.leases ?? databaseLeases);
}

/** `tj_zxts`'s fields, as the form's layui submit handler collects them (array fields numbered by their position on the page). */
export function jumingComplaintBody(payload: JumingSubmissionPayload, code: string, files: readonly string[]): Record<string, string> {
	const category = JUMING_PROVIDER.categories[payload.report.kind];
	return {
		sf: String(JUMING_PROVIDER.reporterType),
		tslx: String(JUMING_PROVIDER.complaintGroup),
		email: JUMING_PROVIDER.reporter.email,
		code,
		lxdh: payload.reporter.phone,
		[`jblx[${JUMING_PROVIDER.categoryOptions.indexOf(category)}]`]: category,
		sm: payload.report.description,
		hfwz: payload.report.legitimateWebsite,
		file: "",
		...Object.fromEntries(files.map((file, index) => [`jbym_fj[${index}]`, file])),
		// Each reported domain with its link, as the form's domain rows join them.
		yms_info: JSON.stringify({ [payload.target.domain]: payload.target.observedUrl }),
	};
}

/** The one irreversible call: `tj_zxts` with the pinned draft and the preflight's code and upload. */
export async function submitJumingSubmission(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight): Promise<ProviderSubmissionSuccess> {
	const payload = jumingDraft.stored(context);
	const state = preparedState<JumingPreflightState>(preflight, (candidate) => !!candidate.session && typeof candidate.code === "string" && !!candidate.code && Array.isArray(candidate.files) && candidate.files.length > 0, "Juming submission requires a prepared verification code, an uploaded screenshot, and its browser session.");
	const created = await state.session.post(COMPLAINT_PATH, jumingComplaintBody(payload, state.code, state.files));
	// Juming names every refusal; a named refusal filed nothing.
	if (!jumingSucceeded(created)) throw codeRefusal(JUMING_PROVIDER.codeMail, failure(created), CODE_REFUSAL) ?? new ProviderSubmissionRejectedError(`Juming rejected the report: ${failure(created)}`);
	// "投诉案件回执编号<data>": the receipt number the complaint is tracked by.
	const receipt = typeof created.data === "string" || typeof created.data === "number" ? String(created.data) : "";
	return {
		...(receipt ? { confirmationId: receipt } : {}),
		confirmationText: `Juming accepted the complaint${receipt ? ` (receipt ${receipt})` : ""}.`,
		finalUrl: JUMING_PROVIDER.pageUrl,
		submittedTargets: [payload.target.host],
	};
}
