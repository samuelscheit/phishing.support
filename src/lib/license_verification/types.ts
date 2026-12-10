import type { FetchLike } from "../http/fetch";

export type RegulatorClaimKind = "licensed" | "standards" | "certified" | "unknown";

export interface ClaimedEntity {
	name: string;
	registrationNumber?: string;
	jurisdiction?: string;
	sourceUrl?: string;
	excerpt?: string;
}

export interface ClaimedRegulator {
	regulator: string;
	licenseNumber?: string;
	verifyUrl?: string;
	sourceUrl?: string;
	excerpt?: string;
	claimKind?: RegulatorClaimKind;
}

export interface LicenseVerificationInput {
	targetDomain: string;
	claimedEntities: ClaimedEntity[];
	claimedRegulators: ClaimedRegulator[];
}

export type LicenseVerificationFindingKind =
	| "forged_regulator_seal_host"
	| "registry_domain_not_listed"
	| "registry_entity_not_listed"
	| "certificate_domain_mismatch";

export type LicenseVerificationConfidence = "high" | "medium";

export interface LicenseVerificationEvidence {
	sourceUrl?: string;
	registryUrl?: string;
	verifyUrl?: string;
	excerpt?: string;
	observedAt: string;
	detail: string;
}

export interface LicenseVerificationFinding {
	verifierId: string;
	kind: LicenseVerificationFindingKind;
	confidence: LicenseVerificationConfidence;
	regulator: string;
	claimedHost?: string;
	officialHosts?: string[];
	claimedEntity?: string;
	licenseNumber?: string;
	evidence: LicenseVerificationEvidence;
	secondaryReportDomains: string[];
}

export interface LicenseVerificationResult {
	impersonationConfirmed: boolean;
	findings: LicenseVerificationFinding[];
	secondaryReportDomains: string[];
	checkedAt: string;
	summary: string;
}

export interface RegistryCacheEntry {
	fetchedAt: number;
	data: Uint8Array;
}

export interface RegistryCache {
	get(key: string, maxAgeMs: number, nowMs: number): Promise<RegistryCacheEntry | undefined>;
	set(key: string, data: Uint8Array, nowMs: number): Promise<void>;
}

export interface LicenseVerifierContext {
	now: () => Date;
	fetch?: FetchLike;
	cacheDir?: string;
	cache?: RegistryCache;
}

/**
 * Pluggable verification module. Additional verticals (financial regulators,
 * company registries, etc.) implement this interface and plug into
 * `verifyLicenseClaims` without modifying the orchestrator.
 */
export interface LicenseVerifier {
	readonly id: string;
	verify(
		input: LicenseVerificationInput,
		context: LicenseVerifierContext,
	): Promise<LicenseVerificationFinding[]> | LicenseVerificationFinding[];
}
