
import { isPopularSite, loadPopularDomains, type PopularDomains } from "../abuse/origin/popular_domains";
import { normalizeDomain, normalizePublicHttpUrl } from "../abuse/security/security";
import { throwIfAborted } from "../abuse/worker/shared";
import { SubmissionsEntity } from "../db/entities/submissions";
import type { FetchLike } from "../http/fetch";
import { fetchJson } from "../network/bounded_fetch";
import { isSameOwnedSite } from "../network/registered_domain";
import { browserRequestHeaders, isOwnServiceHost } from "../network/service_identity";
import { createWebsiteSubmission, websiteSubmissionDedupeKey } from "../submissions/website";
import { DAY_MS } from "../util/date_time";
import { detachString } from "../util/text";
import { loadConfirmedXRedirectorSuffixes } from "../x_ads/sweep";
import {
	buildSldWatchIndex,
	candidateSldLabel,
	loadActiveCampaignWatches,
	verifyAndEnqueueCandidate,
	type ActiveCampaignWatch,
	type VerifyCandidateDependencies,
	type VerifyCandidateResult,
} from "./proactive_discovery";

/**
 * Direct RFC 6962 Certificate Transparency (CT) log tailer.
 *
 * Tails currently usable public CT logs from their live tree tip (never
 * backfilling old certs), extracts SAN dNSName (and CN fallback) domains from
 * both x509_entry and precert_entry leaves, matches registrable SLD labels in
 * O(1) against active phishing/malware campaigns, and hands matches to the
 * reusable kit verifier (`verifyAndEnqueueCandidate`).
 */

export const CT_LOG_LIST_URL = "https://www.gstatic.com/ct/log_list/v3/log_list.json";

const DEFAULT_MAX_LOGS = 8;
const MAX_ALLOWED_LOGS = 32;
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_WATCH_REFRESH_MS = 5 * 60_000;
/** The list changes a few times a year, but each half-year's shards end on a day. */
const LOG_LIST_REFRESH_MS = DAY_MS;
/** When the list, or a log on it, could not be read. */
const LOG_LIST_RETRY_MS = 5 * 60_000;
/** The longest a certificate issued now may last (CA/Browser Forum ballot SC-081v3, since 2026-03-15). */
const MAX_CERTIFICATE_LIFETIME_MS = 200 * DAY_MS;
/** What the free authorities phishing sites use issue: a log is chosen for these first. */
const USUAL_CERTIFICATE_LIFETIME_MS = 90 * DAY_MS;
const DEFAULT_MAX_ENTRIES_PER_POLL = 512;
const DEFAULT_CHUNK_SIZE = 64;
const DEFAULT_CACHE_MAX_ENTRIES = 10_000;
const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60_000;
const CT_REQUEST_TIMEOUT_MS = 10_000;
const CT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export const CT_REDIRECTOR_SOURCE = "ct-redirector";
const REDIRECTOR_PROBE_PATHS = ["/", "/mac", "/macos", "/dev", "/app", "/download"] as const;
const REDIRECTOR_PROBE_TIMEOUT_MS = 6_000;
const DEFAULT_MAX_REDIRECTOR_PROBES_PER_POLL = 10;
const SHORTENER_SERVICE_HOSTS = new Set(["short.io", "short.cm"]);

/** OID 2.5.29.17 (id-ce-subjectAltName) DER value bytes. */
const OID_SAN = new Uint8Array([0x55, 0x1d, 0x11]);
/** OID 2.5.4.3 (id-at-commonName) DER value bytes. */
const OID_CN = new Uint8Array([0x55, 0x04, 0x03]);

/** Priority order for selecting high-coverage public CT logs. */
const LOG_PRIORITY_PATTERNS: ReadonlyArray<RegExp> = [
	/\boak\b|letsencrypt\.org/i,
	/\b(?:argon|xenon)\b|ct\.googleapis\.com/i,
	/\bnimbus\b|ct\.cloudflare\.com/i,
	/\b(?:yeti|nessie)\b|ct\.digicert\.com/i,
	/\b(?:sabre|mammoth)\b|ct\.sectigo\.com/i,
];

export type CtLogDescriptor = {
	description: string;
	url: string;
	operator: string;
};

export type CtLogCursor = {
	log: CtLogDescriptor;
	nextIndex: number;
};

type CtLogListResponse = {
	operators?: Array<{
		name?: string;
		logs?: Array<{
			description?: string;
			url?: string;
			state?: {
				usable?: unknown;
			};
			/** The expiry dates of the certificates a sharded log takes; a log without it takes all. */
			temporal_interval?: { start_inclusive?: string; end_exclusive?: string };
		}>;
	}>;
};

type CtSthResponse = {
	tree_size: number;
	timestamp?: number;
};

type CtEntriesResponse = {
	entries?: Array<{
		leaf_input?: string;
		extra_data?: string;
	}>;
};

export type RedirectorProbeResult =
	| { status: "skipped"; reason: "existing_submission" }
	| { status: "unmatched" }
	| { status: "submitted"; probeUrl: string; targetUrl: string };

