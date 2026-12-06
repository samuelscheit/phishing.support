import { z } from "zod";

import { serviceContactPhone } from "../../../network/service_identity";
import { evidenceContract, storedProviderEvidenceImageReference } from "../kit/evidence";
import { field, payloadEnvelope, registrarTargetOf, storedReader } from "../kit/stored";
import { buildProviderReportNarrative, normalizeObservedUrlForTarget, reportAccess, type ReportAccess } from "../kit/report_payload";
import { JUMING_PROVIDER, type JumingComplaintKind } from "./definition";

export const JUMING_EVIDENCE_CONTRACT = evidenceContract("juming_report", JUMING_PROVIDER.evidence);

const envelope = payloadEnvelope(JUMING_PROVIDER, "juming_abuse_complaint_v1");

/** The durable, secret-free draft: everything but the mailed code and the upload path. */
const payloadSchema = z.object({
	...envelope.shape,
	target: field.registrarTargetWithUrl,
	report: z.object({
		kind: z.enum(["phishing", "malware"]),
		description: field.text(JUMING_PROVIDER.maximumDescriptionLength),
		/** `hfwz`, "合法网站": the imitated brand's site, or the case page. */
		legitimateWebsite: z.string().min(1),
	}),
	/** `lxdh`, the form's required contact phone, as configured when the draft was made. */
	reporter: z.object({ phone: z.string().refine((phone) => serviceContactPhone({ ABUSE_REPORTER_PHONE: phone }) === phone) }),
	/** The form requires a screenshot. */
	evidence: field.evidence(JUMING_EVIDENCE_CONTRACT),
}).refine(({ target }) => normalizeObservedUrlForTarget(target.observedUrl, target.host) === target.observedUrl);

export type JumingSubmissionPayload = z.infer<typeof payloadSchema>;
export type JumingEvidenceReference = JumingSubmissionPayload["evidence"];

export function jumingComplaintKind(allegationCategory: string | undefined): JumingComplaintKind {
	return allegationCategory === "malware" ? "malware" : "phishing";
}

/** The complaint's `sm`. */
export function makeJumingDescription(params: { target?: string; observedUrl?: string; description: string; allegationCategory?: string } & ReportAccess): string | undefined {
	return buildProviderReportNarrative({
		provider: "juming",
		target: params.target,
		observedUrls: params.observedUrl ? [params.observedUrl] : [],
		description: params.description,
		...reportAccess(params),
		...(params.allegationCategory ? { allegationCategory: params.allegationCategory } : {}),
		maximumLength: JUMING_PROVIDER.maximumDescriptionLength,
	});
}

/** The durable Juming draft; undefined when the report lacks what the form requires. */
export function buildJumingSubmissionPayload(params: {
	target: string;
	observedUrl: string;
	description: string;
	allegationCategory?: string;
	legitimateWebsite: string;
	phone: string | undefined;
	evidence: JumingEvidenceReference | null;
} & ReportAccess): JumingSubmissionPayload | undefined {
	const registrar = registrarTargetOf(params.target);
	const observedUrl = registrar ? normalizeObservedUrlForTarget(params.observedUrl, registrar.host) : undefined;
	const description = makeJumingDescription({
		target: registrar?.host,
		observedUrl,
		description: params.description,
		...reportAccess(params),
		...(params.allegationCategory ? { allegationCategory: params.allegationCategory } : {}),
	});
	if (!registrar || !observedUrl || !description || !params.legitimateWebsite || !params.phone
		|| !params.evidence || !storedProviderEvidenceImageReference(params.evidence, JUMING_EVIDENCE_CONTRACT)) return undefined;
	return {
		...envelope.stamp,
		target: { ...registrar, observedUrl },
		report: { kind: jumingComplaintKind(params.allegationCategory), description, legitimateWebsite: params.legitimateWebsite },
		reporter: { phone: params.phone },
		evidence: params.evidence,
	};
}

export const storedJumingSubmissionPayload = storedReader(payloadSchema);
