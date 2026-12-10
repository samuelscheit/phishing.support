export {
	createDiskRegistryCache,
	createMemoryRegistryCache,
	DEFAULT_REGISTRY_CACHE_TTL_MS,
	defaultRegistryCacheDir,
} from "./cache";
export {
	CGA_DEFAULT_REGISTRY_PAGE_URL,
	CGA_REGISTRY_VERIFIER_ID,
	createCgaRegistryVerifier,
	extractPdfText,
	parseCgaRegistryText,
	type CgaRegistryEntry,
	type CgaRegistryVerifierOptions,
} from "./cga_verifier";
export { parseCsv, parseCsvRecords } from "./csv";
export {
	getRegistrableDomain,
	isSameOrSubdomain,
	levenshteinDistance,
	normalizeDomainOrUrlHost,
	normalizeEntityName,
	normalizeHost,
	normalizeTextToken,
	parseHttpUrlHost,
	splitDomainParts,
	type DomainParts,
} from "./domain";
export {
	detectLookalikeRegulatorHost,
	findOfficialRegulatorForHost,
	isOfficialHostForRegulator,
	KNOWN_REGULATORS,
	matchRegulatorByName,
	type LookalikeRegulatorMatch,
	type RegulatorDefinition,
	type RegulatorVertical,
} from "./regulators";
export {
	createRegulatorSealHostVerifier,
	REGULATOR_SEAL_HOST_VERIFIER_ID,
} from "./seal_host_verifier";
export type {
	ClaimedEntity,
	ClaimedRegulator,
	LicenseVerificationConfidence,
	LicenseVerificationEvidence,
	LicenseVerificationFinding,
	LicenseVerificationFindingKind,
	LicenseVerificationInput,
	LicenseVerificationResult,
	LicenseVerifier,
	LicenseVerifierContext,
	RegistryCache,
	RegistryCacheEntry,
	RegulatorClaimKind,
} from "./types";
export {
	createUkgcRegistryVerifier,
	parseUkgcBusinessesCsv,
	parseUkgcDomainsCsv,
	UKGC_BUSINESSES_CSV_URL,
	UKGC_DOMAINS_CSV_URL,
	UKGC_REGISTRY_VERIFIER_ID,
	type UkgcRegistryVerifierOptions,
} from "./ukgc_verifier";
export {
	createDefaultLicenseVerifiers,
	verifyLicenseClaims,
	type VerifyLicenseClaimsOptions,
} from "./verify";
export {
	buildLicenseClaimExtractionPrompt,
	extractCandidateLicenseSignals,
	extractLicenseClaims,
	LICENSE_CLAIM_EXTRACTION_FORMAT,
	type CandidateLicenseSignals,
	type CandidateValidatorUrl,
	type ExtractLicenseClaimsDependencies,
	type LicenseClaimPageInput,
	type RelevantNetworkJson,
} from "./extract";
export {
	buildForgedValidatorHostRequest,
	buildPrimaryLicenseImpersonationRequest,
	formatLicenseVerificationProof,
	isReportableSecondaryValidatorDomain,
	LICENSE_VERIFICATION_EVIDENCE_NAME,
	licenseVerificationAllowedUrls,
	licenseVerificationEvidenceAttachment,
	officialRegulatorUrlForFindings,
	readLicenseVerificationEvidence,
	reportLicenseImpersonation,
	type LicenseImpersonationReportOutcome,
	type LicenseVerificationEvidenceDocument,
	type ReportLicenseImpersonationDependencies,
	type SecondaryValidatorReportOutcome,
} from "./report";
