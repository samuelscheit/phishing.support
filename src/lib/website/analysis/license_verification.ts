import type { CapturedNetworkRequest } from "../../exfiltration/types";
import { normalizeDomainOrUrlHost } from "../../license_verification/domain";
import { extractLicenseClaims } from "../../license_verification/extract";
import {
	formatLicenseVerificationProof,
	type LicenseImpersonationReportOutcome,
} from "../../license_verification/report";
import type { LicenseVerificationResult } from "../../license_verification/types";
import { verifyLicenseClaims } from "../../license_verification/verify";
import type { WebsiteShownPage } from "../visit/visit";
import type { WebsiteAnalysisDependencies } from "./analysis_types";

/**
 * Runs LLM-assisted claim discovery + deterministic `verifyLicenseClaims` over
 * the pages and captured network traffic of one walked route.
 * Returns `undefined` when no corporate/regulator claims were present and no
 * findings were produced, so ordinary sites carry no extra metadata.
 */
export async function verifyCaseLicenseClaims(
	params: {
		submissionId: bigint;
		targetUrl: string;
		pages: readonly WebsiteShownPage[];
		requests?: readonly CapturedNetworkRequest[];
	},
	dependencies: WebsiteAnalysisDependencies,
): Promise<LicenseVerificationResult | undefined> {
	const targetDomain = normalizeDomainOrUrlHost(params.targetUrl);
	if (!targetDomain) return undefined;

	const input = await extractLicenseClaims(
		{
			submissionId: params.submissionId,
			targetDomain,
			pages: params.pages.map((page) => ({
				url: page.url,
				...(page.title ? { title: page.title } : {}),
				text: page.text,
				...(page.html ? { html: page.html } : {}),
			})),
			requests: params.requests,
		},
		{ client: dependencies.analysisClient },
	);

	if (input.claimedEntities.length === 0 && input.claimedRegulators.length === 0) {
		return undefined;
	}

	const result = await verifyLicenseClaims(input, dependencies.licenseVerification);
	if (!result.impersonationConfirmed && result.findings.length === 0) {
		return result;
	}
	return result;
}

/** Human-readable finding summary for `caseFinding` when license impersonation is confirmed. */
export function licenseVerificationFinding(result: LicenseVerificationResult): string {
	const proof = formatLicenseVerificationProof(result);
	return proof ? `${result.summary}\n${proof}` : result.summary;
}

/** Human-readable outcome lines for `submission.info` after filing license-impersonation reports. */
export function licenseVerificationOutcomeLines(
	pageUrl: string,
	outcome: LicenseImpersonationReportOutcome,
): string[] {
	const lines: string[] = [];
	if (outcome.primary) {
		lines.push(
			outcome.primary.joined
				? `Regulator/corporate license impersonation confirmed at ${pageUrl}; already being reported in case ${outcome.primary.joined.submissionId.toString()}, whose report now names this case too.`
				: `Regulator/corporate license impersonation confirmed at ${pageUrl}; abuse report created.`,
		);
	} else if (outcome.primaryRetracted) {
		lines.push(`Not reported: ${pageUrl} belongs to a site group retracted as legitimate.`);
	}
	for (const secondary of outcome.secondary) {
		if (secondary.kind === "reported") {
			lines.push(
				secondary.joined && secondary.joinedCaseId
					? `Forged regulator validator host ${secondary.domain} is already being reported in case ${secondary.joinedCaseId.toString()}, whose report now names this case too.`
					: `Forged regulator validator host ${secondary.domain} reported as a linked impersonation target.`,
			);
		} else {
			lines.push(`Forged regulator validator host ${secondary.domain} was not reported (${secondary.reason}).`);
		}
	}
	return lines;
}
