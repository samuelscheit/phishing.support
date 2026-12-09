import { z } from "zod";

import { evidenceContract } from "../kit/evidence";
import { field, payloadEnvelope, registrarTargetOf, storedReader } from "../kit/stored";
import { storedProviderEvidenceImageReference } from "../kit/evidence";
import { buildProviderReportNarrative, fitToMeasure, normalizeObservedUrlForTarget, reportAccess, type ReportAccess } from "../kit/report_payload";
import { GNAME_PROVIDER, type GnameComplaintKind } from "./definition";

export const GNAME_EVIDENCE_CONTRACT = evidenceContract("gname_report", GNAME_PROVIDER.evidence);

const envelope = payloadEnvelope(GNAME_PROVIDER, "gname_abuse_complaint_v1");

/** The durable, secret-free draft: everything but the mailed code and the upload paths. */
const payloadSchema = z.object({
	...envelope.shape,
	target: field.registrarTargetWithUrl,
	report: z.object({
		kind: z.enum(["phishing", "malware"]),
		description: field.text(GNAME_PROVIDER.maximumDescriptionLength).refine((text) => gnameDescriptionLength(text) <= GNAME_PROVIDER.maximumDescriptionLength),
		/** The imitated brand's site, or the case page; only the complaint types that ask for it carry it. */
		legalBrandUrl: z.string().min(1).optional(),
	}),
	/** The form requires a screenshot. */
	evidence: field.evidence(GNAME_EVIDENCE_CONTRACT),
}).refine(({ target, report }) => normalizeObservedUrlForTarget(target.observedUrl, target.host) === target.observedUrl
	&& GNAME_PROVIDER.complaintTypes[report.kind].legalBrandUrl === (report.legalBrandUrl !== undefined));

export type GnameSubmissionPayload = z.infer<typeof payloadSchema>;
export type GnameEvidenceReference = GnameSubmissionPayload["evidence"];

export function gnameComplaintKind(allegationCategory: string | undefined): GnameComplaintKind {
	return allegationCategory === "malware" ? "malware" : "phishing";
}

const HTML_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "\"": "&quot;", "'": "&#039;", "<": "&lt;", ">": "&gt;" };

/**
 * The length GNAME holds `sm` to: its server escapes the text for HTML before
 * it counts, unlike the form's own check (`maxlength`, `verify_xq`), and
 * refuses it over 1000 with "Sorry,The description cannot exceed 1000
 * characters" (code -1). Production 2026-12-06: 996 and 997 characters with
 * three and four quotes were refused (1011 and 1017 escaped), 975 with three
 * apostrophes (990) was filed. Counted in UTF-8 bytes: whether it counts
 * bytes or characters is unproven, and bytes never undercount.
 */
export function gnameDescriptionLength(text: string): number {
	return Buffer.byteLength(text.replace(/[&"'<>]/g, (character) => HTML_ESCAPES[character]!), "utf8");
}

/** The complaint's `sm`, within GNAME's count, always keeping the case page link when available. */
export function makeGnameDescription(params: { target?: string; observedUrl?: string; description: string; allegationCategory?: string; legalBrandUrl?: string } & ReportAccess): string | undefined {
	const caseUrl = params.caseUrl?.trim();
	const caseSuffix = caseUrl ? ` Case details: ${caseUrl}.` : "";
	const build = (maximumLength: number) => {
		const reserve = caseSuffix && maximumLength > caseSuffix.length + 120 ? caseSuffix.length : 0;
		const narrative = buildProviderReportNarrative({
			provider: "gname",
			target: params.target,
			observedUrls: params.observedUrl ? [params.observedUrl] : [],
			description: params.description,
			...reportAccess(params),
			...(params.allegationCategory ? { allegationCategory: params.allegationCategory } : {}),
			...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
			maximumLength: maximumLength - reserve,
		});
		if (!narrative) return undefined;
		if (caseUrl && !narrative.includes(caseUrl) && narrative.length + caseSuffix.length <= maximumLength) {
			return `${narrative}${caseSuffix}`;
		}
		return narrative;
	};
	return fitToMeasure(build, GNAME_PROVIDER.maximumDescriptionLength, gnameDescriptionLength);
}

/** The durable, secret-free GNAME draft: everything but the mailed code and the upload paths. */
export function buildGnameSubmissionPayload(params: {
	target: string;
	observedUrl: string;
	description: string;
	allegationCategory?: string;
	legalBrandUrl: string;
	evidence: GnameEvidenceReference | null;
} & ReportAccess): GnameSubmissionPayload | undefined {
	const registrar = registrarTargetOf(params.target);
	const observedUrl = registrar ? normalizeObservedUrlForTarget(params.observedUrl, registrar.host) : undefined;
	const kind = gnameComplaintKind(params.allegationCategory);
	const asksForBrand = GNAME_PROVIDER.complaintTypes[kind].legalBrandUrl;
	const description = makeGnameDescription({
		target: registrar?.host,
		observedUrl,
		description: params.description,
		...reportAccess(params),
		...(params.allegationCategory ? { allegationCategory: params.allegationCategory } : {}),
	});
	if (!registrar || !observedUrl || !description || (asksForBrand && !params.legalBrandUrl)
		|| !params.evidence || !storedProviderEvidenceImageReference(params.evidence, GNAME_EVIDENCE_CONTRACT)) return undefined;
	return {
		...envelope.stamp,
		target: { ...registrar, observedUrl },
		report: { kind, description, ...(asksForBrand ? { legalBrandUrl: params.legalBrandUrl } : {}) },
		evidence: params.evidence,
	};
}

export const storedGnameSubmissionPayload = storedReader(payloadSchema);

/**
 * The domain a stored GNAME draft complained about, under whichever
 * definition it was pinned to: an earlier run's receipt is adopted, and a
 * rejection read back, across pins.
 */
export const storedGnameTarget = storedReader(z.object({ adapter: envelope.shape.adapter, target: field.registrarTargetWithUrl }).transform(({ target }) => target));

/** `ymlb`: each domain, with its URL base64-encoded after a bar, as the form joins them. */
export function gnameDomainEntry(target: GnameSubmissionPayload["target"]): string {
	return `${target.domain}|${Buffer.from(target.observedUrl, "utf8").toString("base64")}`;
}
