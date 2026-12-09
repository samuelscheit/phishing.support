import type { Page } from "rebrowser-puppeteer-core";

import { getBrowser } from "../../../browser";
import { waitForCaptchaOutcome } from "../../../browser/captcha_state";
import { buildTechnicalEvidenceSections, renderStatementPdf, renderStatementPngPages, type StatementDocument } from "../../../evidence/statement_render";
import { asRecord, parseJsonRecord } from "../../../util/values";
import type { RegistrarTarget } from "../kit/stored";
import { abuseEmailCaseUrl } from "../../mail/draft";
import { createDraft, reportAccessOf, type VerifiedOf, type RouteDeps } from "../kit/draft";
import { evidenceReferenceOf, evidenceFileOf, selectProviderEvidenceImageArtifacts, type EvidenceDependencies } from "../kit/evidence";
import { preparedState, withPreflight } from "../kit/session";
import { snippet } from "../../../util/text";
import { sleep as realSleep, type Sleep } from "../../../util/sleep";
import { databaseLeases, withExclusive, type Leases } from "../kit/exclusive";
import { codeMailbox, codeRefusal, mailedCodeReader, type MailedCodeReader } from "../kit/mailed_code";
import {
	ProviderSubmissionDuplicateError,
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionRejectedError,
	ProviderSubmissionRetryLaterError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
	type ProviderSubmittedAttachment,
} from "../submission_contracts";
import { GNAME_PROVIDER, gnameReporter, type GnameComplaintKind, type GnameReporter } from "./definition";
import {
	buildGnameSubmissionPayload,
	gnameDomainEntry,
	GNAME_EVIDENCE_CONTRACT,
	storedGnameSubmissionPayload,
	type GnameSubmissionPayload,
} from "./payload";

/**
 * GNAME's API answers HTTP 200 with `code` 1 on success (sometimes the string
 * "1"); anything else names the failure in `msg`. `-2` lists per-domain
 * refusals in `data`, `-105001` asks for the slider.
 */
export type GnameResponse = { code?: number | string; msg?: string; data?: unknown };

export type GnameUpload = { filename: string; mimeType: string; base64: string };

/**
 * One visitor session on GNAME's form page. The form's calls carry its
 * session cookie and a rotating upload token (`UINFO.csrf_token`) only a page
 * on www.gname.com holds, so every call runs there, through the page's own
 * jQuery, exactly as the form makes it.
 */
export type GnameSession = {
	post(path: string, data: Record<string, unknown>): Promise<GnameResponse>;
	upload(lx: number, file: GnameUpload, fieldName?: string): Promise<GnameResponse>;
	/** Ask for the mailed code; the browser's solver passes the form's slider when it demands one. */
	requestCode(email: string, signal?: AbortSignal): Promise<GnameResponse>;
	close(): Promise<void>;
};

export type GnameDependencies = RouteDeps & {
	openSession?: (kind: GnameComplaintKind) => Promise<GnameSession>;
	readCode?: MailedCodeReader;
	getArtifact?: EvidenceDependencies["getArtifact"];
	renderEvidencePdf?: (document: StatementDocument) => Promise<Buffer>;
	renderEvidencePngs?: (document: StatementDocument, options: { maxPages: number; maxBytesPerPage: number }) => Promise<Buffer[]>;
	now?: () => Date;
	/** Waits out GNAME's code cooldown. */
	sleep?: Sleep;
	/** Who holds the reporter mailbox (`codeMailbox`). */
	leases?: Leases;
	/** Where `GNAME_REPORTER_EMAIL` is read from. */
	environment?: Readonly<Record<string, string | undefined>>;
};

/** The complaint is filed under the mailbox the code went to: GNAME checks the code against it. */
type GnamePreflightState = { session: GnameSession; code: string; pics: string[]; zmwj?: string[]; submittedAttachments?: ProviderSubmittedAttachment[]; reporter: GnameReporter };

/** GNAME's initial form (`ymjt` / `pics`) accepts up to 15 images (≤ 2 MB each); `zmwj` accepts PDFs up to 10 MB. */
const MAX_INITIAL_PICS = 15;
const MAX_EVIDENCE_CARD_PAGES = 2;
const MAX_ZMWJ_PDF_BYTES = 10 * 1024 * 1024;

/** How long `send_email` may take to answer, the browser's solver passing its slider (refused tracks included) on the way. */
const CODE_RESPONSE_TIMEOUT_MS = 120_000;

