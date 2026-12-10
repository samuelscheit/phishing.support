import zlib from "node:zlib";

import { fetchAs, type FetchLike } from "../http/fetch";
import { serviceUserAgent } from "../network/service_identity";
import { createDiskRegistryCache, DEFAULT_REGISTRY_CACHE_TTL_MS } from "./cache";
import { getRegistrableDomain, normalizeDomainOrUrlHost, normalizeEntityName } from "./domain";
import { matchRegulatorByName } from "./regulators";
import type {
	LicenseVerificationFinding,
	LicenseVerificationInput,
	LicenseVerifier,
	LicenseVerifierContext,
	RegistryCache,
} from "./types";

export const CGA_REGISTRY_VERIFIER_ID = "curacao_cga_registry";
export const CGA_DEFAULT_REGISTRY_PAGE_URL = "https://www.gamingcontrolcuracao.org/license-registry";

const CGA_PDF_LINK_PATTERN = /https?:\/\/gamingcontrol\.spin-cdn\.com\/media\/license_registry\/[^\s"'<>]+_ogl_registry\.pdf/i;
const OGL_LICENSE_PATTERN = /\bOGL\/\d{4}\/\d{1,5}\/\d{1,5}\b/gi;
const DOMAIN_TOKEN_PATTERN = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b/gi;

export interface CgaRegistryEntry {
	licenseNumber: string;
	companyName?: string;
	registrationNumber?: string;
	domains?: string[];
}

export interface CgaRegistryVerifierOptions {
	/** Direct URL to the CGA OGL registry PDF (skips index page discovery when provided). */
	pdfUrl?: string;
	/** Registry page URL used to discover the latest `*_ogl_registry.pdf` link when `pdfUrl` is omitted. */
	registryPageUrl?: string;
	/** Optional pre-parsed index (useful for tests or external pre-indexed snapshots). */
	entries?: readonly CgaRegistryEntry[];
	/** Custom PDF-to-text extractor (defaults to dependency-light zlib stream extraction). */
	parsePdf?: (pdfBytes: Uint8Array) => Promise<string> | string;
	cacheTtlMs?: number;
	cache?: RegistryCache;
	fetch?: FetchLike;
}

function unescapePdfLiteral(raw: string): string {
	return raw
		.replace(/\\([()\\])/g, "$1")
		.replace(/\\n/g, "\n")
		.replace(/\\r/g, "\r")
		.replace(/\\t/g, "\t")
		.replace(/\\([0-7]{1,3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}

function extractTextOperators(content: string): string {
	const parts: string[] = [];

	// Extract array text operators: [(foo) -10 (bar)] TJ
	const tjArrayRegex = /\[((?:[^\]\\]|\\.)*)\]\s*TJ/g;
	for (const match of content.matchAll(tjArrayRegex)) {
		const inner = match[1] ?? "";
		const pieces: string[] = [];
		for (const strMatch of inner.matchAll(/\(((?:[^()\\]|\\.)*)\)/g)) {
			pieces.push(unescapePdfLiteral(strMatch[1] ?? ""));
		}
		if (pieces.length > 0) parts.push(pieces.join(""));
	}

	// Extract single string text operators: (foo) Tj / (foo) '
	const tjSingleRegex = /\(((?:[^()\\]|\\.)*)\)\s*(?:Tj|'|")/g;
	for (const match of content.matchAll(tjSingleRegex)) {
		parts.push(unescapePdfLiteral(match[1] ?? ""));
	}

	return parts.join("\n");
}

/**
 * Dependency-light PDF text extractor using Node's built-in `zlib.inflateSync`
 * on `FlateDecode` streams plus plain-text fallback for uncompressed PDFs.
 */
export function extractPdfText(pdfBytes: Uint8Array): string {
	const buffer = Buffer.from(pdfBytes);
	const latin1 = buffer.toString("latin1");
	const chunks: string[] = [];

	// If someone passed plain text (or an uncompressed PDF), scan it directly too.
	if (!latin1.startsWith("%PDF-")) {
		return buffer.toString("utf8");
	}

	let cursor = 0;
	while (cursor < latin1.length) {
		const streamIdx = latin1.indexOf("stream", cursor);
		if (streamIdx === -1) break;
		let start = streamIdx + "stream".length;
		if (latin1[start] === "\r" && latin1[start + 1] === "\n") start += 2;
		else if (latin1[start] === "\n" || latin1[start] === "\r") start += 1;

		const endIdx = latin1.indexOf("endstream", start);
		if (endIdx === -1) break;

		const rawSlice = buffer.subarray(start, endIdx);
		let decoded: string | undefined;
		try {
			decoded = zlib.inflateSync(rawSlice).toString("latin1");
		} catch {
			try {
				decoded = zlib.inflateRawSync(rawSlice).toString("latin1");
			} catch {
				decoded = rawSlice.toString("latin1");
			}
		}

		if (decoded) {
			const extracted = extractTextOperators(decoded);
			if (extracted.trim()) chunks.push(extracted);
		}
		cursor = endIdx + "endstream".length;
	}

	if (chunks.length > 0) {
		return chunks.join("\n");
	}

	// Fallback: direct text operator scan across uncompressed PDF body.
	const direct = extractTextOperators(latin1);
	return direct.trim() ? direct : buffer.toString("utf8");
}

/**
 * Parses extracted text from the Curaçao Gaming Authority OGL registry PDF into
 * structured entries keyed by `OGL/YYYY/NNN/NNNN` license numbers.
 */
export function parseCgaRegistryText(text: string): CgaRegistryEntry[] {
	const entries: CgaRegistryEntry[] = [];
	const matches = [...text.matchAll(OGL_LICENSE_PATTERN)];
	if (matches.length === 0) return entries;

	for (let i = 0; i < matches.length; i += 1) {
		const match = matches[i]!;
		const licenseNumber = match[0]!.toUpperCase();
		const matchIndex = match.index ?? 0;
		const prevEnd = i > 0 ? (matches[i - 1]!.index ?? 0) + matches[i - 1]![0]!.length : 0;
		const nextStart = i + 1 < matches.length ? (matches[i + 1]!.index ?? text.length) : text.length;

		// Context window around the license number (up to 240 chars before & after, bounded by neighboring OGL tokens).
		const before = text.slice(Math.max(prevEnd, matchIndex - 240), matchIndex);
		const after = text.slice(matchIndex + licenseNumber.length, Math.min(nextStart, matchIndex + licenseNumber.length + 240));
		const windowText = `${before} ${after}`.replace(/\s+/g, " ").trim();

		// Extract company name (typically ends with N.V., B.V., Ltd., Limited, etc.).
		const companyMatch = windowText.match(
			/\b([A-Z0-9][A-Za-z0-9&.,' -]{1,80}?\b(?:N\.V\.|NV|B\.V\.|BV|Ltd\.?|Limited|Inc\.?|LLC|S\.A\.))(?=$|[\s,;|)])/,
		);
		// Curaçao Chamber of Commerce (KvK) numbers are typically 5–6 digits.
		const regMatch = windowText.match(/\b(\d{5,7})\b/);

		const domains: string[] = [];
		for (const domainMatch of after.matchAll(DOMAIN_TOKEN_PATTERN)) {
			const candidate = normalizeDomainOrUrlHost(domainMatch[0]);
			if (!candidate) continue;
			if (candidate.endsWith(".pdf") || candidate.includes("spin-cdn.com") || candidate.includes("gamingcontrolcuracao.org")) {
				continue;
			}
			domains.push(candidate);
		}

		entries.push({
			licenseNumber,
			companyName: companyMatch?.[1]?.trim(),
			registrationNumber: regMatch?.[1],
			domains: domains.length > 0 ? [...new Set(domains)] : undefined,
		});
	}

	return entries;
}

async function fetchCachedBytes(
	url: string,
	cacheKey: string,
	ttlMs: number,
	cache: RegistryCache,
	fetchImpl: FetchLike | undefined,
	nowMs: number,
): Promise<Uint8Array | undefined> {
	const cached = await cache.get(cacheKey, ttlMs, nowMs);
	if (cached) return cached.data;

	try {
		const doFetch = fetchAs(serviceUserAgent, fetchImpl);
		const response = await doFetch(url, { method: "GET" });
		if (!response.ok) return undefined;
		const data = new Uint8Array(await response.arrayBuffer());
		if (data.byteLength === 0) return undefined;
		await cache.set(cacheKey, data, nowMs);
		return data;
	} catch {
		return undefined;
	}
}

async function resolveCgaPdfUrl(
	options: CgaRegistryVerifierOptions,
	cache: RegistryCache,
	fetchImpl: FetchLike | undefined,
	ttlMs: number,
	nowMs: number,
): Promise<string | undefined> {
	if (options.pdfUrl) return options.pdfUrl;
	const pageUrl = options.registryPageUrl ?? CGA_DEFAULT_REGISTRY_PAGE_URL;
	const pageBytes = await fetchCachedBytes(pageUrl, `cga-page:${pageUrl}`, ttlMs, cache, fetchImpl, nowMs);
	if (!pageBytes) return undefined;
	const html = new TextDecoder().decode(pageBytes);
	const match = html.match(CGA_PDF_LINK_PATTERN);
	return match?.[0];
}

function normalizeOglNumber(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const match = value.match(/\bOGL\/\d{4}\/\d{1,5}\/\d{1,5}\b/i);
	return match ? match[0]!.toUpperCase() : undefined;
}

function normalizeRegNumber(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const digits = value.replace(/[^0-9]/g, "");
	return digits.length >= 4 ? digits : undefined;
}

/**
 * Verifier Plugin 2b: Checks Curaçao Gaming Authority (CGA/GCB) claims against the
 * official CGA OGL license registry PDF (or pre-parsed index).
 */
export function createCgaRegistryVerifier(options: CgaRegistryVerifierOptions = {}): LicenseVerifier {
	const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_REGISTRY_CACHE_TTL_MS;
	const parsePdf = options.parsePdf ?? extractPdfText;

	return {
		id: CGA_REGISTRY_VERIFIER_ID,
		async verify(input: LicenseVerificationInput, context: LicenseVerifierContext): Promise<LicenseVerificationFinding[]> {
			const cgaClaims = input.claimedRegulators.filter(
				(claim) => matchRegulatorByName(claim.regulator)?.id === "curacao_cga",
			);
			if (cgaClaims.length === 0) return [];

			const now = context.now();
			const nowMs = now.getTime();
			const observedAt = now.toISOString();
			const cache = options.cache ?? context.cache ?? createDiskRegistryCache(context.cacheDir);
			const fetchImpl = options.fetch ?? context.fetch;

			let entries: readonly CgaRegistryEntry[] = options.entries ?? [];
			let registryUrl = options.pdfUrl ?? options.registryPageUrl ?? CGA_DEFAULT_REGISTRY_PAGE_URL;

			if (entries.length === 0) {
				const pdfUrl = await resolveCgaPdfUrl(options, cache, fetchImpl, cacheTtlMs, nowMs);
				if (!pdfUrl) return [];
				registryUrl = pdfUrl;
				const pdfBytes = await fetchCachedBytes(pdfUrl, `cga-pdf:${pdfUrl}`, cacheTtlMs, cache, fetchImpl, nowMs);
				if (!pdfBytes) return [];
				let text: string;
				try {
					text = await parsePdf(pdfBytes);
				} catch {
					return [];
				}
				entries = parseCgaRegistryText(text);
			}

			if (entries.length === 0) return [];

			const byLicense = new Map<string, CgaRegistryEntry>();
			const byNormalizedName = new Map<string, CgaRegistryEntry[]>();
			const byRegNumber = new Map<string, CgaRegistryEntry[]>();

			for (const entry of entries) {
				const lic = entry.licenseNumber.toUpperCase();
				byLicense.set(lic, entry);
				if (entry.companyName) {
					const normName = normalizeEntityName(entry.companyName);
					if (normName) {
						const list = byNormalizedName.get(normName) ?? [];
						list.push(entry);
						byNormalizedName.set(normName, list);
					}
				}
				if (entry.registrationNumber) {
					const normReg = normalizeRegNumber(entry.registrationNumber);
					if (normReg) {
						const list = byRegNumber.get(normReg) ?? [];
						list.push(entry);
						byRegNumber.set(normReg, list);
					}
				}
			}

			const findings: LicenseVerificationFinding[] = [];
			const primaryClaim = cgaClaims.find((c) => normalizeOglNumber(c.licenseNumber)) ?? cgaClaims[0]!;
			const claimedOgl = normalizeOglNumber(primaryClaim.licenseNumber);
			const targetRegistrable = getRegistrableDomain(input.targetDomain);

			// Case 1: An explicit OGL license number was claimed.
			if (claimedOgl) {
				const record = byLicense.get(claimedOgl);
				if (!record) {
					findings.push({
						verifierId: CGA_REGISTRY_VERIFIER_ID,
						kind: "registry_entity_not_listed",
						confidence: "high",
						regulator: "Curaçao Gaming Authority (CGA/GCB)",
						claimedEntity: input.claimedEntities[0]?.name,
						licenseNumber: claimedOgl,
						evidence: {
							sourceUrl: primaryClaim.sourceUrl,
							registryUrl,
							verifyUrl: primaryClaim.verifyUrl,
							excerpt: primaryClaim.excerpt,
							observedAt,
							detail: `Claimed Curaçao OGL license "${claimedOgl}" does not appear in the official CGA OGL registry.`,
						},
						secondaryReportDomains: [],
					});
					return findings;
				}

				// License exists: check if claimed company contradicts the official holder.
				if (record.companyName && input.claimedEntities.length > 0) {
					const officialNorm = normalizeEntityName(record.companyName);
					const officialReg = normalizeRegNumber(record.registrationNumber);
					const anyMatchesHolder = input.claimedEntities.some((entity) => {
						const entityNorm = normalizeEntityName(entity.name);
						const entityReg = normalizeRegNumber(entity.registrationNumber);
						return (
							(officialNorm && entityNorm === officialNorm) ||
							(officialReg && entityReg && officialReg === entityReg)
						);
					});
					if (!anyMatchesHolder) {
						findings.push({
							verifierId: CGA_REGISTRY_VERIFIER_ID,
							kind: "certificate_domain_mismatch",
							confidence: "high",
							regulator: "Curaçao Gaming Authority (CGA/GCB)",
							claimedEntity: input.claimedEntities.map((e) => e.name).join("; "),
							licenseNumber: claimedOgl,
							evidence: {
								sourceUrl: primaryClaim.sourceUrl,
								registryUrl,
								verifyUrl: primaryClaim.verifyUrl,
								excerpt: primaryClaim.excerpt,
								observedAt,
								detail: `Curaçao OGL license "${claimedOgl}" is registered to "${record.companyName}", not claimed ${input.claimedEntities.map((e) => `"${e.name}"`).join(" / ")}.`,
							},
							secondaryReportDomains: [],
						});
					}
				}

				// If the registry entry explicitly lists authorized domains, verify targetDomain is included.
				if (record.domains && record.domains.length > 0 && targetRegistrable) {
					const allowedRegistrables = new Set(
						record.domains.map((d) => getRegistrableDomain(d)).filter((d): d is string => Boolean(d)),
					);
					if (allowedRegistrables.size > 0 && !allowedRegistrables.has(targetRegistrable)) {
						findings.push({
							verifierId: CGA_REGISTRY_VERIFIER_ID,
							kind: "registry_domain_not_listed",
							confidence: "high",
							regulator: "Curaçao Gaming Authority (CGA/GCB)",
							claimedHost: targetRegistrable,
							claimedEntity: record.companyName,
							licenseNumber: claimedOgl,
							evidence: {
								sourceUrl: primaryClaim.sourceUrl,
								registryUrl,
								verifyUrl: primaryClaim.verifyUrl,
								excerpt: primaryClaim.excerpt,
								observedAt,
								detail: `Domain "${targetRegistrable}" is not among the domains listed for Curaçao OGL license "${claimedOgl}" (${record.companyName ?? "unknown holder"}).`,
							},
							secondaryReportDomains: [],
						});
					}
				}

				return findings;
			}

			// Case 2: No OGL license number claimed — check whether any claimed entity matches the CGA registry.
			if (input.claimedEntities.length > 0) {
				const matchedEntries: CgaRegistryEntry[] = [];
				for (const entity of input.claimedEntities) {
					const normName = normalizeEntityName(entity.name);
					if (normName && byNormalizedName.has(normName)) {
						matchedEntries.push(...byNormalizedName.get(normName)!);
					}
					const normReg = normalizeRegNumber(entity.registrationNumber);
					if (normReg && byRegNumber.has(normReg)) {
						matchedEntries.push(...byRegNumber.get(normReg)!);
					}
				}

				if (matchedEntries.length === 0) {
					const firstEntity = input.claimedEntities[0]!;
					findings.push({
						verifierId: CGA_REGISTRY_VERIFIER_ID,
						kind: "registry_entity_not_listed",
						confidence: "medium",
						regulator: "Curaçao Gaming Authority (CGA/GCB)",
						claimedEntity: input.claimedEntities.map((e) => e.name).join("; "),
						evidence: {
							sourceUrl: firstEntity.sourceUrl ?? primaryClaim.sourceUrl,
							registryUrl,
							verifyUrl: primaryClaim.verifyUrl,
							excerpt: firstEntity.excerpt ?? primaryClaim.excerpt,
							observedAt,
							detail: `Claimed Curaçao operating ${input.claimedEntities.length === 1 ? "entity" : "entities"} (${input.claimedEntities.map((e) => e.name).join(", ")}) not found in the official CGA OGL registry.`,
						},
						secondaryReportDomains: [],
					});
				} else if (targetRegistrable) {
					// If the matched CGA entries list authorized domains and targetDomain is absent, flag it.
					const entriesWithDomains = matchedEntries.filter((entry) => entry.domains && entry.domains.length > 0);
					if (entriesWithDomains.length > 0) {
						const allowedRegistrables = new Set(
							entriesWithDomains
								.flatMap((entry) => entry.domains ?? [])
								.map((d) => getRegistrableDomain(d))
								.filter((d): d is string => Boolean(d)),
						);
						if (allowedRegistrables.size > 0 && !allowedRegistrables.has(targetRegistrable)) {
							const refEntry = entriesWithDomains[0]!;
							findings.push({
								verifierId: CGA_REGISTRY_VERIFIER_ID,
								kind: "registry_domain_not_listed",
								confidence: "high",
								regulator: "Curaçao Gaming Authority (CGA/GCB)",
								claimedHost: targetRegistrable,
								claimedEntity: refEntry.companyName,
								licenseNumber: refEntry.licenseNumber,
								evidence: {
									sourceUrl: primaryClaim.sourceUrl,
									registryUrl,
									verifyUrl: primaryClaim.verifyUrl,
									excerpt: primaryClaim.excerpt,
									observedAt,
									detail: `Domain "${targetRegistrable}" is not listed among authorized domains for CGA licensee "${refEntry.companyName}" (${refEntry.licenseNumber}).`,
								},
								secondaryReportDomains: [],
							});
						}
					}
				}
			}

			return findings;
		},
	};
}
