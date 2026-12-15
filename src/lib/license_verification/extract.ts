import * as toon from "@toon-format/toon";
import type { ResponseFormatTextJSONSchemaConfig } from "openai/resources/responses/responses.mjs";

import { runStreamedAnalysisRun, type AnalysisClient } from "../analysis/run";
import type { CapturedNetworkRequest } from "../exfiltration/types";
import { defaultResponseModel } from "../openai/client";
import { isSameOrSubdomain, normalizeHost, parseHttpUrlHost } from "./domain";
import { detectLookalikeRegulatorHost, findOfficialRegulatorForHost } from "./regulators";
import type {
	ClaimedEntity,
	ClaimedRegulator,
	LicenseVerificationInput,
	RegulatorClaimKind,
} from "./types";

export interface LicenseClaimPageInput {
	url: string;
	title?: string;
	text?: string;
	html?: string;
}

export interface CandidateValidatorUrl {
	url: string;
	host: string;
	sourceUrl: string;
	contextKey?: string;
	excerpt?: string;
	matchKind: "lookalike_regulator" | "official_regulator" | "license_context";
	suggestedRegulator?: string;
}

export interface RelevantNetworkJson {
	url: string;
	method: string;
	bodyExcerpt: string;
}

export interface CandidateLicenseSignals {
	targetDomain: string;
	hasLicenseSignals: boolean;
	candidateUrls: CandidateValidatorUrl[];
	relevantJsonResponses: RelevantNetworkJson[];
	relevantPages: Array<{ url: string; title?: string; textExcerpt: string }>;
}

const LICENSE_URL_CONTEXT_RE = /(?:licen[cs]e|certif|validator|regulat|anjouan|gaming|gambling|verify[\s_-]*licen[cs]e|xnext|seal[\s_-]*(?:url|img|link)|registry|\b(?:gcb|cga|mga|ukgc|fca|finra|cysec|asic|bafin|esma)\b)/i;

/**
 * CMP / cookie-consent / privacy-policy attributes and paths (e.g. Google Funding
 * Choices / IAB TCF vendor lists like `data-policy-link="https://www.celtra.com/privacy"`).
 * These are third-party privacy disclosures, never regulator/license verification seals.
 */
const PRIVACY_CONSENT_CONTEXT_RE = /\b(?:data-policy-link|data-privacy|data-consent|privacy[\s_-]*policy|cookie[\s_-]*policy|legitimate[\s_-]*interest|funding[\s_-]*choices|fc-dialog|fc-preference|tcf|cmp)\b/i;
const PRIVACY_POLICY_PATH_RE = /\/(?:privacy(?:[-_]?policy)?|cookie[-_]?policy|cookies|opt[-_]?out|gdpr|ccpa|data[-_]?protection)(?:\/|$|\.)/i;