export type RedirectorProbeDependencies = {
	fetch?: FetchLike;
	loadPopularDomains?: () => Promise<PopularDomains>;
	findSubmissionIdByDedupeKey?: (dedupeKey: string) => Promise<bigint | undefined>;
	submit?: typeof createWebsiteSubmission;
	timeoutMs?: number;
};

export type CtTailerOptions = {
	fetch?: FetchLike;
	now?: () => number;
	logListUrl?: string;
	maxLogs?: number;
	pollIntervalMs?: number;
	watchRefreshMs?: number;
	maxEntriesPerPoll?: number;
	chunkSize?: number;
	cacheMaxEntries?: number;
	cacheTtlMs?: number;
	maxRedirectorProbesPerPoll?: number;
	loadWatches?: () => Promise<ActiveCampaignWatch[]>;
	loadRedirectorSuffixes?: () => Promise<string[]>;
	verifyCandidate?: (
		params: { domain: string; campaign: ActiveCampaignWatch; source: "ct_log"; signal?: AbortSignal },
		deps?: VerifyCandidateDependencies,
	) => Promise<VerifyCandidateResult>;
	verifyDependencies?: VerifyCandidateDependencies;
	probeRedirector?: (
		params: { domain: string; signal?: AbortSignal },
		deps?: RedirectorProbeDependencies,
	) => Promise<RedirectorProbeResult>;
	redirectorProbeDependencies?: RedirectorProbeDependencies;
	onError?: (context: string, error: unknown) => void;
};

export type CtPollSummary = {
	logsPolled: number;
	entriesProcessed: number;
	entriesSkipped: number;
	candidatesChecked: number;
	candidatesVerified: number;
};

/** Whether the CT tailer is enabled (enabled by default unless `CT_TAILER_ENABLED` is `"false"` or `"0"`). */
export function isCtTailerEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	const raw = env.CT_TAILER_ENABLED?.trim().toLowerCase();
	return raw !== "false" && raw !== "0";
}

function configuredMaxLogs(env: Readonly<Record<string, string | undefined>> = process.env): number {
	const parsed = Number.parseInt(env.CT_TAILER_MAX_LOGS ?? "", 10);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_MAX_LOGS;
	return Math.min(MAX_ALLOWED_LOGS, parsed);
}

// ---------------------------------------------------------------------------
// Bounded TTL dedup cache
// ---------------------------------------------------------------------------

/**
 * Fixed-capacity TTL cache backed by insertion-ordered Map so duplicate certs
 * and precerts are probed at most once without unbounded memory growth.
 */
export class BoundedTtlCache {
	private readonly entries = new Map<string, number>();

	constructor(
		private readonly maxEntries: number = DEFAULT_CACHE_MAX_ENTRIES,
		private readonly ttlMs: number = DEFAULT_CACHE_TTL_MS,
		private readonly now: () => number = Date.now,
	) {}

	has(key: string): boolean {
		const expiresAt = this.entries.get(key);
		if (expiresAt === undefined) return false;
		if (expiresAt <= this.now()) {
			this.entries.delete(key);
			return false;
		}
		return true;
	}

	add(key: string): void {
		const detachedKey = detachString(key);
		const currentTime = this.now();
		if (this.entries.has(detachedKey)) this.entries.delete(detachedKey);
		if (this.entries.size >= this.maxEntries) {
			for (const [existingKey, expiresAt] of this.entries) {
				if (expiresAt <= currentTime) this.entries.delete(existingKey);
			}
			while (this.entries.size >= this.maxEntries) {
				const oldest = this.entries.keys().next().value;
				if (oldest === undefined) break;
				this.entries.delete(oldest);
			}
		}
		this.entries.set(detachedKey, currentTime + this.ttlMs);
	}

	get size(): number {
		return this.entries.size;
	}
}

// ---------------------------------------------------------------------------
// Lightweight pure-TS ASN.1 DER reader for TBSCertificate (RFC 5280)
// ---------------------------------------------------------------------------

type DerElement = {
	tag: number;
	contentStart: number;
	contentEnd: number;
	nextOffset: number;
};

function readDerElement(buf: Uint8Array, offset: number, limit: number): DerElement | undefined {
	if (offset >= limit) return undefined;
	const tag = buf[offset]!;
	let pos = offset + 1;
	if (pos >= limit) return undefined;

	const firstLen = buf[pos++]!;
	let length: number;
	if ((firstLen & 0x80) === 0) {
		length = firstLen;
	} else {
		const numBytes = firstLen & 0x7f;
		// Indefinite length (0) or absurdly large length (> 4 bytes) is rejected.
		if (numBytes === 0 || numBytes > 4 || pos + numBytes > limit) return undefined;
		length = 0;
		for (let i = 0; i < numBytes; i++) {
			length = (length * 256) + buf[pos++]!;
		}
	}

	const contentStart = pos;
	const contentEnd = contentStart + length;
	if (contentEnd > limit) return undefined;
	return { tag, contentStart, contentEnd, nextOffset: contentEnd };
}

