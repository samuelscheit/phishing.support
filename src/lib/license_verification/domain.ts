import { isIP } from "node:net";
import { domainToASCII } from "node:url";

import { parse } from "tldts";

export interface DomainParts {
	host: string;
	subdomain: string;
	sld: string;
	publicSuffix: string;
	registrableDomain: string;
}

/** Normalizes a hostname to lowercase ASCII (Punycode), returning undefined for IPs or malformed hosts. */
export function normalizeHost(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim().replace(/\.+$/, "");
	if (!trimmed || trimmed.length > 253 || /[\u0000-\u001f\u007f\s/@:\\]/.test(trimmed)) return undefined;
	if (isIP(trimmed)) return undefined;
	const ascii = domainToASCII(trimmed).toLowerCase();
	if (!ascii || ascii.length > 253 || !ascii.includes(".")) return undefined;
	if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(ascii)) {
		return undefined;
	}
	return ascii;
}

/** Extracts the normalized hostname from an http(s) URL; returns undefined for malformed or non-http(s) URLs. */
export function parseHttpUrlHost(rawUrl: string | undefined): string | undefined {
	if (!rawUrl) return undefined;
	const trimmed = rawUrl.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return normalizeHost(parsed.hostname);
	} catch {
		return undefined;
	}
}

/** Normalizes either a bare hostname or an http(s) URL to a lowercase ASCII hostname. */
export function normalizeDomainOrUrlHost(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
		return parseHttpUrlHost(trimmed);
	}
	const slashIndex = trimmed.indexOf("/");
	const hostPart = slashIndex === -1 ? trimmed : trimmed.slice(0, slashIndex);
	return normalizeHost(hostPart);
}

/** Splits a normalized host into subdomain, SLD, public suffix, and registrable domain via PSL (`tldts`). */
export function splitDomainParts(value: string | undefined): DomainParts | undefined {
	const host = normalizeHost(value);
	if (!host) return undefined;
	const parsed = parse(host, { allowPrivateDomains: false });
	if (!parsed.domain || !parsed.domainWithoutSuffix || !parsed.publicSuffix) return undefined;
	return {
		host,
		subdomain: parsed.subdomain ?? "",
		sld: parsed.domainWithoutSuffix,
		publicSuffix: parsed.publicSuffix,
		registrableDomain: parsed.domain,
	};
}

/** Returns the registrable domain (eTLD+1) of a host or URL, or undefined if invalid. */
export function getRegistrableDomain(value: string | undefined): string | undefined {
	const host = normalizeDomainOrUrlHost(value);
	return host ? splitDomainParts(host)?.registrableDomain : undefined;
}

/** Whether `host` equals `officialHost` or is a subdomain of it. */
export function isSameOrSubdomain(host: string, officialHost: string): boolean {
	const normalizedHost = normalizeHost(host);
	const normalizedOfficial = normalizeHost(officialHost);
	if (!normalizedHost || !normalizedOfficial) return false;
	return normalizedHost === normalizedOfficial || normalizedHost.endsWith(`.${normalizedOfficial}`);
}

/** Iterative Levenshtein edit distance between two strings. */
export function levenshteinDistance(a: string, b: string): number {
	if (a === b) return 0;
	if (a.length === 0) return b.length;
	if (b.length === 0) return a.length;

	let prev = new Array<number>(b.length + 1);
	let curr = new Array<number>(b.length + 1);
	for (let j = 0; j <= b.length; j += 1) prev[j] = j;

	for (let i = 1; i <= a.length; i += 1) {
		curr[0] = i;
		const aChar = a.charCodeAt(i - 1);
		for (let j = 1; j <= b.length; j += 1) {
			const cost = aChar === b.charCodeAt(j - 1) ? 0 : 1;
			curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
		}
		[prev, curr] = [curr, prev];
	}

	return prev[b.length]!;
}

/** Strips diacritics, lowercases, and normalizes whitespace/punctuation for token matching. */
export function normalizeTextToken(value: string): string {
	return value
		.normalize("NFD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

const LEGAL_SUFFIXES = new Set([
	"nv",
	"bv",
	"ltd",
	"limited",
	"plc",
	"inc",
	"incorporated",
	"llc",
	"lp",
	"llp",
	"corp",
	"corporation",
	"gmbh",
	"ag",
	"sa",
	"sarl",
	"sas",
	"sl",
	"srl",
	"spa",
	"pty",
	"co",
	"company",
]);

/** Normalizes a corporate/business entity name for registry comparison by stripping punctuation and common legal suffixes. */
export function normalizeEntityName(value: string): string {
	const cleaned = value
		.normalize("NFD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		// Collapse dotted abbreviations like "N.V.", "B.V.", "S.A.", "L.L.C." before splitting.
		.replace(/\b([a-z])\.([a-z])\.?(?:([a-z])\.?)?\b/g, "$1$2$3")
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
	if (!cleaned) return "";
	const tokens = cleaned.split(" ").filter(Boolean);
	while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1]!)) {
		tokens.pop();
	}
	return tokens.join(" ");
}
