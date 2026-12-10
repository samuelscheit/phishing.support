import { getRegistrableDomain, parseHttpUrlHost } from "./domain";
import {
	detectLookalikeRegulatorHost,
	findOfficialRegulatorForHost,
	isOfficialHostForRegulator,
	matchRegulatorByName,
} from "./regulators";
import type {
	LicenseVerificationFinding,
	LicenseVerificationInput,
	LicenseVerifier,
	LicenseVerifierContext,
} from "./types";

export const REGULATOR_SEAL_HOST_VERIFIER_ID = "regulator_seal_host";

/**
 * Verifier Plugin 1: Validates regulator certificate / seal verification URLs against
 * known official regulator hosts and detects typosquatted / TLD-swapped validator hosts.
 */
export function createRegulatorSealHostVerifier(): LicenseVerifier {
	return {
		id: REGULATOR_SEAL_HOST_VERIFIER_ID,
		verify(input: LicenseVerificationInput, context: LicenseVerifierContext): LicenseVerificationFinding[] {
			const observedAt = context.now().toISOString();
			const targetRegistrable = getRegistrableDomain(input.targetDomain);
			const findings: LicenseVerificationFinding[] = [];
			const seenKeys = new Set<string>();

			for (const claim of input.claimedRegulators) {
				if (!claim.verifyUrl) continue;
				const claimedHost = parseHttpUrlHost(claim.verifyUrl);
				if (!claimedHost) continue;

				const matchedRegulator = matchRegulatorByName(claim.regulator);
				const officialHostOwner = findOfficialRegulatorForHost(claimedHost);

				// Path 1: Claim explicitly names a known regulator.
				if (matchedRegulator) {
					if (isOfficialHostForRegulator(claimedHost, matchedRegulator)) {
						continue;
					}
					// If the seal points to another known regulator's official validator
					// (e.g., Certria or Antillephone for a Curaçao claim), do not flag as forged.
					if (officialHostOwner && officialHostOwner.vertical === matchedRegulator.vertical) {
						continue;
					}

					const lookalike = detectLookalikeRegulatorHost(claimedHost);
					const claimedRegistrable = getRegistrableDomain(claimedHost);

					// Avoid false positives if an LLM accidentally extracted the target site's own
					// /terms or /license page as verifyUrl, unless the host itself is a lookalike.
					if (!lookalike && targetRegistrable && claimedRegistrable === targetRegistrable) {
						continue;
					}

					const effectiveRegulator = lookalike?.regulator ?? matchedRegulator;
					const dedupeKey = `${effectiveRegulator.id}:${claimedHost}`;
					if (seenKeys.has(dedupeKey)) continue;
					seenKeys.add(dedupeKey);

					const detail = lookalike
						? `Verification URL host "${claimedHost}" is a forged lookalike (${lookalike.reason}) of official ${effectiveRegulator.canonicalName} host "${lookalike.matchedOfficialHost}".`
						: `Verification URL host "${claimedHost}" claimed for ${effectiveRegulator.canonicalName} is not an official verification host (${effectiveRegulator.officialHosts.join(", ")}).`;

					findings.push({
						verifierId: REGULATOR_SEAL_HOST_VERIFIER_ID,
						kind: "forged_regulator_seal_host",
						confidence: "high",
						regulator: effectiveRegulator.canonicalName,
						claimedHost,
						officialHosts: [...effectiveRegulator.officialHosts],
						licenseNumber: claim.licenseNumber,
						evidence: {
							sourceUrl: claim.sourceUrl,
							verifyUrl: claim.verifyUrl,
							excerpt: claim.excerpt,
							observedAt,
							detail,
						},
						secondaryReportDomains: [claimedHost],
					});
					continue;
				}

				// Path 2: Regulator name is missing, generic, or unrecognized — check lookalike patterns.
				const lookalike = detectLookalikeRegulatorHost(claimedHost);
				if (!lookalike) continue;

				const dedupeKey = `${lookalike.regulator.id}:${claimedHost}`;
				if (seenKeys.has(dedupeKey)) continue;
				seenKeys.add(dedupeKey);

				findings.push({
					verifierId: REGULATOR_SEAL_HOST_VERIFIER_ID,
					kind: "forged_regulator_seal_host",
					confidence: "high",
					regulator: lookalike.regulator.canonicalName,
					claimedHost,
					officialHosts: [...lookalike.regulator.officialHosts],
					licenseNumber: claim.licenseNumber,
					evidence: {
						sourceUrl: claim.sourceUrl,
						verifyUrl: claim.verifyUrl,
						excerpt: claim.excerpt,
						observedAt,
						detail: `Verification URL host "${claimedHost}" is a forged lookalike (${lookalike.reason}) of official ${lookalike.regulator.canonicalName} host "${lookalike.matchedOfficialHost}".`,
					},
					secondaryReportDomains: [claimedHost],
				});
			}

			return findings;
		},
	};
}
