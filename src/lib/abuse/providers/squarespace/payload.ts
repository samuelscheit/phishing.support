import { z } from "zod";

import { bareHost } from "../../../network/url";
import { normalizePublicHttpUrl } from "../../security/security";
import type { ReportInput } from "../kit/draft";
import { evidenceContract, storedProviderEvidenceImageReference } from "../kit/evidence";
import { extractedBrandName } from "../kit/report_payload";
import { isReportReference } from "../kit/report_reference";
import { field, leadsWithReference, payloadEnvelope, registrarTargetOf, storedReader } from "../kit/stored";
import { listedFreeText } from "../kit/text";
import { SQUARESPACE_PROVIDER } from "./definition";

export const SQUARESPACE_EVIDENCE_CONTRACT = evidenceContract("squarespace_report", SQUARESPACE_PROVIDER.evidence);

export type SquarespaceFormKind = keyof typeof SQUARESPACE_PROVIDER.forms;

const envelope = payloadEnvelope(SQUARESPACE_PROVIDER, "squarespace_report_v1");
const descriptionText = listedFreeText("squarespace", SQUARESPACE_PROVIDER, {
	limit: SQUARESPACE_PROVIDER.descriptionMaximumLength,
	urlMaximumLength: SQUARESPACE_PROVIDER.urlMaximumLength,
});

/** The durable, secret-free draft: exact form values the submission sends. */
const payloadSchema = z.object({
	...envelope.shape,
	target: field.registrarTarget,
	report: z.object({
		form: z.enum(["phishing", "malware"]),
		ticketFormId: z.string().min(1),
		trackingId: field.reference,
		/** Primary offending URL (`http(s)://...`) for `request[custom_fields][30507547584653]`. */
		offendingUrl: field.url(SQUARESPACE_PROVIDER.urlMaximumLength),
		/** Optional impersonated brand for `request[custom_fields][23533019222541]` (phishing form only). */
		impersonatedBrand: field.text(SQUARESPACE_PROVIDER.brandMaximumLength).nullable(),
		subject: field.text(SQUARESPACE_PROVIDER.subjectMaximumLength),
		description: field.text(SQUARESPACE_PROVIDER.descriptionMaximumLength),
	}),
	evidence: field.evidence(SQUARESPACE_EVIDENCE_CONTRACT),
}).refine((payload) => (
	payload.report.ticketFormId === SQUARESPACE_PROVIDER.forms[payload.report.form].ticketFormId
	&& leadsWithReference(payload.report.description, payload.report.trackingId)
	&& (payload.report.form === "malware" ? payload.report.impersonatedBrand === null : true)
));

export type SquarespaceSubmissionPayload = z.infer<typeof payloadSchema>;
export type SquarespaceReportInput = ReportInput & { evidence: SquarespaceSubmissionPayload["evidence"] | null };

/** Pick the Squarespace form matching the report's allegation category. */
export function squarespaceFormKind(allegationCategory: string | undefined): SquarespaceFormKind {
	return allegationCategory === "malware" ? "malware" : "phishing";
}

/** Observed URLs belonging to the target domain; falls back to the host root (`https://<host>/`). */
export const squarespaceReportUrls = descriptionText.urls;

/** Free-text description: our reference first, then URLs, code-owned narrative, hosting line, and case page. */
export const makeSquarespaceDescription = descriptionText.make;

/** Impersonated brand label from analysis text or the legal brand domain; null for malware or unknown brands. */
export function squarespaceBrandName(
	form: SquarespaceFormKind,
	description: string,
	legalBrandUrl: string | null | undefined,
): string | null {
	if (form === "malware") return null;
	const extracted = extractedBrandName(description);
	if (extracted) return extracted.slice(0, SQUARESPACE_PROVIDER.brandMaximumLength).trim() || null;
	const brandUrl = legalBrandUrl ? normalizePublicHttpUrl(legalBrandUrl, { domainOnly: true }) : undefined;
	if (!brandUrl) return null;
	const domain = bareHost(brandUrl);
	const labels = domain.split(".");
	const label = labels.length > 1 ? labels[labels.length - 2]! : domain;
	const formatted = `${label.charAt(0).toUpperCase()}${label.slice(1)}`.slice(0, SQUARESPACE_PROVIDER.brandMaximumLength).trim();
	return formatted || null;
}

/** Concise Zendesk subject naming the allegation, target host, and tracking reference. */
export function squarespaceSubject(form: SquarespaceFormKind, host: string, trackingId: string): string {
	const prefix = `${form === "malware" ? "Malware" : "Phishing"} report: `;
	const suffix = ` [${trackingId}]`;
	const room = SQUARESPACE_PROVIDER.subjectMaximumLength - prefix.length - suffix.length;
	if (room <= 0) return `${prefix.trim()}${suffix}`.slice(0, SQUARESPACE_PROVIDER.subjectMaximumLength);
	const trimmedHost = host.length <= room ? host : host.slice(0, room);
	return `${prefix}${trimmedHost}${suffix}`;
}

/** Build the durable draft, or undefined when required fields/evidence cannot be constructed. */
export function buildSquarespaceSubmissionPayload(input: SquarespaceReportInput): SquarespaceSubmissionPayload | undefined {
	const target = registrarTargetOf(input.target);
	if (!target || !isReportReference(input.trackingId)) return undefined;
	if (!input.evidence || !storedProviderEvidenceImageReference(input.evidence, SQUARESPACE_EVIDENCE_CONTRACT)) return undefined;
	const urls = squarespaceReportUrls(target.host, input.observedUrls);
	if (urls.length === 0) return undefined;
	const form = squarespaceFormKind(input.allegationCategory);
	const description = makeSquarespaceDescription({ ...input, target: target.host }, urls);
	if (!description) return undefined;
	const impersonatedBrand = squarespaceBrandName(form, input.description, input.legalBrandUrl);
	const subject = squarespaceSubject(form, target.host, input.trackingId);
	return {
		...envelope.stamp,
		target,
		report: {
			form,
			ticketFormId: SQUARESPACE_PROVIDER.forms[form].ticketFormId,
			trackingId: input.trackingId,
			offendingUrl: urls[0]!,
			impersonatedBrand,
			subject,
			description,
		},
		evidence: input.evidence,
	};
}

/** Read a stored draft: only the exact shape this adapter writes, for the pinned definition. */
export const storedSquarespaceSubmissionPayload = storedReader(payloadSchema);
