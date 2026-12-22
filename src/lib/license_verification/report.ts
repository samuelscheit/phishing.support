import { decodeImageEvidence, normalizeAbuseTarget, normalizeObservedUrl, type DecodedEvidence, type ValidatedAbuseReportRequest } from "../abuse/contracts";
import { linkedHostRequest, type PageScreenshot } from "../abuse/linked_host_report";
import { reportSubjectForRequest, websiteReportSubject } from "../abuse/persistence/reports";
import { unlessRetractedSite } from "../abuse/persistence/retraction";
import { AbuseRepository, type CreatedAbuseReport } from "../abuse/repository";
import { AbuseInputError } from "../abuse/security/security";
import type { ReporterMetadata } from "../http/reporter_headers";
import { isOwnServiceHost } from "../network/service_identity";
import { thirdPartyServiceOf } from "../network/third_party_services";
import { hashStableJson, sha256Hex } from "../util/hash";
import { isSameWebsite, websiteSite } from "../website/info/site";
import { normalizeHost } from "./domain";
import { findOfficialRegulatorForHost, matchRegulatorByName } from "./regulators";
import type { LicenseVerificationFinding, LicenseVerificationResult } from "./types";

export const LICENSE_VERIFICATION_EVIDENCE_NAME = "license-verification.json";

export interface LicenseVerificationEvidenceDocument {
	kind: "license_impersonation_verification";
	targetDomain: string;
	primaryUrl?: string;
	forgedValidatorDomain?: string;
	result: LicenseVerificationResult;
}

/** Parses a `license-verification.json` attachment; returns undefined if invalid or not confirmed. */
export function readLicenseVerificationEvidence(buffer: Buffer): LicenseVerificationEvidenceDocument | undefined {
	try {
		const parsed = JSON.parse(buffer.toString("utf8")) as Partial<LicenseVerificationEvidenceDocument>;
		if (
			parsed?.kind !== "license_impersonation_verification"
			|| typeof parsed.targetDomain !== "string"
			|| !parsed.result
			|| typeof parsed.result !== "object"
			|| typeof parsed.result.impersonationConfirmed !== "boolean"
			|| !Array.isArray(parsed.result.findings)
		) {
			return undefined;
		}
		return parsed as LicenseVerificationEvidenceDocument;
	} catch {
		return undefined;
	}
}

const LICENSE_VERIFICATION_PROOF_HEADING = "Verified regulator / corporate license impersonation:";

/**
 * Formats concrete, reproducible regulator/corporate impersonation proof
 * suitable for case findings, abuse report descriptions, and provider emails.
 */
