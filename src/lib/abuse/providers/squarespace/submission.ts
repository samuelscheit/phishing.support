import { snippet } from "../../../util/text";
import { parseJson } from "../../../util/values";
import type { BrowserFormField, BrowserFormRequestSession, BrowserFormSession } from "../kit/browser_form";
import { createDraft, reportInputOf, type VerifiedOf } from "../kit/draft";
import { evidenceFileOf, evidenceReferenceOf, type EvidenceDependencies } from "../kit/evidence";
import { formOpener, preparedState, withPreflight } from "../kit/session";
import { htmlText } from "../kit/text";
import {
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionRejectedError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { SQUARESPACE_PROVIDER } from "./definition";
import {
	buildSquarespaceSubmissionPayload,
	SQUARESPACE_EVIDENCE_CONTRACT,
	storedSquarespaceSubmissionPayload,
	type SquarespaceFormKind,
	type SquarespaceSubmissionPayload,
} from "./payload";

const PROVIDER = SQUARESPACE_PROVIDER;

export type SquarespaceFormSession = BrowserFormSession & BrowserFormRequestSession;

export type SquarespaceDependencies = EvidenceDependencies & {
	openForm?: (form: SquarespaceFormKind, signal: AbortSignal | undefined) => Promise<SquarespaceFormSession>;
};

export type SquarespaceUploadedAttachment = {
	id: string;
	file_name: string;
	url: string;
};

type SquarespacePreflightState = {
	session: SquarespaceFormSession;
	csrfToken: string;
	attachment: SquarespaceUploadedAttachment;
};

export const squarespaceDraft = createDraft({
	definition: PROVIDER,
	reasonPrefix: "squarespace",
	targetTypes: ["domain"],
	targetReason: "squarespace_requires_a_domain_target",
	read: storedSquarespaceSubmissionPayload,
	input: (data, stored) => ({
		...reportInputOf(data),
		evidence: evidenceReferenceOf(SQUARESPACE_EVIDENCE_CONTRACT, data.evidenceArtifacts, stored),
	}),
	admit: (_data, input) => (!input.evidence ? "squarespace_requires_a_screenshot" : undefined),
	build: buildSquarespaceSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

function isCloudflareChallenge(status: number, text: string): boolean {
	return status === 403 && /just a moment|attention required|cloudflare|cf-chl/i.test(text);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function zendeskUploadErrorDetail(json: unknown, text: string): string {
	const record = asObject(json);
	const details = asObject(record?.details);
	const base = Array.isArray(details?.base)
		? details.base.map((entry) => asObject(entry)?.description).filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		: [];
	if (base.length > 0) return base.join("; ");
	if (typeof record?.description === "string" && record.description.trim()) return record.description.trim();
	if (typeof record?.error === "string" && record.error.trim()) return record.error.trim();
	return htmlText(text) || snippet(text);
}

function parseUploadResponse(json: unknown): SquarespaceUploadedAttachment | undefined {
	const upload = asObject(asObject(json)?.upload);
	const attachment = asObject(upload?.attachment);
	const token = typeof upload?.token === "string" ? upload.token.trim() : "";
	const fileName = typeof attachment?.file_name === "string" ? attachment.file_name.trim() : "";
	const contentUrl = typeof attachment?.content_url === "string" ? attachment.content_url.trim() : "";
	if (!token || !fileName || !contentUrl) return undefined;
	return { id: token, file_name: fileName, url: contentUrl };
}

/** Extract the balanced JSON object assigned to `window.newRequestForm = ...` in a Zendesk Help Center page. */
function extractNewRequestFormJson(html: string): Record<string, unknown> | undefined {
	const match = /window\.newRequestForm\s*=\s*/.exec(html);
	if (!match) return undefined;
	const start = match.index + match[0].length;
	if (html[start] !== "{") return undefined;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < html.length; index++) {
		const ch = html[index]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return asObject(parseJson(html.slice(start, index + 1)));
		}
	}
	return undefined;
}

/** Collect server-side validation errors from Zendesk's re-rendered `window.newRequestForm` payload. */
export function parseZendeskFormErrors(html: string): string[] | undefined {
	const form = extractNewRequestFormJson(html);
	if (!form) return undefined;
	const errors: string[] = [];
	const push = (value: unknown) => {
		if (typeof value === "string" && value.trim()) errors.push(value.trim());
	};
	if (typeof form.errors === "string") push(form.errors);
	else if (Array.isArray(form.errors)) for (const entry of form.errors) push(entry);
	push(asObject(form.email_field)?.error);
	push(asObject(form.attachments_field)?.error);
	if (Array.isArray(form.ticket_fields)) {
		for (const field of form.ticket_fields) push(asObject(field)?.error);
	}
	return [...new Set(errors)];
}

function requiredRenderedFields(form: SquarespaceFormKind): readonly string[] {
	const { fields } = PROVIDER;
	return [
		fields.ticketFormId,
		fields.requesterEmail,
		fields.offendingDomain,
		fields.subject,
		fields.description,
		...(form === "malware" ? [fields.malwareSenderEmail] : []),
	];
}

/**
 * Pre-marker setup: open the exact Squarespace Zendesk form behind Cloudflare,
 * verify the form's inputs still match the pinned schema, upload the required
 * screenshot to `/api/v2/uploads.json` (an unattached blob creates no ticket),
 * and fetch the form's `authenticity_token` from `/api/v2/help_center/sessions.json`.
 */
export async function prepareSquarespaceExternalSubmission(
	context: ProviderSubmissionContext,
	{ payload, data }: VerifiedOf<typeof squarespaceDraft>,
	dependencies: SquarespaceDependencies = {},
): Promise<ProviderSubmissionPreflight> {
	const { file } = await evidenceFileOf(SQUARESPACE_EVIDENCE_CONTRACT, "Squarespace", payload.evidence, data, dependencies);
	const formSpec = PROVIDER.forms[payload.report.form];
	const open = dependencies.openForm
		? () => dependencies.openForm!(payload.report.form, context.signal)
		: () => formOpener(PROVIDER, `squarespace-${payload.report.form}-report`, { url: formSpec.url, formSelector: PROVIDER.formSelector })(context.signal);

	return withPreflight(open, async (session): Promise<SquarespacePreflightState> => {
		const rendered = await session.readFormFields(PROVIDER.fieldCheckPattern);
		const renderedNames = new Set(rendered.map(([name]) => name));
		for (const expected of requiredRenderedFields(payload.report.form)) {
			if (!renderedNames.has(expected)) throw new Error(`Squarespace's ${payload.report.form} form no longer renders ${expected}.`);
		}
		const renderedFormId = rendered.find(([name]) => name === PROVIDER.fields.ticketFormId)?.[1];
		if (renderedFormId !== payload.report.ticketFormId) {
			throw new Error(`Squarespace's form rendered ticket_form_id=${String(renderedFormId)}, expected ${payload.report.ticketFormId}.`);
		}

		// Zendesk's attachment endpoint authenticates against `/api/v2/users/me.json`.
		const me = await session.request({ method: "GET", url: PROVIDER.uploadCsrfUrl, timeoutMs: PROVIDER.timeoutMs });
		if (isCloudflareChallenge(me.status, me.text)) {
			throw new ProviderSubmissionNeedsHumanError(`Squarespace's Cloudflare protection blocked the upload session check: ${htmlText(me.text)}`);
		}
		const uploadCsrf = asObject(asObject(me.json)?.user)?.authenticity_token;
		if (me.status < 200 || me.status >= 300 || typeof uploadCsrf !== "string" || !uploadCsrf.trim()) {
			throw new Error(`Squarespace's upload session check returned HTTP ${me.status} without authenticity_token: ${snippet(me.text)}`);
		}

		const uploadUrl = new URL(PROVIDER.uploadUrl);
		uploadUrl.searchParams.set("filename", file.filename);
		uploadUrl.searchParams.set("locale", PROVIDER.locale);
		const upload = await session.request({
			method: "POST",
			url: uploadUrl.toString(),
			headers: { "x-csrf-token": uploadCsrf.trim() },
			binary: { base64: file.base64, mimeType: file.mimeType },
			timeoutMs: PROVIDER.timeoutMs,
		});
		if (isCloudflareChallenge(upload.status, upload.text)) {
			throw new ProviderSubmissionNeedsHumanError(`Squarespace's Cloudflare protection blocked the screenshot upload: ${htmlText(upload.text)}`);
		}
		if (upload.status === 400 || upload.status === 413 || upload.status === 422) {
			throw new ProviderSubmissionRejectedError(`Squarespace refused the screenshot upload (HTTP ${upload.status}): ${zendeskUploadErrorDetail(upload.json, upload.text)}`);
		}
		const attachment = upload.status >= 200 && upload.status < 300 ? parseUploadResponse(upload.json) : undefined;
		if (!attachment) {
			throw new Error(`Squarespace's screenshot upload returned HTTP ${upload.status}: ${snippet(upload.text)}`);
		}

		// The Help Center form POST verifies `authenticity_token` from `/api/v2/help_center/sessions.json`.
		const sessionAnswer = await session.request({ method: "GET", url: PROVIDER.sessionCsrfUrl, timeoutMs: PROVIDER.timeoutMs });
		if (isCloudflareChallenge(sessionAnswer.status, sessionAnswer.text)) {
			throw new ProviderSubmissionNeedsHumanError(`Squarespace's Cloudflare protection blocked the form CSRF check: ${htmlText(sessionAnswer.text)}`);
		}
		const csrfToken = asObject(asObject(sessionAnswer.json)?.current_session)?.csrf_token;
		if (sessionAnswer.status < 200 || sessionAnswer.status >= 300 || typeof csrfToken !== "string" || !csrfToken.trim()) {
			throw new Error(`Squarespace's Help Center session returned HTTP ${sessionAnswer.status} without csrf_token: ${snippet(sessionAnswer.text)}`);
		}

		return { session, csrfToken: csrfToken.trim(), attachment };
	});
}

/** Multipart fields matching Squarespace's Zendesk request form DOM order. */
export function requestFields(
	payload: SquarespaceSubmissionPayload,
	state: Pick<SquarespacePreflightState, "csrfToken" | "attachment">,
): BrowserFormField[] {
	const { fields } = PROVIDER;
	return [
		[fields.authenticityToken, state.csrfToken],
		[fields.ticketFormId, payload.report.ticketFormId],
		[fields.requesterEmail, PROVIDER.reporter.email],
		...(payload.report.form === "malware" ? [[fields.malwareSenderEmail, PROVIDER.notApplicable] as BrowserFormField] : []),
		[fields.offendingDomain, payload.report.offendingUrl],
		...(payload.report.form === "phishing" && payload.report.impersonatedBrand
			? [[fields.impersonatedBrand, payload.report.impersonatedBrand] as BrowserFormField]
			: []),
		[fields.subject, payload.report.subject],
		[fields.description, payload.report.description],
		[fields.descriptionMimeType, PROVIDER.descriptionMimeType],
		[fields.visualEvidenceAck, PROVIDER.checkboxUnchecked],
		[fields.visualEvidenceAck, PROVIDER.checkboxChecked],
		[fields.locale, PROVIDER.localeTag],
		[fields.attachments, JSON.stringify(state.attachment)],
	];
}

/**
 * Zendesk redirects anonymous `POST /hc/en-us/requests` off `/hc/en-us/requests`
 * (typically to `/hc/en-us` or `/hc/en-us?return_to=...`, or `/hc/en-us/requests/<id>`
 * when a ticket URL is shown). Staying on `/hc/en-us/requests` or `/hc/en-us/requests/new`
 * means validation failed or did not file.
 */
function acceptedDestination(finalUrl: string | undefined, body: string): { accepted: true; ticketId?: string } | { accepted: false } {
	if (!finalUrl) return { accepted: false };
	let parsed: URL;
	try {
		parsed = new URL(finalUrl);
	} catch {
		return { accepted: false };
	}
	if (parsed.origin !== PROVIDER.origin) return { accepted: false };
	const normalizedPath = parsed.pathname.replace(/\/$/, "");
	const ticketMatch = normalizedPath.match(/^\/hc\/en-us\/requests\/(\d+)$/);
	if (ticketMatch?.[1]) return { accepted: true, ticketId: ticketMatch[1] };
	if (normalizedPath === PROVIDER.submitPath || normalizedPath === `${PROVIDER.submitPath}/new`) return { accepted: false };
	if (!normalizedPath.startsWith(PROVIDER.helpCenterPrefix)) return { accepted: false };
	if (extractNewRequestFormJson(body)) return { accepted: false };
	return { accepted: true };
}

/**
 * The one irreversible request: `POST /hc/en-us/requests` from inside the
 * prepared Browser Fabric page with the pre-uploaded screenshot token.
 */
export async function submitSquarespaceSubmission(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
): Promise<ProviderSubmissionSuccess> {
	const payload = storedSquarespaceSubmissionPayload(context.payload);
	if (!payload) throw new Error("The persisted Squarespace submission payload is malformed.");
	const state = preparedState<SquarespacePreflightState>(
		preflight,
		(prepared) => !!prepared.session && typeof prepared.csrfToken === "string" && !!prepared.csrfToken && !!prepared.attachment?.id,
		"Squarespace submission requires its prepared browser session, CSRF token, and uploaded screenshot.",
	);

	const answer = await state.session.postForm(
		PROVIDER.submitUrl,
		requestFields(payload, state),
		PROVIDER.timeoutMs,
		{ accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
	);

	if (isCloudflareChallenge(answer.status, answer.text)) {
		throw new ProviderSubmissionNeedsHumanError(`Squarespace's Cloudflare protection blocked the report before it reached the form: ${htmlText(answer.text)}`);
	}
	if (answer.status === 400 || answer.status === 413 || answer.status === 422) {
		throw new ProviderSubmissionRejectedError(`Squarespace refused the report (HTTP ${answer.status}): ${htmlText(answer.text)}`);
	}
	const formErrors = parseZendeskFormErrors(answer.text);
	if (formErrors && formErrors.length > 0) {
		throw new ProviderSubmissionRejectedError(`Squarespace rejected the report: ${formErrors.join("; ")}`);
	}
	const destination = answer.status >= 200 && answer.status < 300 ? acceptedDestination(answer.url, answer.text) : { accepted: false as const };
	if (destination.accepted) {
		const confirmationId = destination.ticketId ?? payload.report.trackingId;
		return {
			confirmationId,
			confirmationText: destination.ticketId
				? `Squarespace accepted the ${payload.report.form} report as request #${destination.ticketId} (${answer.url}).`
				: `Squarespace accepted the ${payload.report.form} report (redirected to ${answer.url}); our reference is ${payload.report.trackingId}.`,
			finalUrl: answer.url!,
			submittedTargets: [payload.target.host],
		};
	}

	throw new Error(`Squarespace answered the report with HTTP ${answer.status} at ${answer.url ?? "an unknown URL"}: ${htmlText(answer.text) || snippet(answer.text)}`);
}
