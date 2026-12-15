import { z } from "zod";

import { serviceContactPhone } from "../../../network/service_identity";
import { evidenceContract } from "../kit/evidence";
import { field, payloadEnvelope, registrarTargetOf, storedReader } from "../kit/stored";
import { storedProviderEvidenceImageReference } from "../kit/evidence";
import { buildProviderReportNarrative, normalizeObservedUrlForTarget, reportAccess, type ReportAccess } from "../kit/report_payload";
import { ERANET_PROVIDER } from "./definition";

export const ERANET_EVIDENCE_CONTRACT = evidenceContract("eranet_report", ERANET_PROVIDER.evidence);

const envelope = payloadEnvelope(ERANET_PROVIDER, "eranet_phishing_report_v1");

/** The durable, secret-free draft: the form values the submission sends. */
const payloadSchema = z.object({
	...envelope.shape,
	target: field.registrarTargetWithUrl,
	/** The form's report-type checkboxes this service files under. */
	report: z.object({ subTypes: z.array(z.enum(["phishing_site", "other"])), description: field.text(ERANET_PROVIDER.maximumDescriptionLength), website: z.string().min(1) }),
	/** The form's required contact phone (`Phone`), as configured when the draft was made. */
	reporter: z.object({ phone: z.string().refine((phone) => serviceContactPhone({ ABUSE_REPORTER_PHONE: phone }) === phone) }),
	evidence: field.evidence(ERANET_EVIDENCE_CONTRACT),
}).refine(({ target }) => normalizeObservedUrlForTarget(target.observedUrl, target.host) === target.observedUrl);

export type EranetSubmissionPayload = z.infer<typeof payloadSchema>;
export type EranetEvidenceReference = EranetSubmissionPayload["evidence"];

export function eranetSubTypes(allegationCategory: string | undefined): EranetSubmissionPayload["report"]["subTypes"] {
	return allegationCategory === "malware" ? ["other"] : ["phishing_site"];
}

export function makeEranetDescription(params: { target?: string; observedUrl?: string; description: string; allegationCategory?: string; legalBrandUrl?: string } & ReportAccess): string | undefined {
	return buildProviderReportNarrative({
		provider: "eranet",
		target: params.target,
		observedUrls: params.observedUrl ? [params.observedUrl] : [],
		description: params.description,
		...reportAccess(params),
		...(params.allegationCategory ? { allegationCategory: params.allegationCategory } : {}),
		...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
		maximumLength: ERANET_PROVIDER.maximumDescriptionLength,
	});
}

/**
 * The durable, secret-free Eranet draft. The form's required "legitimate
 * website" field names the impersonated brand's site, or for malware (which
 * impersonates nothing) the case page that holds the evidence.
 */
export function buildEranetSubmissionPayload(params: {
	target: string;
	observedUrl: string;
	description: string;
	allegationCategory?: string;
	website: string;
	legalBrandUrl?: string;
	phone: string | undefined;
	evidence: EranetEvidenceReference | null;
} & ReportAccess): EranetSubmissionPayload | undefined {
	const registrar = registrarTargetOf(params.target);
	const observedUrl = registrar ? normalizeObservedUrlForTarget(params.observedUrl, registrar.host) : undefined;
	const description = makeEranetDescription({
		target: registrar?.host,
		observedUrl,
		description: params.description,
		...reportAccess(params),
		...(params.allegationCategory ? { allegationCategory: params.allegationCategory } : {}),
		...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
	});
	if (!registrar || !observedUrl || !description || !params.website || !params.phone || !params.evidence || !storedProviderEvidenceImageReference(params.evidence, ERANET_EVIDENCE_CONTRACT)) return undefined;
	return {
		...envelope.stamp,
		target: { ...registrar, observedUrl },
		report: { subTypes: eranetSubTypes(params.allegationCategory), description, website: params.website },
		reporter: { phone: params.phone },
		evidence: params.evidence,
	};
}

export const storedEranetSubmissionPayload = storedReader(payloadSchema);
