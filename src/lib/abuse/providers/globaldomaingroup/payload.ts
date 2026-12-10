import { z } from "zod";

import { normalizePublicHttpUrl } from "../../security/security";
import type { ReportInput } from "../kit/draft";
import { evidenceContract } from "../kit/evidence";
import { field, registrarTargetOf, leadsWithReference, payloadEnvelope, storedReader } from "../kit/stored";
import { listedFreeText } from "../kit/text";
import { isReportReference } from "../kit/report_reference";
import { GLOBAL_DOMAIN_GROUP_PROVIDER as PROVIDER } from "./definition";

export const GLOBAL_DOMAIN_GROUP_EVIDENCE_CONTRACT = evidenceContract("globaldomaingroup_report", PROVIDER.evidence);

const envelope = payloadEnvelope(PROVIDER, "globaldomaingroup_report_v1");

const abuseKindSchema = z.enum(["phishing", "malware"]);
const abuseTypeSchema = z.enum([PROVIDER.abuseTypes.phishing, PROVIDER.abuseTypes.malware]);

/** The durable, secret-free draft: the form values the submission sends, besides its Turnstile token and the screenshot's bytes. */
const payloadSchema = z.object({
	...envelope.shape,
	target: field.registrarTarget,
	report: z.object({
		/** The reference at the top of the comment; any reply may quote it. */
		trackingId: field.reference,
		abuseKind: abuseKindSchema,
		abuseType: abuseTypeSchema,
		/** "Full Domain Path": the reported URL the form takes one of. */
		domainPath: field.url(PROVIDER.inputMaximumLength),
		/** "Official Website": the impersonated brand's site, or N/A. */
		officialWebsite: field.text(PROVIDER.inputMaximumLength).refine((value) => value === PROVIDER.notApplicable || normalizePublicHttpUrl(value, { domainOnly: true }) === value),
		comments: field.text(PROVIDER.commentsMaximumLength),
		/** Required only by the malware form (`abuseType === "8"`). */
		dateOfMaliciousEncounter: field.text(32).optional(),
		nameOfMaliciousFile: field.text(PROVIDER.inputMaximumLength).optional(),
		briefDescriptionOfTheIssue: field.text(PROVIDER.inputMaximumLength).optional(),
	}),
	/** The screenshot the form takes as an upload, when the report has one. */
	evidence: field.evidence(GLOBAL_DOMAIN_GROUP_EVIDENCE_CONTRACT).nullable(),
})
	.refine((payload) => leadsWithReference(payload.report.comments, payload.report.trackingId))
	.refine((payload) => payload.report.abuseType === PROVIDER.abuseTypes[payload.report.abuseKind])
	.refine((payload) => payload.report.abuseKind !== "malware"
		|| Boolean(payload.report.dateOfMaliciousEncounter && payload.report.nameOfMaliciousFile && payload.report.briefDescriptionOfTheIssue));

export type GlobalDomainGroupSubmissionPayload = z.infer<typeof payloadSchema>;
export type GlobalDomainGroupReportInput = ReportInput & {
	observedAt?: Date;
	evidence?: GlobalDomainGroupSubmissionPayload["evidence"];
};

/** The observed URLs that the form's inputs and the comment's URL block can hold; the first is the "Full Domain Path". */
export const { urls: globalDomainGroupReportUrls, make: makeGlobalDomainGroupComments } = listedFreeText("globaldomaingroup", PROVIDER, { limit: PROVIDER.commentsMaximumLength, urlMaximumLength: PROVIDER.inputMaximumLength });

/** The impersonated brand's site for "Official Website", or "N/A" when the report names none that fits. */
export function globalDomainGroupOfficialWebsite(legalBrandUrl: string | null | undefined): string {
	const url = legalBrandUrl ? normalizePublicHttpUrl(legalBrandUrl, { domainOnly: true }) : undefined;
	return url && url.length <= PROVIDER.inputMaximumLength ? url : PROVIDER.notApplicable;
}

/** Extract an offered malware filename from the report description when present, otherwise N/A. */
export function globalDomainGroupMaliciousFileName(description: string): string {
	const match = description.match(/offers the file "([^"\r\n]+)"/i);
	const name = match?.[1]?.trim();
	return name ? name.slice(0, PROVIDER.inputMaximumLength) : PROVIDER.notApplicable;
}

export function buildGlobalDomainGroupSubmissionPayload(input: GlobalDomainGroupReportInput): GlobalDomainGroupSubmissionPayload | undefined {
	const target = registrarTargetOf(input.target);
	if (!target || !isReportReference(input.trackingId)) return undefined;
	const domain = target.host;
	const urls = globalDomainGroupReportUrls(domain, input.observedUrls);
	if (urls.length === 0) return undefined;
	const comments = makeGlobalDomainGroupComments({ ...input, target: domain }, urls);
	if (!comments) return undefined;
	const abuseKind = input.allegationCategory === "malware" ? "malware" : "phishing";
	const abuseType = PROVIDER.abuseTypes[abuseKind];
	const malwareFields = abuseKind === "malware"
		? {
			dateOfMaliciousEncounter: (input.observedAt ?? new Date(0)).toISOString().slice(0, 10),
			nameOfMaliciousFile: globalDomainGroupMaliciousFileName(input.description),
			briefDescriptionOfTheIssue: `Suspected malware distribution hosted at ${domain}`.slice(0, PROVIDER.inputMaximumLength),
		}
		: {};
	return {
		...envelope.stamp,
		target,
		report: {
			trackingId: input.trackingId,
			abuseKind,
			abuseType,
			domainPath: urls[0]!,
			officialWebsite: globalDomainGroupOfficialWebsite(input.legalBrandUrl),
			comments,
			...malwareFields,
		},
		evidence: input.evidence ?? null,
	};
}

/** Read a stored draft: only the exact shape this adapter writes, for the pinned definition. */
export const storedGlobalDomainGroupSubmissionPayload = storedReader(payloadSchema);
