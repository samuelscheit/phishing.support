import { fetchAs, type FetchLike } from "../http/fetch";
import { serviceUserAgent } from "../network/service_identity";
import { createDiskRegistryCache, DEFAULT_REGISTRY_CACHE_TTL_MS } from "./cache";
import { parseCsvRecords } from "./csv";
import {
	getRegistrableDomain,
	normalizeDomainOrUrlHost,
	normalizeEntityName,
} from "./domain";
import { matchRegulatorByName } from "./regulators";
import type {
	ClaimedRegulator,
	LicenseVerificationFinding,
	LicenseVerificationInput,
	LicenseVerifier,
	LicenseVerifierContext,
	RegistryCache,
} from "./types";

export const UKGC_REGISTRY_VERIFIER_ID = "ukgc_registry";
export const UKGC_DOMAINS_CSV_URL =
	"https://www.gamblingcommission.gov.uk/downloads/business-licence-register-domain-names.csv";
export const UKGC_BUSINESSES_CSV_URL =
	"https://www.gamblingcommission.gov.uk/downloads/business-licence-register-businesses.csv";

export interface UkgcRegistryVerifierOptions {
	domainsCsvUrl?: string;
	businessesCsvUrl?: string;
	cacheTtlMs?: number;
	cache?: RegistryCache;
	fetch?: FetchLike;
}

interface UkgcParsedDomainIndex {
	hosts: Set<string>;
	registrableDomains: Set<string>;
}

interface UkgcParsedBusinessIndex {
	normalizedNames: Set<string>;
	accountNumbers: Set<string>;
}

function getColumnValue(record: Record<string, string>, candidates: readonly string[]): string | undefined {
	for (const [key, value] of Object.entries(record)) {
		const normalizedKey = key.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
		if (candidates.includes(normalizedKey)) {
			return value;
		}
	}
	return undefined;
}

export function parseUkgcDomainsCsv(csvText: string): UkgcParsedDomainIndex {
	const hosts = new Set<string>();
	const registrableDomains = new Set<string>();
	const records = parseCsvRecords(csvText);

	for (const record of records) {
		const rawDomain = getColumnValue(record, ["domain name", "domain", "website", "url"]);
		if (!rawDomain) continue;
		const host = normalizeDomainOrUrlHost(rawDomain);
		if (!host) continue;
		hosts.add(host);
		const registrable = getRegistrableDomain(host);
		if (registrable) registrableDomains.add(registrable);
	}

	return { hosts, registrableDomains };
}

export function parseUkgcBusinessesCsv(csvText: string): UkgcParsedBusinessIndex {
	const normalizedNames = new Set<string>();
	const accountNumbers = new Set<string>();
	const records = parseCsvRecords(csvText);

	for (const record of records) {
		const rawName = getColumnValue(record, [
			"account name",
			"business name",
			"licence holder",
			"license holder",
			"operator name",
			"name",
		]);
		if (rawName) {
			const normalized = normalizeEntityName(rawName);
			if (normalized) normalizedNames.add(normalized);
		}
		const rawAccount = getColumnValue(record, ["account number", "licence number", "license number"]);
		if (rawAccount) {
			const digits = rawAccount.replace(/[^a-z0-9]/gi, "").toLowerCase();
			if (digits) accountNumbers.add(digits);
		}
	}

	return { normalizedNames, accountNumbers };
}

async function fetchCachedText(
	url: string,
	cacheKey: string,
	ttlMs: number,
	cache: RegistryCache,
	fetchImpl: FetchLike | undefined,
	nowMs: number,
): Promise<string | undefined> {
	const cached = await cache.get(cacheKey, ttlMs, nowMs);
	if (cached) {
		return new TextDecoder().decode(cached.data);
	}

	try {
		const doFetch = fetchAs(serviceUserAgent, fetchImpl);
		const response = await doFetch(url, {
			method: "GET",
			headers: { accept: "text/csv,text/plain,*/*" },
		});
		if (!response.ok) return undefined;
		const text = await response.text();
		if (!text.trim()) return undefined;
		await cache.set(cacheKey, new TextEncoder().encode(text), nowMs);
		return text;
	} catch {
		return undefined;
	}
}

function isExplicitUkgcLicenseClaim(claims: readonly ClaimedRegulator[]): boolean {
	return claims.some(
		(claim) => claim.claimKind === "licensed" || Boolean(claim.licenseNumber && claim.licenseNumber.trim().length > 0),
	);
}

/**
 * Verifier Plugin 2a: Checks UKGC claims against the official UK Gambling Commission
 * daily domain-name and business-licence CSV registers.
 */
