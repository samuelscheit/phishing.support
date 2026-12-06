import { z } from "zod";

import { CLEANDNS_TYPES, cleanDnsTypeOf } from "../kit/cleandns";
import { evidenceContract, type ProviderEvidenceImageReference } from "../kit/evidence";
import type { ReportInput } from "../kit/draft";
import { impersonatedBrand } from "../kit/report_payload";
import { field, registrarTargetOf, leadsWithReference, payloadEnvelope, storedReader } from "../kit/stored";
import { listedFreeText } from "../kit/text";
import { isReportReference } from "../kit/report_reference";
import { NAME_COM_PROVIDER as PROVIDER } from "./definition";

export const NAME_COM_EVIDENCE_CONTRACT = evidenceContract("name_com_report", PROVIDER.evidence);

const envelope = payloadEnvelope(PROVIDER, "name_com_cleandns_v1");

const isoInstant = z.string().refine((value) => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value);

/**
 * The durable, secret-free draft: the report CleanDNS's form files, besides
 * the session, the report ID, the uploaded screenshot's URL and the
 * reCAPTCHA token the preflight takes.
 */
const payloadSchema = z.object({
	...envelope.shape,
	/** The offending URL ("Offending URL"), one of the target's own. */
	target: field.registrarTargetWithUrl,
	report: z.object({
		/** The reference CleanDNS's and Name.com's mail may quote. */
		trackingId: field.reference,
		type: z.enum(CLEANDNS_TYPES),
		/** "Brand or Company Being Imitated": a phishing report's, never a malware report's. */
		brand: z.string().min(2).max(PROVIDER.brandMaximumLength).nullable(),
		/** "Date of Abuse": when we took the report's target in. */
		foundAt: isoInstant,
		description: field.text(PROVIDER.descriptionMaximumLength),
	}),
	/** The screenshot the form requires. */
	evidence: field.evidence(NAME_COM_EVIDENCE_CONTRACT),
})
	.refine((payload) => leadsWithReference(payload.report.description, payload.report.trackingId))
	.refine((payload) => (payload.report.type === "phishing") === (payload.report.brand !== null))
	.refine((payload) => nameComReportUrls(payload.target.host, [payload.target.observedUrl])[0] === payload.target.observedUrl);

export type NameComSubmissionPayload = z.infer<typeof payloadSchema>;
export type NameComReportInput = ReportInput & {
	evidence: ProviderEvidenceImageReference<(typeof PROVIDER.evidence.acceptedMimeTypes)[number]> | null;
	/** When the report's target was taken in. */
	foundAt: Date;
};

/**
 * The form's "Description of the Abusive Activity" takes links and the
 * narrative together, at most 2000 characters (our limit; the form has none).
 */
export const { urls: nameComReportUrls, make: makeNameComDescription } = listedFreeText("name_com", PROVIDER, { limit: PROVIDER.descriptionMaximumLength, urlMaximumLength: PROVIDER.urlMaximumLength });

/** The brand a phishing report names, or null for a malware report; undefined when a phishing report has none. */
export function nameComBrand(input: Pick<ReportInput, "allegationCategory" | "description" | "legalBrandUrl">): string | null | undefined {
	if (cleanDnsTypeOf(input.allegationCategory) === "malware") return null;
	const name = impersonatedBrand(input.description, input.legalBrandUrl)?.name.slice(0, PROVIDER.brandMaximumLength).trim();
	return name && name.length >= 2 ? name : undefined;
}

export function buildNameComSubmissionPayload(input: NameComReportInput): NameComSubmissionPayload | undefined {
	const target = registrarTargetOf(input.target);
	if (!target || !isReportReference(input.trackingId) || !input.evidence || Number.isNaN(input.foundAt.getTime())) return undefined;
	const urls = nameComReportUrls(target.host, input.observedUrls);
	const brand = nameComBrand(input);
	if (urls.length === 0 || brand === undefined) return undefined;
	const description = makeNameComDescription({ ...input, target: target.host }, urls);
	if (!description) return undefined;
	return {
		...envelope.stamp,
		target: { ...target, observedUrl: urls[0]! },
		report: { trackingId: input.trackingId, type: cleanDnsTypeOf(input.allegationCategory), brand, foundAt: input.foundAt.toISOString(), description },
		evidence: input.evidence,
	};
}

/** Read a stored draft: only the exact shape this adapter writes, for the pinned definition. */
export const storedNameComSubmissionPayload = storedReader(payloadSchema);
