import { normalizeObservedUrl, type DecodedEvidence, type NormalizedAbuseTarget, type ValidatedAbuseReportRequest } from "../abuse/contracts";
import { pageScreenshotEvidence, type LinkedBrand, type PageScreenshot } from "../abuse/linked_host_report";
import { REPORT_JOIN_WINDOW_MS, type ReportSubject } from "../abuse/persistence/reports";
import { AbuseRepository, type CreatedAbuseReport } from "../abuse/repository";
import type { ReporterMetadata } from "../http/reporter_headers";
import { formatLicenseVerificationProof, licenseVerificationEvidenceAttachment } from "../license_verification/report";
import type { LicenseVerificationResult } from "../license_verification/types";
import { hashStableJson, sha256Hex, stableJson } from "../util/hash";
import { PAYMENT_ONRAMP_PROVIDERS, type PaymentOnrampDrop } from "./types";

export const PAYMENT_ONRAMP_EVIDENCE_NAME = "payment-onramp-evidence.json";

const TARGET_ID_RE = /^[A-Za-z0-9._-]{2,80}$/;

function onrampTarget(drop: PaymentOnrampDrop): NormalizedAbuseTarget {
	const meta = PAYMENT_ONRAMP_PROVIDERS[drop.provider];
	if (!meta) throw new Error(`Unsupported payment onramp provider: ${String(drop.provider)}`);
	if (!TARGET_ID_RE.test(drop.targetId)) {
		throw new Error(`Payment onramp drop has invalid targetId: ${drop.targetId}`);
	}
	const normalizedTarget = `${meta.targetPrefix}:${drop.targetId}`;
	return {
		ordinal: 0,
		originalInput: normalizedTarget,
		originalInputs: [normalizedTarget],
		normalizedTarget,
		targetType: "service_account",
		observedUrls: [normalizeObservedUrl(drop.endpointUrl)],
	};
}

function buildDescription(params: {
	drop: PaymentOnrampDrop;
	pageUrl: string;
	observedAt: Date;
	reasonSummary?: string;
	licenseVerification?: LicenseVerificationResult;
}): string {
	const { drop } = params;
	const meta = PAYMENT_ONRAMP_PROVIDERS[drop.provider];
	const lines: string[] = [
		`Payment-rail compliance notification for ${meta.displayName}: confirmed fraudulent site ${params.pageUrl} funnels victims into a ${meta.displayName} fiat-to-crypto checkout.`,
		`Notice scope: ${meta.displayName} is being notified strictly as a third-party payment-rail compliance partner (not accused of hosting or operating the fraudulent site). Please review and revoke the merchant/partner integration below and flag any associated destination crypto wallets.`,
	];

	if (params.reasonSummary?.trim()) {
		lines.push(`Why the source site is confirmed fraudulent: ${params.reasonSummary.trim()}`);
	}

	const identityParts: string[] = [
		`Provider: ${meta.displayName}`,
		`Observed endpoint: ${drop.endpointUrl}`,
		`Observed at: ${params.observedAt.toISOString()}`,
	];
	if (drop.merchantId) identityParts.push(`Merchant / partner identifier: ${drop.merchantId}`);
	if (drop.apiKey && drop.apiKey !== drop.merchantId) identityParts.push(`API key: ${drop.apiKey}`);
	if (drop.fiatCurrency) identityParts.push(`Fiat currency: ${drop.fiatCurrency}`);
	if (drop.cryptoAsset) identityParts.push(`Crypto asset: ${drop.cryptoAsset}`);
	if (drop.referrerUrl) identityParts.push(`Referrer / source URL: ${drop.referrerUrl}`);
	lines.push(identityParts.join("\n"));

	if (drop.walletAddresses.length > 0) {
		lines.push(`Extracted destination wallet address${drop.walletAddresses.length === 1 ? "" : "es"}: ${drop.walletAddresses.join(", ")}`);
	}

	if (params.licenseVerification?.impersonationConfirmed) {
		const proof = formatLicenseVerificationProof(params.licenseVerification);
		if (proof) lines.push(proof);
	}

	return lines.join("\n\n");
}

