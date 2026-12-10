import type { FetchLike } from "../http/fetch";
import { createCgaRegistryVerifier } from "./cga_verifier";
import { normalizeHost } from "./domain";
import { createRegulatorSealHostVerifier } from "./seal_host_verifier";
import type {
	LicenseVerificationFinding,
	LicenseVerificationInput,
	LicenseVerificationResult,
	LicenseVerifier,
	LicenseVerifierContext,
	RegistryCache,
} from "./types";
import { createUkgcRegistryVerifier } from "./ukgc_verifier";

export interface VerifyLicenseClaimsOptions {
	verifiers?: readonly LicenseVerifier[];
	fetch?: FetchLike;
	cacheDir?: string;
	cache?: RegistryCache;
	now?: () => Date;
}

export function createDefaultLicenseVerifiers(): LicenseVerifier[] {
	return [
		createRegulatorSealHostVerifier(),
		createUkgcRegistryVerifier(),
		createCgaRegistryVerifier(),
	];
}

function buildSummary(
	targetDomain: string,
	impersonationConfirmed: boolean,
	findings: readonly LicenseVerificationFinding[],
	secondaryReportDomains: readonly string[],
): string {
	if (findings.length === 0) {
		return `No corporate or license impersonation indicators found for ${targetDomain}.`;
	}

	const highFindings = findings.filter((f) => f.confidence === "high");
	const mediumFindings = findings.filter((f) => f.confidence === "medium");

	if (!impersonationConfirmed) {
		return `${targetDomain}: ${mediumFindings.length} informational (medium-confidence) registry ${mediumFindings.length === 1 ? "mismatch" : "mismatches"} noted; impersonation not confirmed.`;
	}

	const highlights = highFindings.map((f) => f.evidence.detail).join(" ");
	const secondaryNote =
		secondaryReportDomains.length > 0
			? ` Secondary forged validator ${secondaryReportDomains.length === 1 ? "domain" : "domains"} to report: ${secondaryReportDomains.join(", ")}.`
			: "";
	return `Impersonation confirmed for ${targetDomain} (${highFindings.length} high-confidence ${highFindings.length === 1 ? "finding" : "findings"}). ${highlights}${secondaryNote}`;
}

/**
 * Runs all registered deterministic license/regulator verification plugins against
 * extracted claims. `impersonationConfirmed` is true only when at least one
 * high-confidence finding is produced (zero-false-positive policy).
 */
export async function verifyLicenseClaims(
	input: LicenseVerificationInput,
	options: VerifyLicenseClaimsOptions = {},
): Promise<LicenseVerificationResult> {
	const now = options.now ?? (() => new Date());
	const checkedAt = now().toISOString();
	const context: LicenseVerifierContext = {
		now,
		fetch: options.fetch,
		cacheDir: options.cacheDir,
		cache: options.cache,
	};

	const verifiers = options.verifiers ?? createDefaultLicenseVerifiers();
	const settled = await Promise.all(
		verifiers.map(async (verifier): Promise<LicenseVerificationFinding[]> => {
			try {
				return await verifier.verify(input, context);
			} catch {
				// Never let an individual verifier crash analysis; degrade gracefully.
				return [];
			}
		}),
	);

	const findings = settled.flat();
	const secondarySet = new Set<string>();
	for (const finding of findings) {
		for (const domain of finding.secondaryReportDomains) {
			const normalized = normalizeHost(domain);
			if (normalized) secondarySet.add(normalized);
		}
	}

	const secondaryReportDomains = [...secondarySet].sort();
	const impersonationConfirmed = findings.some((finding) => finding.confidence === "high");
	const summary = buildSummary(input.targetDomain, impersonationConfirmed, findings, secondaryReportDomains);

	return {
		impersonationConfirmed,
		findings,
		secondaryReportDomains,
		checkedAt,
		summary,
	};
}
