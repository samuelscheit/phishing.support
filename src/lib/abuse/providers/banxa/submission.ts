import { sha256Hex } from "../../../util/hash";
import { snippet } from "../../../util/text";
import { asRecord } from "../../../util/values";
import { AbuseRepository } from "../../repository";
import { htmlText } from "../kit/text";
import {
	BrowserFormError,
	isCloudflareChallengeResponse,
	type BrowserFormChoiceSession,
	type BrowserFormField,
	type BrowserFormFile,
	type BrowserFormNavigationSession,
	type BrowserFormResponse,
	type BrowserFormScripting,
} from "../kit/browser_form";
import { createDraft, reportInputOf, type RouteData, type RouteDeps, type VerifiedOf } from "../kit/draft";
import { evidenceFileOf, evidenceReferenceOf, type EvidenceDependencies } from "../kit/evidence";
import { providerResponseId, reportReferencesIn } from "../kit/report_reference";
import { formOpener, preparedState, withPreflight } from "../kit/session";
import {
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionNotSentError,
	ProviderSubmissionRejectedError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { BANXA_PROVIDER as PROVIDER } from "./definition";
import {
	BANXA_EVIDENCE_CONTRACT,
	extractBanxaOnrampDetails,
	selectBanxaJsonEvidenceReference,
	storedBanxaSubmissionPayload,
	tryBuildBanxaPayload,
	type BanxaJsonEvidenceReference,
	type BanxaSubmissionPayload,
} from "./payload";

export type BanxaFormSession = BrowserFormChoiceSession & BrowserFormScripting & BrowserFormNavigationSession;

export type BanxaDependencies = RouteDeps & {
	/** The browser on Banxa's Freshdesk ticket form; tests inject a fake. */
	openForm?: (signal: AbortSignal | undefined) => Promise<BanxaFormSession>;
	getArtifact?: EvidenceDependencies["getArtifact"];
};

/** Ephemeral browser and form state collected before the durable submission marker. */
export type BanxaPreflightState = {
	session: BanxaFormSession;
	authenticityToken: string;
	formId: string;
	hiddenMeta: BrowserFormField[];
	hasOrderReferenceField: boolean;
	hasCountryField: boolean;
	hasNameField: boolean;
	captchaToken: string | undefined;
	files: BrowserFormFile[];
};

export const banxaDraft = createDraft({
	definition: PROVIDER,
	reasonPrefix: "banxa",
	targetTypes: ["service_account"],
	targetReason: "banxa_requires_a_banxa_merchant_target",
	read: storedBanxaSubmissionPayload,
	input: (data, stored?: BanxaSubmissionPayload) => ({
		...reportInputOf(data),
		evidence: evidenceReferenceOf(BANXA_EVIDENCE_CONTRACT, data.evidenceArtifacts, stored),
		jsonEvidence: selectBanxaJsonEvidenceReference(data.evidenceArtifacts, stored?.jsonEvidence),
		onrampDetails: extractBanxaOnrampDetails(data.evidenceArtifacts),
	}),
	build: tryBuildBanxaPayload,
	targetOf: (payload) => payload.target.normalizedTarget,
});

/** Runs in the page to detect whether Freshdesk rendered a reCAPTCHA widget on this visit. */
function hasRecaptchaProbe(selector: string): boolean {
	return document.querySelector(selector) !== null;
}

async function jsonEvidenceFileOf(
	reference: BanxaJsonEvidenceReference,
	data: RouteData,
	dependencies: Pick<BanxaDependencies, "getArtifact">,
): Promise<BrowserFormFile> {
	const artifactId = BigInt(reference.artifactId);
	const artifact = dependencies.getArtifact
		? await dependencies.getArtifact(data.report.id, artifactId)
		: (data.evidenceArtifacts.find((candidate) => candidate.id === artifactId) ?? await AbuseRepository.getArtifact(data.report.id, artifactId));
	if (
		!artifact
		|| artifact.reportId !== data.report.id
		|| artifact.kind !== "user_evidence_original"
		|| artifact.name !== reference.name
		|| artifact.mimeType !== reference.mimeType
		|| !Buffer.isBuffer(artifact.blob)
		|| artifact.blob.byteLength !== reference.size
		|| sha256Hex(artifact.blob) !== reference.sha256
	) {
		throw new Error(`Banxa JSON evidence artifact ${reference.artifactId} is missing or no longer matches its persisted hash.`);
	}
	return {
		filename: reference.name,
		mimeType: reference.mimeType,
		base64: artifact.blob.toString("base64"),
	};
}

/**
 * Before the marker: open Banxa's Freshdesk ticket form in a Fabric browser,
 * verify the CSRF token and required inputs, select `"Report a scam"` on
 * `helpdesk_ticket[ticket_type]`, and solve reCAPTCHA if rendered. Nothing is
 * submitted here, so any failure closes the browser and retries safely.
 */
export async function prepareBanxaExternalSubmission(
	context: ProviderSubmissionContext,
	{ payload, data }: VerifiedOf<typeof banxaDraft>,
	dependencies: BanxaDependencies = {},
): Promise<ProviderSubmissionPreflight> {
	const files: BrowserFormFile[] = [];
	if (payload.evidence) {
		files.push((await evidenceFileOf(BANXA_EVIDENCE_CONTRACT, PROVIDER.displayName, payload.evidence, data, dependencies)).file);
	}
	if (payload.jsonEvidence) {
		files.push(await jsonEvidenceFileOf(payload.jsonEvidence, data, dependencies));
	}
	return withPreflight(
		() => (dependencies.openForm ?? formOpener(PROVIDER, "banxa-report", { url: PROVIDER.reportUrl, formSelector: PROVIDER.formSelector }))(context.signal),
		async (session): Promise<BanxaPreflightState> => {
			if (!await session.selectOption(PROVIDER.selectors.ticketType, payload.report.ticketType)) {
				throw new Error(`Banxa's support portal no longer offers ticket type "${payload.report.ticketType}".`);
			}
			const rendered = await session.readFormFields(".*");
			const missing = PROVIDER.requiredRenderedFields.filter((name) => !rendered.some(([field]) => field === name));
			if (missing.length > 0) {
				throw new Error(`Banxa's support portal form no longer renders ${missing.join(", ")}.`);
			}
			const fieldValue = (name: string): string | undefined => {
				const found = rendered.find(([field]) => field === name)?.[1];
				return typeof found === "string" ? found : undefined;
			};
			const authenticityToken = fieldValue(PROVIDER.fields.authenticityToken)?.trim();
			if (!authenticityToken) {
				throw new Error("Banxa's support portal form rendered an empty authenticity_token.");
			}
			const formId = fieldValue(PROVIDER.fields.formId)?.trim() || PROVIDER.formId;
			const hasOrderReferenceField = rendered.some(([field]) => field === PROVIDER.conditionalFields.orderReference);
			const hasCountryField = rendered.some(([field]) => field === PROVIDER.conditionalFields.country);
			const hasNameField = rendered.some(([field]) => field === PROVIDER.conditionalFields.name);
			if (hasCountryField) {
				await session.selectOption(PROVIDER.selectors.country, payload.report.country);
			}
			const hiddenMeta = rendered.filter(([field, value]) => field.startsWith("meta[") && typeof value === "string");
			const hasRecaptcha = await session.evaluate(hasRecaptchaProbe, PROVIDER.selectors.recaptcha);
			const captchaToken = hasRecaptcha ? await session.waitForCaptchaToken("recaptcha") : undefined;
			return {
				session,
				authenticityToken,
				formId,
				hiddenMeta,
				hasOrderReferenceField,
				hasCountryField,
				hasNameField,
				captchaToken,
				files,
			};
		},
	);
}

/** Build the multipart fields matching Banxa's Freshdesk `#new_helpdesk_ticket` form. */
export function submissionFields(
	payload: BanxaSubmissionPayload,
	state: Omit<BanxaPreflightState, "session">,
): BrowserFormField[] {
	const { fields } = PROVIDER;
	const parts: BrowserFormField[] = [
		[fields.utf8, "✓"],
		[fields.authenticityToken, state.authenticityToken],
		[fields.ticketType, payload.report.ticketType],
	];
	if (state.hasOrderReferenceField) {
		parts.push([fields.orderReference, payload.report.orderReference]);
	}
	if (state.hasCountryField) {
		parts.push([fields.country, payload.report.country]);
	}
	parts.push([fields.email, PROVIDER.reporter.email]);
	if (state.hasNameField) {
		parts.push([fields.name, PROVIDER.reporter.name]);
	}
	parts.push([fields.descriptionHtml, payload.report.descriptionHtml]);
	for (const file of state.files) {
		parts.push([fields.attachments, file]);
	}
	for (const meta of state.hiddenMeta) {
		parts.push(meta);
	}
	parts.push([fields.formId, state.formId]);
	if (state.captchaToken) {
		parts.push([fields.recaptcha, state.captchaToken]);
	}
	return parts;
}

const TICKET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/;

function extractFreshdeskTicketId(answer: Pick<BrowserFormResponse, "text" | "json" | "url">, trackingId: string): string | undefined {
	const ours = new Set([trackingId, ...reportReferencesIn(answer.text)]);
	const valid = (candidate: string | undefined): string | undefined => {
		if (!candidate) return undefined;
		const trimmed = candidate.trim();
		return TICKET_ID_PATTERN.test(trimmed) && /\d/.test(trimmed) && !ours.has(trimmed) ? trimmed : undefined;
	};
	if (answer.url) {
		try {
			const match = new URL(answer.url).pathname.match(/\/tickets\/(?:public\/)?(\d{3,15})\b/i);
			const fromUrl = valid(match?.[1]);
			if (fromUrl) return fromUrl;
		} catch {
			// Ignore unparseable URL.
		}
	}
	const json = asRecord(answer.json);
	if (json) {
		const fromJson = valid(providerResponseId(json) ?? providerResponseId(asRecord(json.ticket)) ?? providerResponseId(asRecord(json.helpdesk_ticket)));
		if (fromJson) return fromJson;
	}
	const plain = htmlText(answer.text, Number.POSITIVE_INFINITY);
	for (const match of plain.matchAll(/\b(?:ticket|case|request)\s*(?:number|no\.?|id|#)?\s*(?:is|:|-)?\s*#?\s*(\d{3,15})\b/gi)) {
		const fromText = valid(match[1]);
		if (fromText) return fromText;
	}
	return undefined;
}

function isTicketFormReRendered(text: string): boolean {
	return /id\s*=\s*["']new_helpdesk_ticket["']/i.test(text)
		|| /name\s*=\s*["']helpdesk_ticket\[ticket_type\]["']/i.test(text);
}

function isCaptchaFailure(text: string): boolean {
	return /\b(?:captcha|recaptcha)\b.{0,80}\b(?:fail|invalid|expired|required|verify|error|bot|blocked)\b|\b(?:please complete|verify)\b.{0,40}\b(?:captcha|recaptcha)\b/i.test(text);
}

function isConfirmationPage(answer: Pick<BrowserFormResponse, "status" | "text" | "json" | "url">): boolean {
	if (answer.status < 200 || answer.status >= 300) return false;
	if (isTicketFormReRendered(answer.text)) return false;
	const json = asRecord(answer.json);
	if (json && (json.ticket || json.helpdesk_ticket || json.status === "success" || json.created === true)) {
		return true;
	}
	if (answer.url) {
		try {
			const pathname = new URL(answer.url).pathname.replace(/\/$/, "");
			if (/\/support\/tickets\/(?:public\/)?\d+$/i.test(pathname) || pathname.endsWith("/support/home")) {
				return true;
			}
		} catch {
			// Fall through to text check.
		}
	}
	const plain = htmlText(answer.text, Number.POSITIVE_INFINITY);
	return /\b(?:ticket\s+(?:has\s+been\s+)?(?:created|submitted|received)|thank\s+you\s+for\s+(?:reaching\s+out|contacting|submitting)|your\s+(?:request|ticket)\s+(?:has\s+been\s+)?(?:received|submitted|created))\b/i.test(plain);
}

/**
 * The one irreversible request: submit Banxa's Freshdesk ticket form via native
 * browser navigation (`submitForm`).
 * - Cloudflare edge challenge -> `ProviderSubmissionNotSentError` (nothing reached origin).
 * - CAPTCHA refusal -> `ProviderSubmissionNeedsHumanError` (triggers `emailFallback` to `fraud@banxa.com`).
 * - Validation / 4xx refusal -> `ProviderSubmissionRejectedError` (triggers `emailFallback` to `fraud@banxa.com`).
 * - Confirmed ticket creation -> `ProviderSubmissionSuccess` with Freshdesk ticket ID or our reference.
 */
export async function submitBanxaSubmission(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
): Promise<ProviderSubmissionSuccess> {
	const payload = storedBanxaSubmissionPayload(context.payload);
	if (!payload) throw new Error("The persisted Banxa submission payload is malformed.");
	const state = preparedState<BanxaPreflightState>(
		preflight,
		(prepared) => !!prepared.session && typeof prepared.authenticityToken === "string" && !!prepared.authenticityToken && Array.isArray(prepared.files),
		"Banxa submission requires its prepared browser session and CSRF token.",
	);
	let answer: BrowserFormResponse;
	try {
		answer = await state.session.submitForm(PROVIDER.submitUrl, submissionFields(payload, state), PROVIDER.timeoutMs);
	} catch (error) {
		if (error instanceof BrowserFormError && error.stage === "challenge") {
			throw new ProviderSubmissionNotSentError(`Banxa's edge challenge was not passed before the report reached the form: ${error.message}`);
		}
		throw error;
	}
	if (isCloudflareChallengeResponse(answer)) {
		throw new ProviderSubmissionNotSentError("Banxa's edge protection blocked the report before it reached the form (HTTP 403 challenge); nothing was filed.");
	}
	const plainText = htmlText(answer.text, 1_500);
	if (isCaptchaFailure(plainText)) {
		throw new ProviderSubmissionNeedsHumanError(`Banxa's portal rejected the CAPTCHA verification: ${snippet(plainText)}`);
	}
	if ([400, 413, 415, 422].includes(answer.status)) {
		throw new ProviderSubmissionRejectedError(`Banxa's portal refused the report (HTTP ${answer.status}): ${snippet(plainText || answer.text)}`);
	}
	if (answer.status >= 200 && answer.status < 300 && isTicketFormReRendered(answer.text)) {
		throw new ProviderSubmissionRejectedError(`Banxa's portal returned validation errors and did not create a ticket: ${snippet(plainText)}`);
	}
	if (isConfirmationPage(answer)) {
		const ticketId = extractFreshdeskTicketId(answer, payload.report.trackingId);
		return {
			confirmationId: ticketId ?? payload.report.trackingId,
			confirmationText: ticketId
				? `Banxa accepted the scam report (Freshdesk ticket #${ticketId})`
				: `Banxa accepted the scam report (reference ${payload.report.trackingId})`,
			finalUrl: answer.url ?? PROVIDER.reportUrl,
			submittedTargets: [payload.target.normalizedTarget],
		};
	}
	throw new Error(`Banxa's portal answered with HTTP ${answer.status} at ${answer.url ?? "an unknown URL"} and no recognizable confirmation: ${snippet(plainText || answer.text)}`);
}