function bytesEqual(buf: Uint8Array, start: number, end: number, expected: Uint8Array): boolean {
	if (end - start !== expected.length) return false;
	for (let i = 0; i < expected.length; i++) {
		if (buf[start + i] !== expected[i]) return false;
	}
	return true;
}

function decodeDerString(buf: Uint8Array, tag: number, start: number, end: number): string {
	const slice = buf.subarray(start, end);
	if (tag === 0x1e) {
		// BMPString (UCS-2 / UTF-16BE)
		let result = "";
		for (let i = 0; i + 1 < slice.length; i += 2) {
			result += String.fromCharCode((slice[i]! << 8) | slice[i + 1]!);
		}
		return result;
	}
	return Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString("utf8");
}

function parseGeneralNamesDns(buf: Uint8Array, start: number, end: number): string[] {
	const seq = readDerElement(buf, start, end);
	if (!seq || seq.tag !== 0x30) return [];
	const names: string[] = [];
	let pos = seq.contentStart;
	while (pos < seq.contentEnd) {
		const item = readDerElement(buf, pos, seq.contentEnd);
		if (!item) break;
		// GeneralName dNSName ::= [2] IMPLICIT IA5String -> tag 0x82
		if (item.tag === 0x82) {
			names.push(decodeDerString(buf, 0x16, item.contentStart, item.contentEnd));
		}
		pos = item.nextOffset;
	}
	return names;
}

function parseExtensionsSan(buf: Uint8Array, start: number, end: number): string[] {
	// extensions [3] EXPLICIT Extensions -> SEQUENCE OF Extension
	const seq = readDerElement(buf, start, end);
	if (!seq || seq.tag !== 0x30) return [];
	let pos = seq.contentStart;
	while (pos < seq.contentEnd) {
		const ext = readDerElement(buf, pos, seq.contentEnd);
		if (!ext) break;
		if (ext.tag === 0x30) {
			const oid = readDerElement(buf, ext.contentStart, ext.contentEnd);
			if (oid && oid.tag === 0x06 && bytesEqual(buf, oid.contentStart, oid.contentEnd, OID_SAN)) {
				let next = readDerElement(buf, oid.nextOffset, ext.contentEnd);
				// Optional BOOLEAN critical (tag 0x01)
				if (next && next.tag === 0x01) {
					next = readDerElement(buf, next.nextOffset, ext.contentEnd);
				}
				// OCTET STRING extnValue (tag 0x04)
				if (next && next.tag === 0x04) {
					return parseGeneralNamesDns(buf, next.contentStart, next.contentEnd);
				}
			}
		}
		pos = ext.nextOffset;
	}
	return [];
}

function parseSubjectCn(buf: Uint8Array, start: number, end: number): string[] {
	const names: string[] = [];
	let pos = start;
	while (pos < end) {
		const rdnSet = readDerElement(buf, pos, end);
		if (!rdnSet) break;
		if (rdnSet.tag === 0x31) {
			let atvPos = rdnSet.contentStart;
			while (atvPos < rdnSet.contentEnd) {
				const atv = readDerElement(buf, atvPos, rdnSet.contentEnd);
				if (!atv) break;
				if (atv.tag === 0x30) {
					const oid = readDerElement(buf, atv.contentStart, atv.contentEnd);
					if (oid && oid.tag === 0x06 && bytesEqual(buf, oid.contentStart, oid.contentEnd, OID_CN)) {
						const val = readDerElement(buf, oid.nextOffset, atv.contentEnd);
						if (val) {
							names.push(decodeDerString(buf, val.tag, val.contentStart, val.contentEnd));
						}
					}
				}
				atvPos = atv.nextOffset;
			}
		}
		pos = rdnSet.nextOffset;
	}
	return names;
}

/** Normalize an extracted certificate DNS/CN name (strip wildcard, validate domain). */
function normalizeCertDomain(raw: string): string | undefined {
	const stripped = raw.trim().replace(/^\*\./, "").replace(/\.+$/, "");
	return normalizeDomain(stripped);
}

function dedupeNormalizedDomains(rawNames: readonly string[]): string[] {
	const unique = new Set<string>();
	for (const raw of rawNames) {
		const normalized = normalizeCertDomain(raw);
		if (normalized) unique.add(normalized);
	}
	return [...unique];
}

/**
 * Extract normalized domain names from a DER-encoded `TBSCertificate`
 * (precert_entry). Prefers SAN `dNSName` (OID 2.5.29.17) and falls back to
 * Subject `CN` (OID 2.5.4.3).
 */
