import { generateComplaintPdf } from "./pdf/complaint";
import { generateProvidersPreservationPdf } from "./pdf/providers_timeline";
import { generateSitesIndicatorsPdf } from "./pdf/sites_evidence";
import { filingSites, type GeneratedMjpPdf, type MjpPdfKind, type MjpPdfParams } from "./pdf/types";

export {
	ERVV_FILENAME_REGEX,
	ERVV_MAX_FILENAME_LENGTH,
	mjpPdfFilename,
	toWinAnsiSafe,
	validateErvvFilename,
	type GeneratedMjpPdf,
	type MjpPdfKind,
	type MjpPdfParams,
} from "./pdf/types";

/** Validate the selection once before any document loads evidence or starts rendering. */
function documents(params: MjpPdfParams) {
	const focusSites = filingSites(params);
	return {
		complaint: () => generateComplaintPdf(params, focusSites),
		sites_indicators: () => generateSitesIndicatorsPdf(params),
		providers_preservation: () => generateProvidersPreservationPdf(params),
	} satisfies Record<MjpPdfKind, () => Promise<GeneratedMjpPdf>>;
}

export async function generateCampaignMjpPdf(kind: MjpPdfKind, params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	return documents(params)[kind]();
}

/** The three individual PDFs of a filing, in submission order. */
export async function generateCampaignMjpPdfs(params: MjpPdfParams): Promise<GeneratedMjpPdf[]> {
	return Promise.all(Object.values(documents(params)).map((render) => render()));
}