export type BuildPaymentOnrampRequestParams = {
	submissionId: bigint;
	sourceReportId: bigint;
	drop: PaymentOnrampDrop;
	pageUrl: string;
	observedAt: Date;
	/** Concise summary of why the primary site is confirmed reportable (phishing, malware, or verified impersonation). */
	reasonSummary?: string;
	licenseVerification?: LicenseVerificationResult;
	pageScreenshot?: PageScreenshot;
} & LinkedBrand;

export function buildPaymentOnrampRequest(params: BuildPaymentOnrampRequestParams): ValidatedAbuseReportRequest {
	const target = onrampTarget(params.drop);
	const reportDescription = buildDescription(params);
	const originalRequest = {
		kind: "payment_onramp_drop",
		submissionId: params.submissionId.toString(),
		sourceReportId: params.sourceReportId.toString(),
		pageUrl: params.pageUrl,
		observedAt: params.observedAt.toISOString(),
		...(params.reasonSummary ? { reasonSummary: params.reasonSummary } : {}),
		drop: params.drop,
	};
	const evidenceBuffer = Buffer.from(stableJson(originalRequest), "utf8");
	const evidence: DecodedEvidence[] = [
		{
			filename: PAYMENT_ONRAMP_EVIDENCE_NAME,
			mimeType: "application/json",
			buffer: evidenceBuffer,
			sha256: sha256Hex(evidenceBuffer),
		},
	];

	if (params.licenseVerification?.impersonationConfirmed) {
		const targetDomain = (() => {
			try {
				return new URL(params.pageUrl).hostname.toLowerCase();
			} catch {
				return params.pageUrl;
			}
		})();
		evidence.push(licenseVerificationEvidenceAttachment({
			targetDomain,
			primaryUrl: params.pageUrl,
			result: params.licenseVerification,
		}));
	}

	if (params.pageScreenshot) {
		evidence.push(pageScreenshotEvidence(params.pageScreenshot));
	}

	const idempotencyKey = `onramp:${params.submissionId.toString()}:${sha256Hex(params.drop.key).slice(0, 32)}`;
	return {
		originalRequest,
		targets: [target],
		allegationCategory: "fraud",
		description: reportDescription,
		...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
		observedUrls: [{ target: target.normalizedTarget, urls: target.observedUrls }],
		evidence,
		idempotencyKey,
		requestPayloadHash: hashStableJson({
			idempotencyKey,
			target,
			reportDescription,
			evidenceSha256: sha256Hex(evidenceBuffer),
		}),
	};
}

/**
 * Deduplication subject for a payment-onramp partner/merchant account across
 * submissions within `REPORT_JOIN_WINDOW_MS`: repeated cases funneling victims
 * into the same Banxa/Onramper/MoonPay/etc. identifier join the open report.
 */
export function paymentOnrampSubject(drop: PaymentOnrampDrop): Extract<ReportSubject, { target: string }> {
	const target = onrampTarget(drop);
	return { target: target.normalizedTarget, windowMs: REPORT_JOIN_WINDOW_MS };
}

export type ReportPaymentOnrampDependencies = {
	createReport?: typeof AbuseRepository.createReport;
};

export async function reportPaymentOnramp(
	params: BuildPaymentOnrampRequestParams & { reporter: ReporterMetadata },
	dependencies: ReportPaymentOnrampDependencies = {},
): Promise<CreatedAbuseReport> {
	const createReport = dependencies.createReport ?? AbuseRepository.createReport;
	return createReport({
		request: buildPaymentOnrampRequest(params),
		reporter: params.reporter,
		submissionId: params.submissionId,
		subject: paymentOnrampSubject(params.drop),
	});
}