export function extractDomainsFromTbsCertificate(tbsDer: Uint8Array): string[] {
	const root = readDerElement(tbsDer, 0, tbsDer.length);
	if (!root || root.tag !== 0x30) return [];

	let pos = root.contentStart;
	const end = root.contentEnd;

	// Optional [0] EXPLICIT version (tag 0xA0)
	let field = readDerElement(tbsDer, pos, end);
	if (!field) return [];
	if (field.tag === 0xa0) {
		pos = field.nextOffset;
		field = readDerElement(tbsDer, pos, end);
		if (!field) return [];
	}

	// serialNumber (INTEGER)
	pos = field.nextOffset;
	// signature (AlgorithmIdentifier)
	const signature = readDerElement(tbsDer, pos, end);
	if (!signature) return [];
	pos = signature.nextOffset;
	// issuer (Name)
	const issuer = readDerElement(tbsDer, pos, end);
	if (!issuer) return [];
	pos = issuer.nextOffset;
	// validity (Validity)
	const validity = readDerElement(tbsDer, pos, end);
	if (!validity) return [];
	pos = validity.nextOffset;
	// subject (Name)
	const subject = readDerElement(tbsDer, pos, end);
	if (!subject) return [];
	pos = subject.nextOffset;
	// subjectPublicKeyInfo (SubjectPublicKeyInfo)
	const spki = readDerElement(tbsDer, pos, end);
	if (!spki) return [];
	pos = spki.nextOffset;

	// Optional fields: [1] issuerUniqueID, [2] subjectUniqueID, [3] extensions
	while (pos < end) {
		const opt = readDerElement(tbsDer, pos, end);
		if (!opt) break;
		if (opt.tag === 0xa3) {
			const sanNames = parseExtensionsSan(tbsDer, opt.contentStart, opt.contentEnd);
			if (sanNames.length > 0) return dedupeNormalizedDomains(sanNames);
		}
		pos = opt.nextOffset;
	}

	// Fallback to Subject CN when SAN extension has no dNSName entries.
	if (subject.tag === 0x30) {
		return dedupeNormalizedDomains(parseSubjectCn(tbsDer, subject.contentStart, subject.contentEnd));
	}
	return [];
}

/**
 * Extract normalized domain names from a DER-encoded X.509 certificate
 * (`x509_entry`): `Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm,
 * signature }`, so its names are those of its first element, read like a
 * precert's. Empty subjects (SAN-only certificates) and malformed entries
 * yield SAN names or none.
 */
function extractDomainsFromX509Der(certDer: Uint8Array): string[] {
	const certificate = readDerElement(certDer, 0, certDer.length);
	if (!certificate || certificate.tag !== 0x30) return [];
	const tbs = readDerElement(certDer, certificate.contentStart, certificate.contentEnd);
	if (!tbs || tbs.tag !== 0x30) return [];
	return extractDomainsFromTbsCertificate(certDer.subarray(certificate.contentStart, tbs.nextOffset));
}

/**
 * Parse an RFC 6962 `MerkleTreeLeaf` (base64 string or raw bytes) and return
 * normalized domain names with leading `*.` wildcards stripped.
 */
export function parseMerkleTreeLeafDomains(leafInput: string | Uint8Array): string[] {
	const buf = typeof leafInput === "string" ? Buffer.from(leafInput, "base64") : leafInput;
	// Minimum header: version(1) + leaf_type(1) + timestamp(8) + entry_type(2) = 12 bytes
	if (buf.length < 15) return [];

	const version = buf[0];
	const leafType = buf[1];
	if (version !== 0 || leafType !== 0) return [];

	const entryType = (buf[10]! << 8) | buf[11]!;
	if (entryType === 0) {
		// x509_entry: 3-byte uint24 length + DER X.509 cert
		const certLen = (buf[12]! << 16) | (buf[13]! << 8) | buf[14]!;
		const start = 15;
		const end = start + certLen;
		if (certLen === 0 || end > buf.length) return [];
		return extractDomainsFromX509Der(buf.subarray(start, end));
	}

	if (entryType === 1) {
		// precert_entry: 32-byte issuer_key_hash + 3-byte uint24 length + DER TBSCertificate
		if (buf.length < 47) return [];
		const tbsLen = (buf[44]! << 16) | (buf[45]! << 8) | buf[46]!;
		const start = 47;
		const end = start + tbsLen;
		if (tbsLen === 0 || end > buf.length) return [];
		return extractDomainsFromTbsCertificate(buf.subarray(start, end));
	}

	return [];
}

// ---------------------------------------------------------------------------
// CT Log List Discovery
// ---------------------------------------------------------------------------

function logPriorityRank(log: CtLogDescriptor): number {
	const haystack = `${log.operator} ${log.description} ${log.url}`;
	for (let i = 0; i < LOG_PRIORITY_PATTERNS.length; i++) {
		if (LOG_PRIORITY_PATTERNS[i]!.test(haystack)) return i;
	}
	return LOG_PRIORITY_PATTERNS.length;
}

/**
 * Select currently usable CT logs from Google's v3 log list, prioritizing
 * major public logs (Let's Encrypt Oak, Google Argon/Xenon, Cloudflare Nimbus,
 * DigiCert Yeti/Nessie, Sectigo Sabre/Mammoth) and capping at `maxLogs`.
 * A log is sharded by when its certificates expire: one no certificate
 * issued now belongs in is left out, and those taking the usual 90-day
 * certificates come first.
 */