/**
 * GNAME sends one code per mailbox a minute: a second request meanwhile is
 * answered "Email has been sent, please click send after N seconds" or "The
 * request operation is too frequent" (code -1). Production 2026-12-06: the
 * external lane's two slots filed seven refiled routes at once through the
 * one reporter mailbox, and five spent all their attempts on these answers.
 * One submission at a time now holds the mailbox (`codeMailbox`); the cooldown
 * left by the one before is waited out here, between at most this many requests.
 */
const CODE_REQUESTS = 3;
/** GNAME names its cooldown in seconds, up to 60; a longer one waits in the queue, not in a browser. */
const MAX_COOLDOWN_WAIT_MS = 2 * 60_000;
/** Its cooldown runs by its own clock: a little more than it names. */
const COOLDOWN_MARGIN_MS = 2_000;
/** "Too frequent" names no time: the job waits in the queue. */
const TOO_FREQUENT_RETRY_AFTER_MS = 10 * 60_000;

/**
 * GNAME's refusal to send a code for now: how long it asks to wait, when it
 * names it, else `null` (it names no time). Undefined for any other answer.
 */
export function gnameCodeCooldownMs(response: GnameResponse): number | null | undefined {
	if (gnameSucceeded(response)) return undefined;
	const message = response.msg ?? "";
	const seconds = /please click send after (\d{1,5}) seconds?/i.exec(message)?.[1];
	if (seconds !== undefined) return Number(seconds) * 1_000 + COOLDOWN_MARGIN_MS;
	return /request operation is too frequent/i.test(message) ? null : undefined;
}

/**
 * Ask GNAME to mail its code, waiting out the cooldown it names (a code sent
 * moments ago, to an earlier holder of the mailbox or this run's own earlier
 * attempt). Returns when the request was sent: the code reader looks for a
 * code from then on. A cooldown it names no time for, or one that outlasts
 * the requests, waits in the queue and spends none of the job's attempts.
 */
async function requestGnameCode(session: GnameSession, email: string, context: ProviderSubmissionContext, now: () => Date, sleep: Sleep): Promise<Date> {
	for (let request = 1; ; request++) {
		const requestedAt = now();
		const sent = await session.requestCode(email, context.signal);
		if (gnameSucceeded(sent)) return requestedAt;
		const cooldownMs = gnameCodeCooldownMs(sent);
		if (cooldownMs === undefined) throw new Error(`GNAME did not send its verification code: ${gnameFailure(sent)}`);
		if (cooldownMs === null || cooldownMs > MAX_COOLDOWN_WAIT_MS || request >= CODE_REQUESTS) {
			throw new ProviderSubmissionRetryLaterError(`GNAME did not send its verification code yet: ${gnameFailure(sent)}`, cooldownMs ?? TOO_FREQUENT_RETRY_AFTER_MS);
		}
		await sleep(cooldownMs);
		context.signal?.throwIfAborted();
	}
}

export function gnameSucceeded(response: GnameResponse): boolean {
	return String(response.code) === "1";
}

export function gnameFailure(response: GnameResponse): string {
	return `${response.msg || "no message"} (code ${String(response.code ?? "none")})`;
}

export function parseGnameResponse(path: string, status: number, text: string): GnameResponse {
	const parsed = parseJsonRecord(text) as GnameResponse | undefined;
	if (status < 200 || status >= 300 || !parsed) throw new Error(`GNAME ${path} failed with HTTP ${status}: ${snippet(text)}`);
	return parsed;
}

