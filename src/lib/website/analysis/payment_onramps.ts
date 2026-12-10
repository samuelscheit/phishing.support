import type { PageScreenshot } from "../../abuse/linked_host_report";
import type { ReporterMetadata } from "../../http/reporter_headers";
import type { LicenseVerificationResult } from "../../license_verification/types";
import {
	extractPaymentOnramps,
	PAYMENT_ONRAMP_PROVIDERS,
	reportPaymentOnramp,
	type PaymentOnrampDrop,
	type ReportPaymentOnrampDependencies,
} from "../../payment_onramps";
import { errorText } from "../../util/error_text";
import type { CapturedNetworkRequest } from "../../exfiltration/types";
import type { WebsiteNavigationHop } from "../types";
import type { WebsiteShownPage } from "../visit/visit";

/** Extracts payment onramp value drops observed during a route's visit. */
export function extractRoutePaymentOnramps(params: {
	chain: readonly WebsiteNavigationHop[];
	pages: readonly WebsiteShownPage[];
	requests?: readonly CapturedNetworkRequest[];
	sourceOrigin: string;
	observedAt?: string;
}): PaymentOnrampDrop[] {
	const visitedUrls: string[] = [];
	const pushUrl = (url: string | undefined) => {
		if (url && !visitedUrls.includes(url)) visitedUrls.push(url);
	};
	for (const hop of params.chain) {
		pushUrl(hop.url);
		if (hop.redirectTo) pushUrl(hop.redirectTo);
	}
	for (const page of params.pages) {
		pushUrl(page.url);
	}
	return extractPaymentOnramps({
		capturedRequests: params.requests ?? [],
		visitedUrls,
		sourceOrigin: params.sourceOrigin,
		...(params.observedAt ? { observedAt: params.observedAt } : {}),
	});
}

export type ReportRoutePaymentOnrampsParams = {
	submissionId: bigint;
	/** Strict gate: payment-onramp reports are ONLY filed when a confirmed primary report exists. */
	sourceReportId?: bigint;
	drops?: readonly PaymentOnrampDrop[];
	pageUrl: string;
	reasonSummary: string;
	licenseVerification?: LicenseVerificationResult;
	pageScreenshot?: PageScreenshot;
	legalBrandUrl?: string;
	reporter: ReporterMetadata;
};

/**
 * Files compliance reports for extracted payment onramps when and ONLY when
 * `sourceReportId` is present (i.e. the route produced a confirmed primary
 * phishing, malware, or verified license-impersonation report).
 * Failures are caught and logged so they never break the primary report.
 */
export async function reportRoutePaymentOnramps(
	params: ReportRoutePaymentOnrampsParams,
	dependencies: ReportPaymentOnrampDependencies = {},
): Promise<{ outcomes: string[]; reportedCount: number }> {
	if (!params.sourceReportId || !params.drops?.length) {
		return { outcomes: [], reportedCount: 0 };
	}

	const outcomes: string[] = [];
	let reportedCount = 0;

	for (const drop of params.drops) {
		const meta = PAYMENT_ONRAMP_PROVIDERS[drop.provider];
		try {
			const observedAt = Number.isNaN(Date.parse(drop.observedAt)) ? new Date() : new Date(drop.observedAt);
			const created = await reportPaymentOnramp(
				{
					submissionId: params.submissionId,
					sourceReportId: params.sourceReportId,
					drop,
					pageUrl: params.pageUrl,
					observedAt,
					reasonSummary: params.reasonSummary,
					...(params.licenseVerification?.impersonationConfirmed ? { licenseVerification: params.licenseVerification } : {}),
					...(params.pageScreenshot ? { pageScreenshot: params.pageScreenshot } : {}),
					...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
					reporter: params.reporter,
				},
				dependencies,
			);
			reportedCount += 1;
			outcomes.push(
				created.joined
					? `Payment onramp compliance notice for ${meta.displayName} (${drop.targetId}) joined existing report from case ${created.joined.submissionId.toString()}.`
					: `Payment onramp compliance notice filed for ${meta.displayName} (${drop.targetId}).`,
			);
		} catch (error) {
			console.warn(
				`Payment onramp reporting failed for ${drop.key} on submission ${params.submissionId.toString()}: ${errorText(error)}`,
			);
		}
	}

	return { outcomes, reportedCount };
}
