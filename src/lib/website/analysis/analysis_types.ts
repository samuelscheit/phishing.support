import type { visitSite } from "../archive/visit_site";
import type { WebsiteArchiveResult } from "../archive/types";
import type { BareVisitDependencies } from "../visit/access_gate";
import type { AnalysisClient } from "../../analysis/run";
import type { timestampEvidence } from "../../evidence/timestamp";
import type { LookupResult } from "../../exfiltration/downloads/policy";
import type { lookupMalExt, MalExtLookupResult } from "../../exfiltration/downloads/malext";
import type { DownloadLookupContext } from "../../malware/download_inspection";
import type { fetchStoreExtensionCrx } from "../../malware/extension_id";
import type { VisitAgent } from "../../site_visit/agent";
import type { DomainRegistrationLookup } from "../info/domain_registration";
import type { getInfo } from "../info/info";
import type { VisitDataSent, WebsiteLinkedExtension, WebsiteOfferedDownload } from "../types";
import type { ClipboardWrite } from "../../browser/clipboard";
import type { PopularDomains } from "../../abuse/origin/popular_domains";
import type { BrandAffiliationCheck } from "./brand_affiliation";
import type { VerifyLicenseClaimsOptions } from "../../license_verification/verify";
import type { ReportPaymentOnrampDependencies } from "../../payment_onramps/reporting";
import type { XPostReportDependencies } from "../../x_ads/reporting";

export type WebsiteCapture = WebsiteArchiveResult & {
	offeredDownload?: WebsiteOfferedDownload;
	linkedExtensions?: WebsiteLinkedExtension[];
	dataSent?: VisitDataSent[];
	clipboardWrites?: ClipboardWrite[];
};

/** Network boundaries of one website analysis; tests replace them. */
export type WebsiteAnalysisDependencies = {
	/** The visit job's: aborted, the visit ends at its next step and leaves the case to the job's recovery. */
	signal?: AbortSignal;
	getInfo?: typeof getInfo;
	/** The browser visit of the site: loads it, captures its first page and walks on. */
	visitSite?: typeof visitSite;
	analysisClient?: AnalysisClient;
	/** Waits between attempts to load the site after a browser-service failure. */
	browserBackoffMs?: readonly number[];
	/** The RFC 3161 authority call that timestamps the evidence manifest. */
	timestampEvidence?: typeof timestampEvidence;
	/** What malware scanners say about an offered file's hash or extension ID. */
	downloadLookups?: (sha256: string, context?: DownloadLookupContext) => Promise<Array<LookupResult | MalExtLookupResult>>;
	/** MalExt Sentry lookup for Chrome Web Store / Edge Add-ons extensions linked by a page. */
	lookupMalExt?: typeof lookupMalExt;
	/** Fetches the live `.crx` package for a Chrome Web Store or Edge Add-ons extension. */
	fetchStoreExtension?: typeof fetchStoreExtensionCrx;
	/** The agent that walks the site; the browser task agent in production. */
	visitAgent?: VisitAgent;
	/** How long after its first walk began a flow its destination cloaked may be walked again through another network. */
	cloakedFlowBudgetMs?: number;
	/** How long after the first walk a rotating link's other offers may still be sampled (`ROTATION_BUDGET_MS`). */
	rotationBudgetMs?: number;
	/** The request that checks what a gated page shows a visitor without its session. */
	bareVisit?: BareVisitDependencies;
	/** Who holds the domain a page is on, for the classifier to tell a brand's own site from a lookalike. */
	domainRegistration?: DomainRegistrationLookup;
	/** Whether a host belongs to the brand a phishing verdict names: its official site links to it, or both share a dedicated server, certificate, or registrant. */
	brandAffiliation?: BrandAffiliationCheck;
	/** The well-known sites (Tranco top list) a deceptive funnel's report treats with care. */
	popularDomains?: () => Promise<PopularDomains>;
	/** Optional overrides for deterministic license/regulator claim verification (e.g. injectable fetch/verifiers in tests). */
	licenseVerification?: VerifyLicenseClaimsOptions;
	/** Optional overrides for payment-onramp compliance reporting (e.g. injectable createReport in tests). */
	paymentOnrampReporting?: ReportPaymentOnrampDependencies;
	xPostReporting?: XPostReportDependencies;
};