export function formatLicenseVerificationProof(result: LicenseVerificationResult): string {
	const confirmedFindings = result.findings.filter((f) => f.confidence === "high");
	if (confirmedFindings.length === 0) return "";

	const lines: string[] = [
		LICENSE_VERIFICATION_PROOF_HEADING,
	];

	for (const finding of confirmedFindings) {
		if (finding.kind === "forged_regulator_seal_host") {
			const official = finding.officialHosts?.length ? finding.officialHosts.join(", ") : "the official regulator domain";
			lines.push(
				`- Forged regulator verification host: ${finding.claimedHost ?? "(unknown host)"} impersonates ${finding.regulator} (official verification hosts: ${official}).`,
			);
			if (finding.evidence.verifyUrl) {
				lines.push(`  Forged seal/validator URL: ${finding.evidence.verifyUrl}`);
			}
		} else {
			const entityPart = finding.claimedEntity ? `Claimed entity "${finding.claimedEntity}"` : "Claimed license";
			const licensePart = finding.licenseNumber ? ` (license ${finding.licenseNumber})` : "";
			lines.push(
				`- Registry mismatch (${finding.regulator}): ${entityPart}${licensePart} — ${finding.evidence.detail}`,
			);
		}
		if (finding.evidence.registryUrl) {
			lines.push(`  Official registry checked: ${finding.evidence.registryUrl}`);
		}
		if (finding.evidence.sourceUrl) {
			lines.push(`  Reproducible source URL: ${finding.evidence.sourceUrl}`);
		}
		if (finding.evidence.excerpt) {
			const safeExcerpt = finding.evidence.excerpt.replace(/\bhttps?:\/\//gi, "");
			lines.push(`  Observed excerpt: "${safeExcerpt}"`);
		}
	}

	if (result.secondaryReportDomains.length > 0) {
		lines.push(`Forged validator domains also linked to this impersonation: ${result.secondaryReportDomains.join(", ")}.`);
	}

	return lines.join("\n");
}

/**
 * The text without its deterministic license-verification proof block: both
 * `report.description` and drafted emails append the same block, so it is not
 * a copied passage.
 */
export function withoutLicenseVerificationProof(text: string): string {
	const kept: string[] = [];
	let inBlock = false;
	for (const line of text.split("\n")) {
		if (line.trim() === LICENSE_VERIFICATION_PROOF_HEADING) {
			inBlock = true;
			continue;
		}
		if (inBlock && (/^(?:- |  )/.test(line) || line.startsWith("Forged validator domains also linked to this impersonation:"))) {
			continue;
		}
		inBlock = false;
		kept.push(line);
	}
	return kept.join("\n");
}

/** Collects verified URLs from a `LicenseVerificationResult` that are safe to allow in drafted emails. */
export function licenseVerificationAllowedUrls(result: LicenseVerificationResult): string[] {
	const urls = new Set<string>();
	for (const finding of result.findings) {
		if (finding.confidence !== "high") continue;
		if (finding.evidence.sourceUrl) urls.add(finding.evidence.sourceUrl);
		if (finding.evidence.verifyUrl) urls.add(finding.evidence.verifyUrl);
		if (finding.evidence.registryUrl) urls.add(finding.evidence.registryUrl);
		for (const host of finding.officialHosts ?? []) {
			urls.add(`https://${host}/`);
		}
	}
	return [...urls];
}

/** Builds the structured JSON attachment carrying verified license impersonation evidence. */
export function licenseVerificationEvidenceAttachment(params: {
	targetDomain: string;
	primaryUrl?: string;
	forgedValidatorDomain?: string;
	result: LicenseVerificationResult;
}): DecodedEvidence {
	const doc: LicenseVerificationEvidenceDocument = {
		kind: "license_impersonation_verification",
		targetDomain: params.targetDomain,
		...(params.primaryUrl ? { primaryUrl: params.primaryUrl } : {}),
		...(params.forgedValidatorDomain ? { forgedValidatorDomain: params.forgedValidatorDomain } : {}),
		result: params.result,
	};
	const buffer = Buffer.from(JSON.stringify(doc, null, 2), "utf8");
	return {
		filename: LICENSE_VERIFICATION_EVIDENCE_NAME,
		mimeType: "application/json",
		buffer,
		sha256: sha256Hex(buffer),
	};
}

/** Picks the primary official regulator URL (for `legalBrandUrl`) from high-confidence findings. */
export function officialRegulatorUrlForFindings(findings: readonly LicenseVerificationFinding[]): string | undefined {
	for (const finding of findings) {
		if (finding.confidence !== "high") continue;
		if (finding.officialHosts?.length) {
			return `https://${finding.officialHosts[0]}/`;
		}
		const matched = matchRegulatorByName(finding.regulator);
		if (matched?.officialHosts.length) {
			return `https://${matched.officialHosts[0]}/`;
		}
	}
	return undefined;
}

/**
 * Guard for secondary forged-validator domain reporting:
 * refuses own service domains, curated third-party services (`thirdPartyServiceOf`),
 * official regulator domains (`findOfficialRegulatorForHost`), and the primary site itself.
 */
export function isReportableSecondaryValidatorDomain(
	domain: string,
	primaryUrl: string,
): { allowed: true; normalizedHost: string } | { allowed: false; reason: string } {
	const normalized = normalizeHost(domain);
	if (!normalized) return { allowed: false, reason: "invalid domain" };
	if (isOwnServiceHost(normalized)) {
		return { allowed: false, reason: "belongs to Phishing Support" };
	}
	const thirdParty = thirdPartyServiceOf(normalized);
	if (thirdParty) {
		return { allowed: false, reason: `belongs to third-party service ${thirdParty.name}` };
	}
	const officialRegulator = findOfficialRegulatorForHost(normalized);
	if (officialRegulator) {
		return { allowed: false, reason: `is an official host of ${officialRegulator.canonicalName}` };
	}
	try {
		if (isSameWebsite(`https://${normalized}/`, primaryUrl)) {
			return { allowed: false, reason: "is the same website as the primary reported site" };
		}
	} catch {
		// If primaryUrl is somehow unparseable, fall through.
	}
	return { allowed: true, normalizedHost: normalized };
}

/** Builds a linked-host abuse report request for a single forged regulator validator domain. */
export function buildForgedValidatorHostRequest(params: {
	submissionId: bigint;
	primaryUrl: string;
	primaryDomain: string;
	forgedDomain: string;
	result: LicenseVerificationResult;
	userAgent?: string;
	pageScreenshot?: PageScreenshot;
}): ValidatedAbuseReportRequest {
	const normalizedForged = normalizeHost(params.forgedDomain) ?? params.forgedDomain.toLowerCase();
	const matchingFindings = params.result.findings.filter(
		(finding) =>
			finding.confidence === "high"
			&& (
				normalizeHost(finding.claimedHost ?? "") === normalizedForged
				|| finding.secondaryReportDomains.some((d) => normalizeHost(d) === normalizedForged)
			),
	);
	const primaryFinding = matchingFindings[0];
	const observedVerifyUrl = primaryFinding?.evidence.verifyUrl && normalizeHost(new URL(primaryFinding.evidence.verifyUrl).hostname) === normalizedForged
		? primaryFinding.evidence.verifyUrl
		: `https://${normalizedForged}/`;
	const regulatorName = primaryFinding?.regulator ?? "an official gaming/financial regulator";
	const officialHosts = primaryFinding?.officialHosts?.length ? primaryFinding.officialHosts.join(", ") : undefined;
	const sourceUrl = primaryFinding?.evidence.sourceUrl ?? params.primaryUrl;

	const descriptionLines = [
		`This domain (${normalizedForged}) is a typosquatted/forged regulator verification host impersonating ${regulatorName}${officialHosts ? ` (official verification hosts: ${officialHosts})` : ""}.`,
		`It was served as a license verification seal by ${params.primaryDomain} (observed at ${sourceUrl}).`,
		...(primaryFinding?.evidence.verifyUrl ? [`Observed forged validator URL: ${primaryFinding.evidence.verifyUrl}`] : []),
		...(primaryFinding?.evidence.excerpt ? [`Observed excerpt: "${primaryFinding.evidence.excerpt}"`] : []),
		...(primaryFinding?.evidence.detail ? [`Verification finding: ${primaryFinding.evidence.detail}`] : []),
	];

	const legalBrandUrl = officialRegulatorUrlForFindings(matchingFindings.length ? matchingFindings : params.result.findings);

	return linkedHostRequest({
		submissionId: params.submissionId,
		kind: "forged-regulator-validator",
		allegationCategory: "impersonation",
		url: observedVerifyUrl,
		description: descriptionLines.join("\n"),
		originalRequest: {
			kind: "license_impersonation_verification",
			targetDomain: params.primaryDomain,
			primaryUrl: params.primaryUrl,
			forgedValidatorDomain: normalizedForged,
			result: {
				...params.result,
				findings: matchingFindings.length ? matchingFindings : params.result.findings,
				secondaryReportDomains: [normalizedForged],
			},
		},
		evidenceName: LICENSE_VERIFICATION_EVIDENCE_NAME,
		...(params.userAgent ? { userAgent: params.userAgent } : {}),
		...(params.pageScreenshot ? { pageScreenshot: params.pageScreenshot } : {}),
		...(legalBrandUrl ? { legalBrandUrl } : {}),
	});
}

async function decodeScreenshots(screenshots: ReadonlyArray<{ filename: string; png: Buffer }> | undefined): Promise<DecodedEvidence[]> {
	const decoded: DecodedEvidence[] = [];
	for (const { filename, png } of screenshots ?? []) {
		if (!png?.byteLength) continue;
		try {
			decoded.push(await decodeImageEvidence({ filename, mimeType: "image/png", base64: png.toString("base64") }));
		} catch (error) {
			if (error instanceof AbuseInputError) continue;
			throw error;
		}
	}
	return decoded;
}

/** Builds the primary abuse report request when a site is reportable via verified license/regulator impersonation. */
export async function buildPrimaryLicenseImpersonationRequest(params: {
	submissionId: bigint;
	urls: string[];
	targetDomain: string;
	result: LicenseVerificationResult;
	analysisText: string;
	userAgent?: string;
	screenshots?: ReadonlyArray<{ filename: string; png: Buffer }>;
}): Promise<ValidatedAbuseReportRequest> {
	const observedUrls = [...new Set(params.urls.map((url) => normalizeObservedUrl(url.trim())))];
	const targetHost = new URL(observedUrls[0]!).hostname;
	const target = {
		ordinal: 0,
		originalInput: targetHost,
		originalInputs: [targetHost],
		...normalizeAbuseTarget(targetHost),
		observedUrls,
	};
	const description = params.analysisText.trim().slice(0, 30_000);
	const legalBrandUrl = officialRegulatorUrlForFindings(params.result.findings);
	const evidence: DecodedEvidence[] = [
		...(await decodeScreenshots(params.screenshots)),
		licenseVerificationEvidenceAttachment({
			targetDomain: params.targetDomain,
			primaryUrl: observedUrls[0],
			result: params.result,
		}),
	];

	return {
		originalRequest: {
			submissionId: params.submissionId.toString(),
			kind: "website_license_impersonation",
			urls: observedUrls,
			licenseVerification: params.result,
		},
		targets: [target],
		allegationCategory: "impersonation",
		description,
		observedUrls: [{ target: target.normalizedTarget, urls: observedUrls }],
		...(legalBrandUrl ? { legalBrandUrl } : {}),
		...(params.userAgent ? { reportedUserAgent: params.userAgent } : {}),
		evidence,
		requestPayloadHash: hashStableJson({
			submissionId: params.submissionId.toString(),
			targets: [{ normalizedTarget: target.normalizedTarget, targetType: target.targetType, urls: observedUrls }],
			description,
			...(legalBrandUrl ? { legalBrandUrl } : {}),
			evidence: evidence.map(({ filename, mimeType, sha256 }) => ({ filename, mimeType, sha256 })),
		}),
	};
}

export type SecondaryValidatorReportOutcome =
	| { kind: "reported"; domain: string; joined: boolean; joinedCaseId?: bigint }
	| { kind: "skipped"; domain: string; reason: string };

export interface LicenseImpersonationReportOutcome {
	primary?: CreatedAbuseReport;
	primaryRetracted?: boolean;
	secondary: SecondaryValidatorReportOutcome[];
}

export interface ReportLicenseImpersonationDependencies {
	createReport?: typeof AbuseRepository.createReport;
}

/**
 * Files:
 * 1. A primary `"impersonation"` abuse report for the site when it was not
 *    already reported as phishing/malware (`reportPrimary: true`).
 * 2. Linked-host secondary reports for each guarded domain in
 *    `result.secondaryReportDomains` (e.g. `cert.gcb.tw`, `validator-xcm.certria.net`).
 */
export async function reportLicenseImpersonation(
	params: {
		submissionId: bigint;
		primaryUrls: string[];
		targetDomain: string;
		result: LicenseVerificationResult;
		analysisText: string;
		reportPrimary: boolean;
		reporter: ReporterMetadata;
		userAgent?: string;
		screenshots?: ReadonlyArray<{ filename: string; png: Buffer }>;
	},
	dependencies: ReportLicenseImpersonationDependencies = {},
): Promise<LicenseImpersonationReportOutcome> {
	const createReport = dependencies.createReport ?? AbuseRepository.createReport;
	const outcome: LicenseImpersonationReportOutcome = { secondary: [] };

	if (!params.result.impersonationConfirmed) return outcome;

	const primaryUrl = params.primaryUrls[0]!;
	if (params.reportPrimary) {
		const request = await buildPrimaryLicenseImpersonationRequest({
			submissionId: params.submissionId,
			urls: params.primaryUrls,
			targetDomain: params.targetDomain,
			result: params.result,
			analysisText: params.analysisText,
			...(params.userAgent ? { userAgent: params.userAgent } : {}),
			...(params.screenshots ? { screenshots: params.screenshots } : {}),
		});
		const created = await unlessRetractedSite(createReport({
			request,
			reporter: params.reporter,
			submissionId: params.submissionId,
			subject: websiteReportSubject(primaryUrl),
		}));
		if (created) {
			outcome.primary = created;
		} else {
			outcome.primaryRetracted = true;
		}
	}

	const firstScreenshot = params.screenshots?.[0]?.png?.byteLength
		? ({ buffer: params.screenshots[0].png, mimeType: "image/png" } satisfies PageScreenshot)
		: undefined;

	for (const domain of params.result.secondaryReportDomains) {
		const guard = isReportableSecondaryValidatorDomain(domain, primaryUrl);
		if (!guard.allowed) {
			outcome.secondary.push({ kind: "skipped", domain, reason: guard.reason });
			continue;
		}
		const request = buildForgedValidatorHostRequest({
			submissionId: params.submissionId,
			primaryUrl,
			primaryDomain: params.targetDomain,
			forgedDomain: guard.normalizedHost,
			result: params.result,
			...(params.userAgent ? { userAgent: params.userAgent } : {}),
			...(firstScreenshot ? { pageScreenshot: firstScreenshot } : {}),
		});
		const created = await unlessRetractedSite(createReport({
			request,
			reporter: params.reporter,
			submissionId: params.submissionId,
			subject: reportSubjectForRequest(request),
		}));
		if (!created) {
			outcome.secondary.push({ kind: "skipped", domain: guard.normalizedHost, reason: "retracted as legitimate" });
			continue;
		}
		outcome.secondary.push({
			kind: "reported",
			domain: guard.normalizedHost,
			joined: Boolean(created.joined),
			...(created.joined ? { joinedCaseId: created.joined.submissionId } : {}),
		});
	}

	return outcome;
}