export function selectUsableCtLogs(list: CtLogListResponse, maxLogs: number = DEFAULT_MAX_LOGS, now: number = Date.now()): CtLogDescriptor[] {
	const usable: Array<CtLogDescriptor & { takesUsual: boolean }> = [];
	const seenUrls = new Set<string>();

	for (const operator of list.operators ?? []) {
		const operatorName = operator.name ?? "unknown";
		for (const log of operator.logs ?? []) {
			if (!log.state?.usable || !log.url) continue;
			const trimmed = log.url.trim().replace(/\/+$/, "");
			if (!trimmed.startsWith("https://") || seenUrls.has(trimmed)) continue;
			const { start_inclusive: from, end_exclusive: to } = log.temporal_interval ?? {};
			const start = from ? Date.parse(from) : -Infinity;
			const end = to ? Date.parse(to) : Infinity;
			if (end <= now || start > now + MAX_CERTIFICATE_LIFETIME_MS) continue;
			seenUrls.add(trimmed);
			usable.push({
				description: log.description ?? trimmed,
				url: trimmed,
				operator: operatorName,
				takesUsual: start <= now + USUAL_CERTIFICATE_LIFETIME_MS && now + USUAL_CERTIFICATE_LIFETIME_MS < end,
			});
		}
	}

	return usable
		.sort((a, b) => Number(b.takesUsual) - Number(a.takesUsual) || logPriorityRank(a) - logPriorityRank(b) || a.description.localeCompare(b.description))
		.slice(0, Math.max(1, maxLogs))
		.map(({ takesUsual: _takesUsual, ...log }) => log);
}

// ---------------------------------------------------------------------------
// Watched Redirector Subdomain Probing (e.g. *.s.gy Short.io certs in CT)
// ---------------------------------------------------------------------------

/** Return the matching watched redirector suffix if `domain` is a subdomain of one (never the bare apex). */
export function matchedRedirectorSuffix(domain: string, suffixes: ReadonlySet<string>): string | undefined {
	const normalized = normalizeDomain(domain);
	if (!normalized) return undefined;
	for (const suffix of suffixes) {
		if (normalized.length > suffix.length + 1 && normalized.endsWith(`.${suffix}`)) return suffix;
	}
	return undefined;
}

function isShortenerServiceHost(hostname: string): boolean {
	for (const host of SHORTENER_SERVICE_HOSTS) {
		if (hostname === host || hostname.endsWith(`.${host}`)) return true;
	}
	return false;
}

/**
 * Probe a newly-minted redirector subdomain (e.g. `alcove.s.gy`) with cheap
 * non-following GET requests on common campaign paths. On the first external
 * 3xx redirect to a non-popular target, enqueue the redirector URL for full
 * visit/classification.
 */
export async function probeRedirectorSubdomain(
	params: { domain: string; signal?: AbortSignal },
	deps: RedirectorProbeDependencies = {},
): Promise<RedirectorProbeResult> {
	const { domain, signal } = params;
	throwIfAborted(signal);
	const fetchImpl: FetchLike = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
	const timeoutMs = deps.timeoutMs ?? REDIRECTOR_PROBE_TIMEOUT_MS;
	const popular = await (deps.loadPopularDomains ?? loadPopularDomains)();
	const findSubmission = deps.findSubmissionIdByDedupeKey ?? ((key: string) => SubmissionsEntity.findIdByDedupeKey(key));
	const submit = deps.submit ?? createWebsiteSubmission;

	for (const path of REDIRECTOR_PROBE_PATHS) {
		throwIfAborted(signal);
		const probeUrl = `https://${domain}${path}`;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		let response: Response | undefined;
		try {
			timer = setTimeout(() => controller.abort(), timeoutMs);
			response = await fetchImpl(probeUrl, {
				method: "GET",
				headers: browserRequestHeaders,
				redirect: "manual",
				signal: combinedSignal,
			});
			void response.body?.cancel();
		} catch (error) {
			if (signal?.aborted) throw error;
			continue;
		} finally {
			if (timer) clearTimeout(timer);
		}

		if (response.status < 300 || response.status >= 400) continue;
		const location = response.headers.get("location")?.trim();
		if (!location) continue;

		let resolved: string;
		try {
			resolved = new URL(location, probeUrl).toString();
		} catch {
			continue;
		}
		const targetUrl = normalizePublicHttpUrl(resolved);
		if (!targetUrl) continue;

		const targetHost = new URL(targetUrl).hostname.toLowerCase();
		if (
			isSameOwnedSite(targetHost, domain)
			|| isOwnServiceHost(targetHost)
			|| isShortenerServiceHost(targetHost)
			|| isPopularSite(targetHost, popular)
		) {
			continue;
		}

		if (
			await findSubmission(websiteSubmissionDedupeKey(probeUrl)) !== undefined
			|| await findSubmission(websiteSubmissionDedupeKey(targetUrl)) !== undefined
		) {
			return { status: "skipped", reason: "existing_submission" };
		}

		await submit({
			url: probeUrl,
			source: `${CT_REDIRECTOR_SOURCE}:${domain}`,
			fairKey: `source:${CT_REDIRECTOR_SOURCE}`,
		});
		return { status: "submitted", probeUrl, targetUrl };
	}

	return { status: "unmatched" };
}

