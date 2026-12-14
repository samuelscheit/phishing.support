import { z } from "zod";

import type { ReportInput } from "../kit/draft";
import { evidenceContract, storedProviderEvidenceImageReference } from "../kit/evidence";
import { isReportReference } from "../kit/report_reference";
import { normalizeObservedUrlForTarget } from "../kit/report_payload";
import { field, leadsWithReference, payloadEnvelope, registrarTargetOf, storedReader } from "../kit/stored";
import { listedFreeText } from "../kit/text";
import { INWX_PROVIDER as PROVIDER, type InwxReportKind } from "./definition";

export const INWX_EVIDENCE_CONTRACT = evidenceContract("inwx_report", PROVIDER.evidence);

const envelope = payloadEnvelope(PROVIDER, "inwx_abuse_report_v1");

export const { urls: inwxReportUrls, make: makeInwxDescription, isUrl: isInwxUrl } = listedFreeText("inwx", PROVIDER, {
	limit: PROVIDER.maximumDescriptionLength,
	urlMaximumLength: PROVIDER.urlMaximumLength,
});

const kindSchema = z.enum(["phishing", "malware"]);
const categorySlugSchema = z.enum([PROVIDER.categories.phishing, PROVIDER.categories.malware]);

/** The durable, secret-free draft: everything the form posts except the mCaptcha token and screenshot bytes. */
const payloadSchema = z.object({
	...envelope.shape,
	target: field.registrarTarget,
	report: z.object({
		trackingId: field.reference,
		kind: kindSchema,
		categorySlug: categorySlugSchema,
		urls: z.array(z.string().refine(isInwxUrl)).min(1).max(PROVIDER.maximumUrls),
		description: field.text(PROVIDER.maximumDescriptionLength),
	}),
	/** INWX requires at least one evidence file. */
	evidence: field.evidence(INWX_EVIDENCE_CONTRACT),
})
	.refine((payload) => leadsWithReference(payload.report.description, payload.report.trackingId))
	.refine((payload) => payload.report.categorySlug === PROVIDER.categories[payload.report.kind])
	.refine((payload) => payload.report.urls.every((url) => normalizeObservedUrlForTarget(url, payload.target.host) === url));

export type InwxSubmissionPayload = z.infer<typeof payloadSchema>;
export type InwxEvidenceReference = InwxSubmissionPayload["evidence"];
export type InwxReportInput = ReportInput & { evidence: InwxEvidenceReference | null };

export function inwxReportKind(allegationCategory: string | undefined): InwxReportKind {
	return allegationCategory === "malware" ? "malware" : "phishing";
}

export function buildInwxSubmissionPayload(input: InwxReportInput): InwxSubmissionPayload | undefined {
	const target = registrarTargetOf(input.target);
	if (!target || !isReportReference(input.trackingId)) return undefined;
	if (!input.evidence || !storedProviderEvidenceImageReference(input.evidence, INWX_EVIDENCE_CONTRACT)) return undefined;
	const urls = inwxReportUrls(target.host, input.observedUrls);
	if (urls.length === 0) return undefined;
	const description = makeInwxDescription({ ...input, target: target.host }, urls);
	if (!description) return undefined;
	const kind = inwxReportKind(input.allegationCategory);
	return {
		...envelope.stamp,
		target,
		report: {
			trackingId: input.trackingId,
			kind,
			categorySlug: PROVIDER.categories[kind],
			urls,
			description,
		},
		evidence: input.evidence,
	};
}

export const storedInwxSubmissionPayload = storedReader(payloadSchema);