const LICENSE_TEXT_SIGNAL_RE = /\b(?:licen[cs]ed\s+(?:by|under|and\s+regulated)|gaming\s+control\s+board|gaming\s+authority|gambling\s+commission|licen[cs]e\s*(?:no\.?|number|#|:)|ogl\/\d|registration\s*(?:no\.?|number|#|:)|registered\s+(?:in|under|company|address)|regulated\s+by|verify\s+licen[cs]e|cura[cç]ao|anjouan|malta\s+gaming|cert\.gcb|cert\.cga|certria|n\.v\.|b\.v\.|limited\s+liability|financial\s+conduct\s+authority|cysec|asic|bafin)\b/i;

const LEGAL_PAGE_PATH_RE = /\/(?:licen[cs]e|legal|terms|about|imprint|impressum|regulator|compliance|footer|privacy|aml|kyc)/i;

const HTTP_URL_RE = /https?:\/\/[^\s"'<>`\\)\]\}]+/gi;

const MAX_CANDIDATE_URLS = 30;
const MAX_RELEVANT_JSON_RESPONSES = 8;
const MAX_JSON_EXCERPT_CHARS = 4_000;
const MAX_RELEVANT_PAGES = 6;
const MAX_PAGE_TEXT_CHARS = 4_000;
const MAX_EXCERPT_CHARS = 300;

function trimUrlTrailingPunctuation(raw: string): string {
	return raw.replace(/[),.;!?]+$/, "").trim();
}

function cleanShortString(value: unknown, maxLen: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value.replace(/\s+/g, " ").trim();
	if (!cleaned) return undefined;
	return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function isExternalToTarget(host: string, targetDomain: string): boolean {
	return !isSameOrSubdomain(host, targetDomain);
}

function isPrivacyOrConsentPolicyLink(url: string, contextHint: string | undefined): boolean {
	if (contextHint && PRIVACY_CONSENT_CONTEXT_RE.test(contextHint)) return true;
	try {
		const pathname = new URL(url).pathname.toLowerCase();
		if (PRIVACY_POLICY_PATH_RE.test(pathname)) return true;
	} catch {
		// ignore malformed URL
	}
	return false;
}

function classifyCandidateUrl(
	url: string,
	targetDomain: string,
	contextHint: string | undefined,
): { host: string; matchKind: CandidateValidatorUrl["matchKind"]; suggestedRegulator?: string } | undefined {
	const host = parseHttpUrlHost(url);
	if (!host || !isExternalToTarget(host, targetDomain)) return undefined;

	const official = findOfficialRegulatorForHost(host);
	if (official) {
		return { host, matchKind: "official_regulator", suggestedRegulator: official.canonicalName };
	}

	const hasLicenseContext = Boolean(contextHint && LICENSE_URL_CONTEXT_RE.test(contextHint));
	const isPrivacyLink = isPrivacyOrConsentPolicyLink(url, contextHint);

	// Privacy/CMP vendor links (such as IAB TCF `data-policy-link="https://www.celtra.com/privacy"`)
	// are never regulator/license verification seals.
	if (isPrivacyLink && !hasLicenseContext) {
		return undefined;
	}

	const lookalike = detectLookalikeRegulatorHost(host);
	if (lookalike) {
		// Bare-domain lookalikes without a validator subdomain require explicit
		// license/regulator context so unrelated third-party domains on the page
		// are never force-merged as regulator verification claims.
		if (lookalike.hasValidatorSubdomain || hasLicenseContext || LICENSE_URL_CONTEXT_RE.test(url)) {
			return { host, matchKind: "lookalike_regulator", suggestedRegulator: lookalike.regulator.canonicalName };
		}
		return undefined;
	}

	if (hasLicenseContext) {
		return { host, matchKind: "license_context" };
	}

	return undefined;
}

function walkJsonForCandidateUrls(
	value: unknown,
	keyPath: string,
	sourceUrl: string,
	targetDomain: string,
	out: CandidateValidatorUrl[],
	seen: Set<string>,
	depth = 0,
): void {
	if (depth > 8 || out.length >= MAX_CANDIDATE_URLS) return;
	if (typeof value === "string") {
		const trimmed = trimUrlTrailingPunctuation(value);
		if (/^https?:\/\//i.test(trimmed)) {
			const classified = classifyCandidateUrl(trimmed, targetDomain, `${keyPath} ${trimmed}`);
			if (classified) {
				const dedupeKey = `${trimmed.toLowerCase()}|${sourceUrl.toLowerCase()}`;
				if (!seen.has(dedupeKey)) {
					seen.add(dedupeKey);
					out.push({
						url: trimmed,
						host: classified.host,
						sourceUrl,
						...(keyPath ? { contextKey: keyPath } : {}),
						excerpt: cleanShortString(keyPath ? `${keyPath}: ${trimmed}` : trimmed, MAX_EXCERPT_CHARS),
						matchKind: classified.matchKind,
						...(classified.suggestedRegulator ? { suggestedRegulator: classified.suggestedRegulator } : {}),
					});
				}
			}
			return;
		}
		// Also check embedded URLs inside string values (e.g. HTML snippets in JSON footer fields).
		for (const match of value.matchAll(HTTP_URL_RE)) {
			if (out.length >= MAX_CANDIDATE_URLS) break;
			const candidate = trimUrlTrailingPunctuation(match[0]);
			const classified = classifyCandidateUrl(candidate, targetDomain, `${keyPath} ${value.slice(0, 200)}`);
			if (!classified) continue;
			const dedupeKey = `${candidate.toLowerCase()}|${sourceUrl.toLowerCase()}`;
			if (seen.has(dedupeKey)) continue;
			seen.add(dedupeKey);
			out.push({
				url: candidate,
				host: classified.host,
				sourceUrl,
				...(keyPath ? { contextKey: keyPath } : {}),
				excerpt: cleanShortString(value, MAX_EXCERPT_CHARS),
				matchKind: classified.matchKind,
				...(classified.suggestedRegulator ? { suggestedRegulator: classified.suggestedRegulator } : {}),
			});
		}
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length && i < 200; i += 1) {
			walkJsonForCandidateUrls(value[i], keyPath ? `${keyPath}[${i}]` : `[${i}]`, sourceUrl, targetDomain, out, seen, depth + 1);
		}
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			walkJsonForCandidateUrls(entry, keyPath ? `${keyPath}.${key}` : key, sourceUrl, targetDomain, out, seen, depth + 1);
		}
	}
}

function extractUrlsFromTextOrHtml(
	content: string,
	sourceUrl: string,
	targetDomain: string,
	out: CandidateValidatorUrl[],
	seen: Set<string>,
): void {
	if (!content || out.length >= MAX_CANDIDATE_URLS) return;
	for (const match of content.matchAll(HTTP_URL_RE)) {
		if (out.length >= MAX_CANDIDATE_URLS) break;
		const candidate = trimUrlTrailingPunctuation(match[0]);
		const start = Math.max(0, (match.index ?? 0) - 80);
		const end = Math.min(content.length, (match.index ?? 0) + candidate.length + 80);
		const surrounding = content.slice(start, end);
		const classified = classifyCandidateUrl(candidate, targetDomain, surrounding);
		if (!classified) continue;
		const dedupeKey = `${candidate.toLowerCase()}|${sourceUrl.toLowerCase()}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		out.push({
			url: candidate,
			host: classified.host,
			sourceUrl,
			excerpt: cleanShortString(surrounding, MAX_EXCERPT_CHARS),
			matchKind: classified.matchKind,
			...(classified.suggestedRegulator ? { suggestedRegulator: classified.suggestedRegulator } : {}),
		});
	}
}

/**
 * Deterministically inspects captured pages (text + HTML) and captured network
 * requests/JSON responses (such as `GET /api/f/footer`) for candidate
 * regulator/validator URLs and corporate/license claim signals.
 */
export function extractCandidateLicenseSignals(params: {
	targetDomain: string;
	pages: readonly LicenseClaimPageInput[];
	requests?: readonly CapturedNetworkRequest[];
}): CandidateLicenseSignals {
	const targetDomain = normalizeHost(params.targetDomain) ?? params.targetDomain.trim().toLowerCase();
	const candidateUrls: CandidateValidatorUrl[] = [];
	const seenCandidates = new Set<string>();
	const relevantJsonResponses: RelevantNetworkJson[] = [];
	const seenJsonUrls = new Set<string>();

	// 1. Inspect captured network requests and JSON response bodies.
	for (const request of params.requests ?? []) {
		// Check if the request URL itself hits a lookalike or official regulator validator host.
		const reqClassified = classifyCandidateUrl(request.url, targetDomain, undefined);
		if (reqClassified && (reqClassified.matchKind === "lookalike_regulator" || reqClassified.matchKind === "official_regulator")) {
			const dedupeKey = `${request.url.toLowerCase()}|${(request.documentUrl ?? request.url).toLowerCase()}`;
			if (!seenCandidates.has(dedupeKey) && candidateUrls.length < MAX_CANDIDATE_URLS) {
				seenCandidates.add(dedupeKey);
				candidateUrls.push({
					url: request.url,
					host: reqClassified.host,
					sourceUrl: request.documentUrl ?? request.url,
					excerpt: cleanShortString(`Network ${request.method} ${request.url}`, MAX_EXCERPT_CHARS),
					matchKind: reqClassified.matchKind,
					...(reqClassified.suggestedRegulator ? { suggestedRegulator: reqClassified.suggestedRegulator } : {}),
				});
			}
		}

		const body = request.response?.body;
		if (!body) continue;
		const beforeCount = candidateUrls.length;
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			parsed = undefined;
		}
		if (parsed !== undefined) {
			walkJsonForCandidateUrls(parsed, "", request.url, targetDomain, candidateUrls, seenCandidates);
		} else {
			extractUrlsFromTextOrHtml(body, request.url, targetDomain, candidateUrls, seenCandidates);
		}

		const foundCandidatesInBody = candidateUrls.length > beforeCount;
		const hasSignalInBody = foundCandidatesInBody
			|| LICENSE_TEXT_SIGNAL_RE.test(body)
			|| LICENSE_URL_CONTEXT_RE.test(request.url);
		if (hasSignalInBody && !seenJsonUrls.has(request.url) && relevantJsonResponses.length < MAX_RELEVANT_JSON_RESPONSES) {
			seenJsonUrls.add(request.url);
			relevantJsonResponses.push({
				url: request.url,
				method: request.method,
				bodyExcerpt: body.slice(0, MAX_JSON_EXCERPT_CHARS),
			});
		}
	}

	// 2. Inspect captured pages (HTML + text), prioritizing legal/license pages and pages with signals.
	const scoredPages: Array<{ score: number; url: string; title?: string; textExcerpt: string }> = [];
	let anyPageTextSignal = false;
	for (const page of params.pages) {
		if (page.html) {
			extractUrlsFromTextOrHtml(page.html, page.url, targetDomain, candidateUrls, seenCandidates);
		}
		if (page.text) {
			extractUrlsFromTextOrHtml(page.text, page.url, targetDomain, candidateUrls, seenCandidates);
		}
		const text = page.text?.trim() ?? "";
		const textMatches = LICENSE_TEXT_SIGNAL_RE.test(text);
		const pathMatches = LEGAL_PAGE_PATH_RE.test(page.url);
		if (textMatches) anyPageTextSignal = true;
		if (text.length > 0) {
			const score = (pathMatches ? 4 : 0) + (textMatches ? 2 : 0) + 1;
			// If text is long, keep the beginning + tail (where legal footers live).
			const textExcerpt = text.length <= MAX_PAGE_TEXT_CHARS
				? text
				: `${text.slice(0, Math.floor(MAX_PAGE_TEXT_CHARS / 2))}\n...\n${text.slice(-Math.floor(MAX_PAGE_TEXT_CHARS / 2))}`;
			scoredPages.push({
				score,
				url: page.url,
				...(page.title ? { title: page.title } : {}),
				textExcerpt,
			});
		}
	}

	scoredPages.sort((a, b) => b.score - a.score);
	const relevantPages = scoredPages.slice(0, MAX_RELEVANT_PAGES).map(({ url, title, textExcerpt }) => ({
		url,
		...(title ? { title } : {}),
		textExcerpt,
	}));

	const hasLicenseSignals = candidateUrls.length > 0 || relevantJsonResponses.length > 0 || anyPageTextSignal;

	return {
		targetDomain,
		hasLicenseSignals,
		candidateUrls,
		relevantJsonResponses,
		relevantPages,
	};
}

export const LICENSE_CLAIM_EXTRACTION_FORMAT: ResponseFormatTextJSONSchemaConfig = {
	type: "json_schema",
	name: "license_claim_extraction",
	strict: true,
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			claimedEntities: {
				type: "array",
				maxItems: 10,
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						name: { type: "string", minLength: 1, maxLength: 160 },
						registrationNumber: { type: ["string", "null"], maxLength: 80 },
						jurisdiction: { type: ["string", "null"], maxLength: 80 },
						sourceUrl: { type: ["string", "null"], maxLength: 500 },
						excerpt: { type: ["string", "null"], maxLength: 300 },
					},
					required: ["name", "registrationNumber", "jurisdiction", "sourceUrl", "excerpt"],
				},
			},
			claimedRegulators: {
				type: "array",
				maxItems: 15,
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						regulator: { type: "string", minLength: 1, maxLength: 160 },
						licenseNumber: { type: ["string", "null"], maxLength: 120 },
						verifyUrl: { type: ["string", "null"], maxLength: 600 },
						sourceUrl: { type: ["string", "null"], maxLength: 500 },
						excerpt: { type: ["string", "null"], maxLength: 300 },
						claimKind: { type: "string", enum: ["licensed", "standards", "certified", "unknown"] },
					},
					required: ["regulator", "licenseNumber", "verifyUrl", "sourceUrl", "excerpt", "claimKind"],
				},
			},
		},
		required: ["claimedEntities", "claimedRegulators"],
	},
};

const VALID_CLAIM_KINDS = new Set<RegulatorClaimKind>(["licensed", "standards", "certified", "unknown"]);

function parseExtractedClaims(raw: unknown): { claimedEntities: ClaimedEntity[]; claimedRegulators: ClaimedRegulator[] } {
	const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const claimedEntities: ClaimedEntity[] = [];
	if (Array.isArray(record.claimedEntities)) {
		for (const item of record.claimedEntities.slice(0, 10)) {
			const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
			const name = cleanShortString(entry?.name, 160);
			if (!name) continue;
			const registrationNumber = cleanShortString(entry?.registrationNumber, 80);
			const jurisdiction = cleanShortString(entry?.jurisdiction, 80);
			const sourceUrl = cleanShortString(entry?.sourceUrl, 500);
			const excerpt = cleanShortString(entry?.excerpt, 300);
			claimedEntities.push({
				name,
				...(registrationNumber ? { registrationNumber } : {}),
				...(jurisdiction ? { jurisdiction } : {}),
				...(sourceUrl ? { sourceUrl } : {}),
				...(excerpt ? { excerpt } : {}),
			});
		}
	}

	const claimedRegulators: ClaimedRegulator[] = [];
	if (Array.isArray(record.claimedRegulators)) {
		for (const item of record.claimedRegulators.slice(0, 15)) {
			const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
			const regulator = cleanShortString(entry?.regulator, 160);
			if (!regulator) continue;
			const licenseNumber = cleanShortString(entry?.licenseNumber, 120);
			const verifyUrl = cleanShortString(entry?.verifyUrl, 600);
			const sourceUrl = cleanShortString(entry?.sourceUrl, 500);
			const excerpt = cleanShortString(entry?.excerpt, 300);
			const rawKind = typeof entry?.claimKind === "string" ? (entry.claimKind as RegulatorClaimKind) : "unknown";
			const claimKind: RegulatorClaimKind = VALID_CLAIM_KINDS.has(rawKind) ? rawKind : "unknown";
			claimedRegulators.push({
				regulator,
				...(licenseNumber ? { licenseNumber } : {}),
				...(verifyUrl ? { verifyUrl } : {}),
				...(sourceUrl ? { sourceUrl } : {}),
				...(excerpt ? { excerpt } : {}),
				claimKind,
			});
		}
	}

	return { claimedEntities, claimedRegulators };
}

/**
 * Ensures deterministically discovered regulator/validator URLs (such as
 * `licenseUrl` or `xnextUrl` in `/api/f/footer`) are always present in
 * `claimedRegulators`, even if the LLM omitted them or was unavailable.
 */
function mergeDeterministicCandidates(
	extracted: { claimedEntities: ClaimedEntity[]; claimedRegulators: ClaimedRegulator[] },
	candidates: readonly CandidateValidatorUrl[],
): { claimedEntities: ClaimedEntity[]; claimedRegulators: ClaimedRegulator[] } {
	const seenVerifyUrls = new Set(
		extracted.claimedRegulators
			.map((claim) => claim.verifyUrl?.trim().toLowerCase())
			.filter((url): url is string => Boolean(url)),
	);
	const mergedRegulators = [...extracted.claimedRegulators];
	for (const candidate of candidates) {
		if (candidate.matchKind !== "lookalike_regulator" && candidate.matchKind !== "official_regulator") {
			continue;
		}
		const key = candidate.url.trim().toLowerCase();
		if (seenVerifyUrls.has(key)) continue;
		seenVerifyUrls.add(key);
		mergedRegulators.push({
			regulator: candidate.suggestedRegulator ?? "Regulator seal",
			verifyUrl: candidate.url,
			sourceUrl: candidate.sourceUrl,
			...(candidate.excerpt ? { excerpt: candidate.excerpt } : {}),
			claimKind: "licensed",
		});
	}
	return {
		claimedEntities: extracted.claimedEntities,
		claimedRegulators: mergedRegulators,
	};
}

export function buildLicenseClaimExtractionPrompt(signals: CandidateLicenseSignals) {
	return [
		{
			role: "system" as const,
			content: [
				"You extract explicit corporate entity, operating company, and regulatory/licensing claims from untrusted captured website evidence.",
				"Return ONLY claims explicitly stated in the provided pages, JSON API responses, or candidate validator URLs. Never invent, guess, or infer claims that are not present.",
				"For claimedEntities: extract the operating company name, registration number (if shown), jurisdiction (if shown), the exact sourceUrl where it appeared, and a short verbatim excerpt.",
				"For claimedRegulators: extract each claimed regulator or licensing authority (e.g. Curaçao Gaming Authority, Curacao Gaming Control Board, UK Gambling Commission, Malta Gaming Authority, Anjouan Gaming, FCA, CySEC, etc.), any license/certificate number (e.g. OGL/2024/...), any verification/seal/validator URL (including URLs from JSON fields like licenseUrl, xnextUrl, sealUrl, verifyUrl), the exact sourceUrl where the claim or URL appeared, a short verbatim excerpt, and claimKind:",
				'- "licensed": site explicitly claims to be licensed/regulated/authorized by the regulator or links a verification seal.',
				'- "certified": site claims a certification/seal from the body.',
				'- "standards": site only says it follows standards/guidelines without claiming a license.',
				'- "unknown": unclear.',
				"If no corporate or regulatory claims are present, return empty arrays.",
			].join("\n"),
		},
		{
			role: "user" as const,
			content: [
				{
					type: "input_text" as const,
					text: toon.encode({
						target_domain: signals.targetDomain,
						candidate_validator_urls: signals.candidateUrls.map((item) => ({
							url: item.url,
							source_url: item.sourceUrl,
							...(item.contextKey ? { field: item.contextKey } : {}),
							...(item.excerpt ? { excerpt: item.excerpt } : {}),
						})),
						network_json_responses: signals.relevantJsonResponses.map((item) => ({
							url: item.url,
							method: item.method,
							body: item.bodyExcerpt,
						})),
						captured_pages: signals.relevantPages.map((page) => ({
							url: page.url,
							...(page.title ? { title: page.title } : {}),
							text: page.textExcerpt,
						})),
					}),
				},
			],
		},
	];
}

export interface ExtractLicenseClaimsDependencies {
	client?: AnalysisClient;
}

/**
 * Extracts `LicenseVerificationInput` from captured pages and network traffic:
 * 1. Deterministically discovers candidate regulator/validator URLs and checks
 *    for corporate/license signals (skipping LLM calls when none exist).
 * 2. Runs a structured LLM extraction over the captured pages, relevant JSON
 *    responses (e.g. `/api/f/footer`), and candidate URLs.
 * 3. Deterministically merges any lookalike/official validator URLs so
 *    `verifyLicenseClaims` always checks them even if the LLM omits a field.
 */
export async function extractLicenseClaims(
	params: {
		submissionId: bigint;
		targetDomain: string;
		pages: readonly LicenseClaimPageInput[];
		requests?: readonly CapturedNetworkRequest[];
	},
	dependencies: ExtractLicenseClaimsDependencies = {},
): Promise<LicenseVerificationInput> {
	const signals = extractCandidateLicenseSignals({
		targetDomain: params.targetDomain,
		pages: params.pages,
		requests: params.requests,
	});
	if (!signals.hasLicenseSignals) {
		return {
			targetDomain: signals.targetDomain,
			claimedEntities: [],
			claimedRegulators: [],
		};
	}

	let extracted: { claimedEntities: ClaimedEntity[]; claimedRegulators: ClaimedRegulator[] } = {
		claimedEntities: [],
		claimedRegulators: [],
	};
	try {
		const { result } = await runStreamedAnalysisRun(
			{
				submissionId: params.submissionId,
				analysisKind: "classification",
				options: {
					model: defaultResponseModel,
					input: buildLicenseClaimExtractionPrompt(signals),
					text: { format: LICENSE_CLAIM_EXTRACTION_FORMAT, verbosity: "low" },
					stream: true,
				},
			},
			{ client: dependencies.client },
		);
		extracted = parseExtractedClaims(result.output_parsed);
	} catch {
		// Degrade gracefully: deterministic lookalike/official validator URLs are still merged below.
	}

	const merged = mergeDeterministicCandidates(extracted, signals.candidateUrls);
	return {
		targetDomain: signals.targetDomain,
		claimedEntities: merged.claimedEntities,
		claimedRegulators: merged.claimedRegulators,
	};
}