// ---------------------------------------------------------------------------
// CT Tailer Engine
// ---------------------------------------------------------------------------

export class CtTailer {
	private readonly fetchImpl?: FetchLike;
	private readonly now: () => number;
	private readonly logListUrl: string;
	private readonly maxLogs: number;
	private readonly pollIntervalMs: number;
	private readonly watchRefreshMs: number;
	private readonly maxEntriesPerPoll: number;
	private readonly chunkSize: number;
	private readonly maxRedirectorProbesPerPoll: number;
	private readonly cache: BoundedTtlCache;
	private readonly loadWatches: () => Promise<ActiveCampaignWatch[]>;
	private readonly loadRedirectorSuffixes: () => Promise<string[]>;
	private readonly verifyCandidate: NonNullable<CtTailerOptions["verifyCandidate"]>;
	private readonly verifyDependencies?: VerifyCandidateDependencies;
	private readonly probeRedirector: NonNullable<CtTailerOptions["probeRedirector"]>;
	private readonly redirectorProbeDependencies?: RedirectorProbeDependencies;
	private readonly onError: (context: string, error: unknown) => void;
	/** What failed when it was last tried (`failed`). */
	private readonly failing = new Set<string>();
	private nextLogRefreshAt = 0;

	private cursors: CtLogCursor[] = [];
	private watchIndex = new Map<string, ActiveCampaignWatch[]>();
	private redirectorSuffixes = new Set<string>();
	private lastWatchRefreshAt = 0;

	private controller: AbortController | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private stopped = true;

	constructor(options: CtTailerOptions = {}) {
		this.fetchImpl = options.fetch;
		this.now = options.now ?? Date.now;
		this.logListUrl = options.logListUrl ?? CT_LOG_LIST_URL;
		this.maxLogs = Math.min(MAX_ALLOWED_LOGS, Math.max(1, options.maxLogs ?? configuredMaxLogs()));
		this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
		this.watchRefreshMs = Math.max(1_000, options.watchRefreshMs ?? DEFAULT_WATCH_REFRESH_MS);
		this.maxEntriesPerPoll = Math.max(1, options.maxEntriesPerPoll ?? DEFAULT_MAX_ENTRIES_PER_POLL);
		this.chunkSize = Math.max(1, Math.min(this.maxEntriesPerPoll, options.chunkSize ?? DEFAULT_CHUNK_SIZE));
		this.maxRedirectorProbesPerPoll = Math.max(0, options.maxRedirectorProbesPerPoll ?? DEFAULT_MAX_REDIRECTOR_PROBES_PER_POLL);
		this.cache = new BoundedTtlCache(
			options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES,
			options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
			this.now,
		);
		this.loadWatches = options.loadWatches ?? (() => loadActiveCampaignWatches({ includeNsPairs: false }));
		this.loadRedirectorSuffixes = options.loadRedirectorSuffixes
			?? (options.loadWatches ? (async () => []) : (() => loadConfirmedXRedirectorSuffixes()));
		this.verifyCandidate = options.verifyCandidate ?? verifyAndEnqueueCandidate;
		this.verifyDependencies = options.verifyDependencies;
		this.probeRedirector = options.probeRedirector ?? probeRedirectorSubdomain;
		this.redirectorProbeDependencies = options.redirectorProbeDependencies;
		this.onError = options.onError ?? ((context, error) => console.warn(`[ct-tailer] ${context}:`, error));
	}

	/** Current per-log cursors (for observability and testing). */
	getCursors(): readonly CtLogCursor[] {
		return this.cursors;
	}

	/** Current number of watched SLD labels. */
	get watchedLabelCount(): number {
		return this.watchIndex.size;
	}

	/** Current number of watched redirector suffixes (e.g. `s.gy`). */
	get watchedRedirectorCount(): number {
		return this.redirectorSuffixes.size;
	}

	/** Refresh the active campaign SLD watch-list and confirmed redirector suffixes. */
	async refreshWatches(): Promise<number> {
		const [watches, suffixes] = await Promise.all([
			this.loadWatches(),
			this.loadRedirectorSuffixes(),
		]);
		this.watchIndex = buildSldWatchIndex(watches);
		this.redirectorSuffixes = new Set(suffixes.map((s) => normalizeDomain(s)).filter((s): s is string => Boolean(s)));
		this.lastWatchRefreshAt = this.now();
		return this.watchIndex.size;
	}

	/** What failed is reported once, and again only after it worked: a log can stay down for days. */
	private failed(context: string, error: unknown): void {
		if (this.failing.has(context)) return;
		this.failing.add(context);
		this.onError(context, error);
	}

