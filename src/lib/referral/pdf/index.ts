import { generateComplaintPdf } from "./complaint";
import { generateProvidersPreservationPdf } from "./providers_timeline";
import { generateSitesIndicatorsPdf } from "./sites_evidence";
import type { GeneratedMjpPdf, MjpPdfKind, MjpPdfParams } from "./types";

export {
	ERVV_FILENAME_REGEX,
	ERVV_MAX_FILENAME_LENGTH,
	mjpPdfFilename,
	toWinAnsiSafe,
	validateErvvFilename,
	type GeneratedMjpPdf,
	type MjpPdfKind,
	type MjpPdfParams,
} from "./types";

export async function generateCampaignMjpPdf(kind: MjpPdfKind, params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	switch (kind) {
		case "complaint":
			return generateComplaintPdf(params);
		case "sites_indicators":
			return generateSitesIndicatorsPdf(params);
		case "providers_preservation":
			return generateProvidersPreservationPdf(params);
	}
}

/**
 * Generates the 3 individual ERVV-compliant PDFs for a Mein Justizpostfach filing.
 * Never wraps them in a ZIP archive.
 */
export async function generateCampaignMjpPdfs(params: MjpPdfParams): Promise<GeneratedMjpPdf[]> {
	return Promise.all([
		generateComplaintPdf(params),
		generateSitesIndicatorsPdf(params),
		generateProvidersPreservationPdf(params),
	]);
}

/** Convenient aliases matching the referral PDF API naming. */
export const generateMjpPdf = generateCampaignMjpPdf;
export const generateMjpPdfBundle = generateCampaignMjpPdfs;