/** Issue a POST through the page's own jQuery so cookies and nested form encoding match `lyts.js`. */
export async function postOnGnamePage(page: Page, path: string, data: Record<string, unknown>): Promise<GnameResponse> {
	const result = await page.evaluate((url, body) => new Promise<{ status: number; text: string }>((resolve) => {
		const jquery = (window as unknown as { layui?: { $?: { ajax(options: Record<string, unknown>): void } } }).layui?.$;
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
	return parseGnameResponse(path, result.status, result.text);
}

/** Upload one evidence file to `/request/lyts_upfile2`, rotating `UINFO.csrf_token` as `lyts.js` does. */
export async function uploadOnGnamePage(page: Page, lx: number | string, fieldName: string, file: GnameUpload): Promise<GnameResponse> {
	const result = await page.evaluate(async (complaintType, wj, upload) => {
		const holder = window as unknown as { UINFO?: { csrf_token?: string } };
		const bytes = Uint8Array.from(atob(upload.base64), (character) => character.charCodeAt(0));
		const form = new FormData();
		form.append("file", new Blob([bytes], { type: upload.mimeType }), upload.filename);
		form.append("wj", wj);
		form.append("lx", String(complaintType));
		form.append("uptoken", holder.UINFO?.csrf_token ?? "");
		const response = await fetch("/request/lyts_upfile2", { method: "POST", credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest" }, body: form });
		const text = await response.text();
		// The form keeps the token each upload hands back for the next one.
		try {
			const token = JSON.parse(text)?.data?.uptoken;
			if (typeof token === "string" && holder.UINFO) holder.UINFO.csrf_token = token;
		} catch {
			// Reported below.
		}
		return { status: response.status, text };
	}, lx, fieldName, file);
	return parseGnameResponse("lyts_upfile2", result.status, result.text);
}

type CodeWindow = { __gnameCode?: GnameResponse | { error: string } };

/**
 * The form's own `send_email`: it posts, meets `-105001`, opens the slider,
 * and posts again with the slider's token. The browser's solver drags the
 * slider (again, if the widget refuses a track); the answer is whatever
 * `send_email` finally hands its callback.
 */
async function requestGnameCodeOnPage(page: Page, email: string, signal: AbortSignal | undefined, timeoutMs = CODE_RESPONSE_TIMEOUT_MS): Promise<GnameResponse> {
	await page.evaluate((address) => {
		const target = window as unknown as CodeWindow & { send_email?: (element: Element, data: Record<string, string>, callback: (response: unknown) => void) => void };
		target.__gnameCode = undefined;
		if (typeof target.send_email !== "function") {
			target.__gnameCode = { error: "the page has no send_email" };
			return;
		}
		target.send_email(document.body, { lx: "lyts", email: address }, (response) => {
			target.__gnameCode = response as GnameResponse;
		});
	}, email);
	let response: GnameResponse | { error: string } | undefined;
	// A look that fails (the page navigating under it) is no answer yet.
	const answered = async () => (response = await page.evaluate(() => (window as unknown as CodeWindow).__gnameCode).catch(() => undefined)) !== undefined;
	await waitForCaptchaOutcome(page, answered, { label: "GNAME's code request", timeoutMs, ...(signal ? { signal } : {}) });
	if (!response || "error" in response) throw new Error(`GNAME's form could not request a code: ${response?.error ?? "no answer"}`);
	return response;
}

/** A Fabric browser page on the form for this complaint type, over the reporting egress. */
async function openGnameBrowserSession(kind: GnameComplaintKind): Promise<GnameSession> {
	const browser = await getBrowser("reporting");
	try {
		const page = await browser.defaultBrowserContext().newPage();
		await page.goto(GNAME_PROVIDER.complaintTypes[kind].pageUrl, { waitUntil: "networkidle2", timeout: 60_000 });
		return {
			post: (path, data) => postOnGnamePage(page, path, data),
			upload: (lx, file, fieldName = "pics") => uploadOnGnamePage(page, lx, fieldName, file),
			requestCode: (email, signal) => requestGnameCodeOnPage(page, email, signal),
			close: () => browser.close().catch(() => undefined),
		};
	} catch (error) {
		await browser.close().catch(() => undefined);
		throw error;
	}
}

export const gnameDraft = createDraft({
	definition: GNAME_PROVIDER,
	reasonPrefix: "gname",
	targetTypes: ["domain"],
	targetReason: "gname_requires_a_domain_target",
	read: storedGnameSubmissionPayload,
	input: ({ report, target, evidenceArtifacts, accessSteps }, stored: GnameSubmissionPayload | undefined) => ({
		target: target.normalizedTarget,
		observedUrl: stored?.target.observedUrl ?? target.observedUrls[0] ?? "",
		description: report.description,
		...reportAccessOf({ report, accessSteps }),
		allegationCategory: report.allegationCategory,
		// The imitated brand's site, or for a page that imitates none the case page holding the evidence.
		legalBrandUrl: report.legalBrandUrl ?? abuseEmailCaseUrl(report.submissionId) ?? "",
		evidence: evidenceReferenceOf(GNAME_EVIDENCE_CONTRACT, evidenceArtifacts, stored),
	}),
	admit: (_data, input) => !input.observedUrl ? "gname_requires_an_observed_url" : !input.legalBrandUrl ? "gname_requires_a_reference_website" : !input.evidence ? "gname_requires_a_screenshot" : undefined,
	build: buildGnameSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

/**
 * Before the marker: upload the screenshot, pass the slider, and read the
 * mailed code. An uploaded file and a sent code file no complaint, so every
 * failure here is a safe retry.
 */
export async function prepareGnameExternalSubmission(context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof gnameDraft>, dependencies: GnameDependencies = {}): Promise<ProviderSubmissionPreflight> {
	// A route resolved while the mailbox was configured outlives its removal; no code could reach it.
	const reporter = gnameReporter(dependencies.environment);
	if (!reporter) throw new ProviderSubmissionNeedsHumanError("GNAME mails its verification code only to a mainstream mail provider, and GNAME_REPORTER_EMAIL names none.");
	const { bytes } = await evidenceFileOf(GNAME_EVIDENCE_CONTRACT, "GNAME", payload.evidence, data, dependencies);
	const extraScreenshots = selectProviderEvidenceImageArtifacts(data.evidenceArtifacts, GNAME_EVIDENCE_CONTRACT, MAX_INITIAL_PICS)
		.filter((reference) => reference.sha256 !== payload.evidence.sha256)
		.flatMap((reference) => {
			const artifact = data.evidenceArtifacts.find((candidate) => candidate.id.toString() === reference.artifactId);
			if (!artifact) return [];
			const content = Buffer.from(artifact.blob);
			return [{ filename: reference.filename, displayFilename: artifact.name, mimeType: reference.mimeType, content, base64: content.toString("base64") }];
		});
	const jsonEvidence = data.evidenceArtifacts
		.filter((artifact) => artifact.kind === "user_evidence_original" && artifact.mimeType === "application/json")
		.map((artifact) => ({ filename: artifact.name, mimeType: artifact.mimeType, content: Buffer.from(artifact.blob) }));
	const caseUrl = abuseEmailCaseUrl(data.report.submissionId);
	const wantsDossierPdf = payload.report.kind === "malware" && (jsonEvidence.length > 0 || data.report.description.length > GNAME_PROVIDER.maximumDescriptionLength);
	const wantsEvidenceCards = jsonEvidence.length > 0;
	const technicalDocument: StatementDocument | undefined = (wantsDossierPdf || wantsEvidenceCards)
		? {
			title: `Abuse Evidence Report - ${payload.target.host}`,
			subtitle: `${payload.report.kind === "malware" ? "Malware / Drive-by Exploit" : "Phishing / Fraud"} · phishing.support`,
			body: data.report.description,
			sections: buildTechnicalEvidenceSections({
				caseUrl,
				target: payload.target.host,
				observedUrls: data.target.observedUrls,
				userAgent: data.report.reportedUserAgent,
				attachments: jsonEvidence,
			}),
		}
		: undefined;
	const { lx } = GNAME_PROVIDER.complaintTypes[payload.report.kind];
	const now = dependencies.now ?? (() => new Date());
	const sleep = dependencies.sleep ?? ((ms: number) => realSleep(ms, context.signal));
	return withExclusive(codeMailbox(GNAME_PROVIDER.codeMail, reporter.email), context, () => withPreflight(() => (dependencies.openSession ?? openGnameBrowserSession)(payload.report.kind), async (session) => {
		const uploaded = await session.upload(lx, { filename: payload.evidence.filename, mimeType: payload.evidence.mimeType, base64: bytes.toString("base64") });
		const path = asRecord(uploaded.data)?.path;
		if (!gnameSucceeded(uploaded) || typeof path !== "string" || !path) throw new Error(`GNAME screenshot upload failed: ${gnameFailure(uploaded)}`);
		const pics = [path];
		const submittedAttachments: ProviderSubmittedAttachment[] = [];

		// Upload additional captured screenshots (best-effort within GNAME's 15-image cap).
		for (const extra of extraScreenshots) {
			if (pics.length >= MAX_INITIAL_PICS) break;
			const extraUploaded = await session.upload(lx, { filename: extra.filename, mimeType: extra.mimeType, base64: extra.base64 }).catch(() => undefined);
			const extraPath = extraUploaded && gnameSucceeded(extraUploaded) ? asRecord(extraUploaded.data)?.path : undefined;
			if (typeof extraPath === "string" && extraPath) {
				pics.push(extraPath);
				submittedAttachments.push({ filename: extra.displayFilename, mimeType: extra.mimeType, content: extra.content });
			}
		}

		// For hidden-frame / offered-download malware where the page screenshot may show only a decoy,
		// render visual evidence sheets into `pics` so the reviewer sees the code/IOCs in the gallery.
		if (wantsEvidenceCards && technicalDocument && pics.length < MAX_INITIAL_PICS) {
			const maxPages = Math.min(MAX_EVIDENCE_CARD_PAGES, MAX_INITIAL_PICS - pics.length);
			const cards = await (dependencies.renderEvidencePngs ?? renderStatementPngPages)(technicalDocument, {
				maxPages,
				maxBytesPerPage: GNAME_PROVIDER.evidence.maximumBytes,
			}).catch(() => []);
			for (let index = 0; index < cards.length && pics.length < MAX_INITIAL_PICS; index++) {
				const card = cards[index]!;
				if (!card.byteLength || card.byteLength > GNAME_PROVIDER.evidence.maximumBytes) continue;
				const filename = `technical-evidence-${index + 1}.png`;
				const cardUploaded = await session.upload(lx, {
					filename,
					mimeType: "image/png",
					base64: card.toString("base64"),
				}).catch(() => undefined);
				const cardPath = cardUploaded && gnameSucceeded(cardUploaded) ? asRecord(cardUploaded.data)?.path : undefined;
				if (typeof cardPath === "string" && cardPath) {
					pics.push(cardPath);
					submittedAttachments.push({ filename, mimeType: "image/png", content: card });
				}
			}
		}

		// For `lx: 7` ("Other issue"), GNAME's form offers `zmwj` (PDF up to 10 MB): attach the full un-truncated dossier.
		const zmwj: string[] = [];
		if (wantsDossierPdf && technicalDocument) {
			const pdf = await (dependencies.renderEvidencePdf ?? renderStatementPdf)(technicalDocument).catch(() => undefined);
			if (pdf && pdf.byteLength > 0 && pdf.byteLength <= MAX_ZMWJ_PDF_BYTES) {
				const pdfUploaded = await session.upload(lx, {
					filename: "evidence-dossier.pdf",
					mimeType: "application/pdf",
					base64: pdf.toString("base64"),
				}, "zmwj").catch(() => undefined);
				const pdfPath = pdfUploaded && gnameSucceeded(pdfUploaded) ? asRecord(pdfUploaded.data)?.path : undefined;
				if (typeof pdfPath === "string" && pdfPath) {
					zmwj.push(pdfPath);
					submittedAttachments.push({ filename: "evidence-dossier.pdf", mimeType: "application/pdf", content: pdf });
				}
			}
		}

		const requestedAt = await requestGnameCode(session, reporter.email, context, now, sleep);
		const code = await (dependencies.readCode ?? mailedCodeReader(GNAME_PROVIDER.codeMail))(requestedAt, context.signal);
		return { session, code, pics, ...(zmwj.length ? { zmwj } : {}), ...(submittedAttachments.length ? { submittedAttachments } : {}), reporter } satisfies GnamePreflightState;
	}), dependencies.leases ?? databaseLeases);
}

/** `lyts_add`'s fields, as the form's submit handler sends them (`lyts.js`). */
export function gnameComplaintBody(payload: GnameSubmissionPayload, code: string, pics: readonly string[], reporter: GnameReporter, zmwj: readonly string[] = []): Record<string, unknown> {
	const type = GNAME_PROVIDER.complaintTypes[payload.report.kind];
	return {
		lx: type.lx,
		sm: payload.report.description,
		...(zmwj.length > 0 ? { files: { zmwj: [...zmwj] } } : { zmwj: "" }),
		...(type.legalBrandUrl ? { wzdz: payload.report.legalBrandUrl } : {}),
		name: reporter.name,
		email: reporter.email,
		eyzm: code,
		ymlb: [gnameDomainEntry(payload.target)],
		pics: [...pics],
	};
}

type DomainRefusal = { domain: string; reason: string };

/** `-2`'s per-domain refusals: `data` lists `{ ym, msg }`. */
function domainRefusalsOf(data: unknown): DomainRefusal[] {
	if (!Array.isArray(data)) return [];
	return data.map((entry) => asRecord(entry)).filter((entry): entry is Record<string, unknown> => Boolean(entry))
		.map((entry) => ({ domain: String(entry.ym ?? ""), reason: String(entry.msg ?? "") }));
}

function domainRefusalsText(refusals: readonly DomainRefusal[]): string {
	return refusals.length ? ` (${refusals.map(({ domain, reason }) => `${domain}: ${reason}`).join("; ")})` : "";
}

/**
 * GNAME's answer when it already has a complaint for the domain: "Sorry,The
 * domain name complained is incorrect (code -2)" with `92haoyun.icu: The
 * complaint domain name is under review, please do not submit it again`
 * (production 2026-12-06, a second target on a domain an earlier route had
 * reported minutes before). The domain is reported: the route settles as a
 * duplicate, adopting that report's case number when it was ours.
 */
function gnameDuplicate({ domain, host }: RegistrarTarget, code: string, refusals: readonly DomainRefusal[]): ProviderSubmissionDuplicateError | undefined {
	const underReview = code === "-2" && refusals.length > 0
		&& refusals.every((refusal) => refusal.domain.toLowerCase() === domain && /under review/i.test(refusal.reason) && /do not submit it again/i.test(refusal.reason));
	return underReview
		? new ProviderSubmissionDuplicateError([domain], { confirmationText: `GNAME already has a complaint under review for ${domain}.`, submittedTargets: [host] })
		: undefined;
}

const REJECTION_PREFIX = "GNAME rejected the report: ";

/**
 * GNAME's refusal of the code `lyts_add` carried. Not observed yet: its
 * answers are English sentences ("Sorry,The description cannot exceed 1000
 * characters"), and any refusal naming the code is about the code.
 */
const CODE_REFUSAL = /\b(?:verification|email) code\b|验证码/i;

/**
 * The duplicate a run settled `provider_rejected` with before GNAME's
 * duplicate answer was recognised, read back from its failure reason.
 */
export function gnameDuplicateOfRejection(failureReason: string, target: RegistrarTarget): ProviderSubmissionDuplicateError | undefined {
	const match = new RegExp(`^${REJECTION_PREFIX}.* \\(code (-?\\d+)\\) \\((.+)\\)$`).exec(failureReason);
	if (!match) return undefined;
	const refusals = match[2]!.split("; ").map((entry) => {
		const separator = entry.indexOf(": ");
		return separator < 0 ? { domain: "", reason: entry } : { domain: entry.slice(0, separator), reason: entry.slice(separator + 2) };
	});
	return gnameDuplicate(target, match[1]!, refusals);
}

/** The one irreversible call: `lyts_add` with the pinned draft and the preflight's code and upload. */
export async function submitGnameSubmission(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight): Promise<ProviderSubmissionSuccess> {
	const payload = gnameDraft.stored(context);
	const state = preparedState<GnamePreflightState>(preflight, (candidate) => !!candidate.session && typeof candidate.code === "string" && !!candidate.code && Array.isArray(candidate.pics) && candidate.pics.length > 0 && !!candidate.reporter?.email, "GNAME submission requires a prepared verification code, an uploaded screenshot, the mailbox the code went to, and its browser session.");
	const created = await state.session.post("/request/lyts_add", gnameComplaintBody(payload, state.code, state.pics, state.reporter, state.zmwj));
	if (!gnameSucceeded(created)) {
		const refusals = domainRefusalsOf(created.data);
		throw codeRefusal(GNAME_PROVIDER.codeMail, gnameFailure(created), CODE_REFUSAL)
			?? gnameDuplicate(payload.target, String(created.code ?? ""), refusals)
			// GNAME names every refusal; a named refusal filed nothing.
			?? new ProviderSubmissionRejectedError(`${REJECTION_PREFIX}${gnameFailure(created)}${domainRefusalsText(refusals)}`);
	}
	const caseNumber = typeof created.data === "string" || typeof created.data === "number" ? String(created.data) : "";
	return {
		...(caseNumber ? { confirmationId: caseNumber } : {}),
		confirmationText: `GNAME accepted the complaint${caseNumber ? ` (case ${caseNumber})` : ""}.`,
		finalUrl: GNAME_PROVIDER.complaintTypes[payload.report.kind].pageUrl,
		submittedTargets: [payload.target.host],
		...(state.submittedAttachments?.length ? { attachments: state.submittedAttachments } : {}),
	};
}