	/**
	 * Read the log list and follow the logs it names now: a log already
	 * followed goes on from its cursor, a new one starts at its live tree tip,
	 * one no longer chosen ends.
	 */
	async refreshLogs(signal?: AbortSignal): Promise<number> {
		throwIfAborted(signal);
		this.nextLogRefreshAt = this.now() + LOG_LIST_RETRY_MS;
		const list = await fetchJson<CtLogListResponse>(
			this.logListUrl,
			{ headers: { Accept: "application/json" }, signal },
			{ fetch: this.fetchImpl, timeoutMs: CT_REQUEST_TIMEOUT_MS, attempts: 2, maxResponseBytes: CT_MAX_RESPONSE_BYTES },
		);
		if (!list) return this.cursors.length;
		this.failing.delete("discover logs");

		const followed = new Map(this.cursors.map((cursor) => [cursor.log.url, cursor]));
		const cursors: CtLogCursor[] = [];
		let complete = true;
		for (const log of selectUsableCtLogs(list, this.maxLogs, this.now())) {
			throwIfAborted(signal);
			const known = followed.get(log.url);
			if (known) {
				cursors.push(known);
				continue;
			}
			const context = `init STH ${log.description}`;
			try {
				const sth = await this.fetchSth(log.url, signal);
				if (sth && Number.isSafeInteger(sth.tree_size) && sth.tree_size >= 0) {
					cursors.push({ log, nextIndex: sth.tree_size });
					this.failing.delete(context);
					continue;
				}
			} catch (error) {
				if (signal?.aborted) throw error;
				this.failed(context, error);
			}
			complete = false;
		}
		this.cursors = cursors;
		if (complete) this.nextLogRefreshAt = this.now() + LOG_LIST_REFRESH_MS;
		return this.cursors.length;
	}

	private async fetchSth(logUrl: string, signal?: AbortSignal): Promise<CtSthResponse | undefined> {
		return fetchJson<CtSthResponse>(
			`${logUrl}/ct/v1/get-sth`,
			{ headers: { Accept: "application/json" }, signal },
			{ fetch: this.fetchImpl, timeoutMs: CT_REQUEST_TIMEOUT_MS, attempts: 1, maxResponseBytes: 64 * 1024 },
		);
	}

	private async fetchLeafInputs(logUrl: string, start: number, end: number, signal?: AbortSignal): Promise<Array<string | undefined> | undefined> {
		const response = await fetchJson<CtEntriesResponse>(
			`${logUrl}/ct/v1/get-entries?start=${start}&end=${end}`,
			{ headers: { Accept: "application/json" }, signal },
			{ fetch: this.fetchImpl, timeoutMs: CT_REQUEST_TIMEOUT_MS, attempts: 1, maxResponseBytes: CT_MAX_RESPONSE_BYTES },
		);
		const entries = response?.entries;
		if (!entries || entries.length === 0) return undefined;
		// Discard unused `extra_data` cert chains immediately so multi-MB chains are not retained across async probes.
		return entries.map((entry) => entry.leaf_input);
	}

	/** Poll a single CT log from its cursor, with bounded skip-ahead and error isolation. */
	async pollLog(cursor: CtLogCursor, signal?: AbortSignal): Promise<{ entriesProcessed: number; entriesSkipped: number; candidatesChecked: number; candidatesVerified: number }> {
		throwIfAborted(signal);
		const sth = await this.fetchSth(cursor.log.url, signal);
		if (!sth || !Number.isSafeInteger(sth.tree_size) || sth.tree_size <= cursor.nextIndex) {
			return { entriesProcessed: 0, entriesSkipped: 0, candidatesChecked: 0, candidatesVerified: 0 };
		}

		// When no active campaigns or redirector suffixes are watched, stay at tip without downloading entries.
		if (this.watchIndex.size === 0 && this.redirectorSuffixes.size === 0) {
			const skipped = sth.tree_size - cursor.nextIndex;
			cursor.nextIndex = sth.tree_size;
			return { entriesProcessed: 0, entriesSkipped: skipped, candidatesChecked: 0, candidatesVerified: 0 };
		}

		let start = cursor.nextIndex;
		let entriesSkipped = 0;
		const available = sth.tree_size - start;
		if (available > this.maxEntriesPerPoll) {
			entriesSkipped = available - this.maxEntriesPerPoll;
			start = sth.tree_size - this.maxEntriesPerPoll;
		}

		const targetEnd = sth.tree_size;
		let entriesProcessed = 0;
		let candidatesChecked = 0;
		let candidatesVerified = 0;
		let redirectorProbes = 0;

		while (start < targetEnd && entriesProcessed < this.maxEntriesPerPoll) {
			throwIfAborted(signal);
			const end = Math.min(targetEnd - 1, start + this.chunkSize - 1);
			const leafInputs = await this.fetchLeafInputs(cursor.log.url, start, end, signal);
			if (!leafInputs || leafInputs.length === 0) break;

			for (let i = 0; i < leafInputs.length; i++) {
				throwIfAborted(signal);
				entriesProcessed += 1;
				const leafInput = leafInputs[i];
				leafInputs[i] = undefined;
				if (!leafInput) continue;
				const domains = parseMerkleTreeLeafDomains(leafInput);
				for (const domain of domains) {
					if (this.redirectorSuffixes.size > 0 && redirectorProbes < this.maxRedirectorProbesPerPoll && matchedRedirectorSuffix(domain, this.redirectorSuffixes)) {
						const redirectorCacheKey = `redirector:${domain}`;
						if (!this.cache.has(redirectorCacheKey)) {
							this.cache.add(redirectorCacheKey);
							redirectorProbes += 1;
							candidatesChecked += 1;
							try {
								const result = await this.probeRedirector({ domain, signal }, this.redirectorProbeDependencies);
								if (result.status === "submitted") candidatesVerified += 1;
							} catch (error) {
								if (signal?.aborted) throw error;
								this.onError(`probe redirector ${domain}`, error);
							}
						}
					}

					const sld = candidateSldLabel(domain);
					if (!sld) continue;
					const matchedCampaigns = this.watchIndex.get(sld);
					if (!matchedCampaigns) continue;

					for (const campaign of matchedCampaigns) {
						throwIfAborted(signal);
						const cacheKey = `${campaign.campaignId.toString()}:${domain}`;
						if (this.cache.has(cacheKey)) continue;
						this.cache.add(cacheKey);
						candidatesChecked += 1;

						try {
							const result = await this.verifyCandidate(
								{ domain, campaign, source: "ct_log", signal },
								this.verifyDependencies,
							);
							if (result.status === "verified") candidatesVerified += 1;
						} catch (error) {
							if (signal?.aborted) throw error;
							this.onError(`verify ${domain} (campaign ${campaign.campaignId.toString()})`, error);
						}
					}
				}
			}

			start += leafInputs.length;
		}

		cursor.nextIndex = Math.max(cursor.nextIndex, start);
		return { entriesProcessed, entriesSkipped, candidatesChecked, candidatesVerified };
	}