export function createUkgcRegistryVerifier(options: UkgcRegistryVerifierOptions = {}): LicenseVerifier {
	const domainsCsvUrl = options.domainsCsvUrl ?? UKGC_DOMAINS_CSV_URL;
	const businessesCsvUrl = options.businessesCsvUrl ?? UKGC_BUSINESSES_CSV_URL;
	const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_REGISTRY_CACHE_TTL_MS;

	return {
		id: UKGC_REGISTRY_VERIFIER_ID,
		async verify(input: LicenseVerificationInput, context: LicenseVerifierContext): Promise<LicenseVerificationFinding[]> {
			const ukgcClaims = input.claimedRegulators.filter(
				(claim) => matchRegulatorByName(claim.regulator)?.id === "ukgc",
			);
			if (ukgcClaims.length === 0) return [];

			const now = context.now();
			const nowMs = now.getTime();
			const observedAt = now.toISOString();
			const cache = options.cache ?? context.cache ?? createDiskRegistryCache(context.cacheDir);
			const fetchImpl = options.fetch ?? context.fetch;

			const [domainsCsv, businessesCsv] = await Promise.all([
				fetchCachedText(domainsCsvUrl, `ukgc-domains:${domainsCsvUrl}`, cacheTtlMs, cache, fetchImpl, nowMs),
				fetchCachedText(businessesCsvUrl, `ukgc-businesses:${businessesCsvUrl}`, cacheTtlMs, cache, fetchImpl, nowMs),
			]);

			const primaryClaim = ukgcClaims.find((c) => c.claimKind === "licensed" || c.licenseNumber) ?? ukgcClaims[0]!;
			const confidence = isExplicitUkgcLicenseClaim(ukgcClaims) ? "high" : "medium";
			const findings: LicenseVerificationFinding[] = [];

			const targetHost = normalizeDomainOrUrlHost(input.targetDomain);
			const targetRegistrable = getRegistrableDomain(input.targetDomain);

			let domainListed = false;
			if (domainsCsv && (targetHost || targetRegistrable)) {
				const domainIndex = parseUkgcDomainsCsv(domainsCsv);
				// Guard against malformed/empty CSV responses (e.g. HTML error page returning 200).
				if (domainIndex.hosts.size > 0) {
					domainListed = Boolean(
						(targetHost && domainIndex.hosts.has(targetHost)) ||
							(targetRegistrable && domainIndex.registrableDomains.has(targetRegistrable)),
					);
					if (!domainListed) {
						findings.push({
							verifierId: UKGC_REGISTRY_VERIFIER_ID,
							kind: "registry_domain_not_listed",
							confidence,
							regulator: "UK Gambling Commission (UKGC)",
							claimedHost: targetRegistrable ?? targetHost,
							licenseNumber: primaryClaim.licenseNumber,
							evidence: {
								sourceUrl: primaryClaim.sourceUrl,
								registryUrl: domainsCsvUrl,
								verifyUrl: primaryClaim.verifyUrl,
								excerpt: primaryClaim.excerpt,
								observedAt,
								detail:
									confidence === "high"
										? `Domain "${targetRegistrable ?? targetHost}" claims UKGC licensing but has 0 matches in the official UKGC domain register.`
										: `Domain "${targetRegistrable ?? targetHost}" references UKGC (${primaryClaim.claimKind ?? "unknown"}) and is not listed in the official UKGC domain register.`,
							},
							secondaryReportDomains: [],
						});
					}
				}
			}

			// Check claimed entities / license numbers against the UKGC businesses register
			// only if the target domain wasn't already confirmed as listed.
			if (!domainListed && businessesCsv && (input.claimedEntities.length > 0 || primaryClaim.licenseNumber)) {
				const businessIndex = parseUkgcBusinessesCsv(businessesCsv);
				if (businessIndex.normalizedNames.size > 0 || businessIndex.accountNumbers.size > 0) {
					const matchedEntity = input.claimedEntities.some((entity) => {
						const normalized = normalizeEntityName(entity.name);
						return normalized.length > 0 && businessIndex.normalizedNames.has(normalized);
					});
					const claimedLicenseDigits = primaryClaim.licenseNumber?.replace(/[^a-z0-9]/gi, "").toLowerCase();
					const matchedLicense = Boolean(
						claimedLicenseDigits && businessIndex.accountNumbers.has(claimedLicenseDigits),
					);

					if (!matchedEntity && !matchedLicense) {
						const entityNames = input.claimedEntities.map((entity) => entity.name).filter(Boolean);
						const firstEntity = input.claimedEntities[0];
						findings.push({
							verifierId: UKGC_REGISTRY_VERIFIER_ID,
							kind: "registry_entity_not_listed",
							confidence,
							regulator: "UK Gambling Commission (UKGC)",
							claimedEntity: entityNames.length > 0 ? entityNames.join("; ") : undefined,
							licenseNumber: primaryClaim.licenseNumber,
							evidence: {
								sourceUrl: firstEntity?.sourceUrl ?? primaryClaim.sourceUrl,
								registryUrl: businessesCsvUrl,
								verifyUrl: primaryClaim.verifyUrl,
								excerpt: firstEntity?.excerpt ?? primaryClaim.excerpt,
								observedAt,
								detail:
									entityNames.length > 0
										? `Claimed operating ${entityNames.length === 1 ? "entity" : "entities"} (${entityNames.join(", ")}) not found in the official UKGC business licence register.`
										: `Claimed UKGC licence/account "${primaryClaim.licenseNumber}" not found in the official UKGC business licence register.`,
							},
							secondaryReportDomains: [],
						});
					}
				}
			}

			return findings;
		},
	};
}