	/** Run one full poll cycle: refresh watch-list if due, initialize logs if needed, and poll all cursors. */
	async pollOnce(signal?: AbortSignal): Promise<CtPollSummary> {
		throwIfAborted(signal);
		if (this.lastWatchRefreshAt === 0 || this.now() - this.lastWatchRefreshAt >= this.watchRefreshMs) {
			try {
				await this.refreshWatches();
			} catch (error) {
				if (signal?.aborted) throw error;
				this.onError("refresh watches", error);
			}
		}

		const starting = this.cursors.length === 0;
		if (starting || this.now() >= this.nextLogRefreshAt) {
			try {
				await this.refreshLogs(signal);
			} catch (error) {
				if (signal?.aborted) throw error;
				this.failed("discover logs", error);
			}
		}
		if (starting) {
			// On initial discovery, cursors are placed at tip; next poll fetches new entries.
			return { logsPolled: 0, entriesProcessed: 0, entriesSkipped: 0, candidatesChecked: 0, candidatesVerified: 0 };
		}

		const summary: CtPollSummary = {
			logsPolled: 0,
			entriesProcessed: 0,
			entriesSkipped: 0,
			candidatesChecked: 0,
			candidatesVerified: 0,
		};

		for (const cursor of this.cursors) {
			throwIfAborted(signal);
			const context = `poll ${cursor.log.description}`;
			try {
				const result = await this.pollLog(cursor, signal);
				this.failing.delete(context);
				summary.logsPolled += 1;
				summary.entriesProcessed += result.entriesProcessed;
				summary.entriesSkipped += result.entriesSkipped;
				summary.candidatesChecked += result.candidatesChecked;
				summary.candidatesVerified += result.candidatesVerified;
			} catch (error) {
				if (signal?.aborted) throw error;
				this.failed(context, error);
			}
		}

		return summary;
	}

	/** Start background polling. Returns a stop function. */
	start(): () => void {
		if (!this.stopped) return () => this.stop();
		this.stopped = false;
		const controller = new AbortController();
		this.controller = controller;

		const scheduleNext = () => {
			if (this.stopped || controller.signal.aborted) return;
			this.timer = setTimeout(() => {
				this.timer = undefined;
				void runCycle();
			}, this.pollIntervalMs);
			this.timer.unref?.();
		};

		const runCycle = async () => {
			if (this.stopped || controller.signal.aborted) return;
			try {
				await this.pollOnce(controller.signal);
			} catch (error) {
				if (!controller.signal.aborted) this.onError("poll cycle", error);
			} finally {
				scheduleNext();
			}
		};

		void runCycle();
		return () => this.stop();
	}

	/** Gracefully stop polling and abort any in-flight requests. */
	stop(): void {
		this.stopped = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.controller?.abort(new Error("CT tailer stopped."));
		this.controller = undefined;
	}
}

/**
 * Start the direct RFC 6962 CT log tailer unless disabled via
 * `CT_TAILER_ENABLED=false`. Matches the `startFaviconRefresh` /
 * `startSamplePurgeSchedule` worker lifecycle pattern and returns a stop
 * callback.
 */
export function startCtTailer(options: CtTailerOptions = {}, env: Readonly<Record<string, string | undefined>> = process.env): () => void {
	if (!isCtTailerEnabled(env)) return () => undefined;
	const tailer = new CtTailer(options);
	return tailer.start();
}
