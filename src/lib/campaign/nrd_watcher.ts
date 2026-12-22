import dns from "node:dns/promises";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { parse as parseDomain } from "tldts";

import { normalizeDomain } from "../abuse/security/security";
import { throwIfAborted } from "../abuse/worker/shared";
import type { FetchLike } from "../http/fetch";
import { serviceUserAgent } from "../network/service_identity";
import { detachString } from "../util/text";
import { BoundedTtlCache } from "./ct_tailer";
import { CzdsNsPairDeltaTracker, normalizeCloudflareNsPair } from "./ns_pair";
import {
	buildNsPairWatchIndex,
	buildSldWatchIndex,
	candidateSldLabel,
	loadActiveCampaignWatches,
	verifyAndEnqueueCandidate,
	type ActiveCampaignWatch,
	type VerifyCandidateDependencies,
	type VerifyCandidateResult,
} from "./proactive_discovery";

/**
 * Proactive Newly Registered Domains (NRD) daily feed + optional ICANN CZDS
 * streaming zone-file matcher.
 *
 * Feeds newly registered domains into the same SLD watch-list matcher and
 * SHA-256 kit verifier (`verifyAndEnqueueCandidate`) used by the CT log tailer
 * so campaign TLD rotations are caught even before TLS issuance, and exposes
 * a streaming RFC 1035 NS-record hook (`onZoneDomainNs`) for Step 4.
 */

/** Verified live free daily gzipped NRD feed (updated daily, supports ETag). */
export const DEFAULT_NRD_FEED_URL = "https://smet.cz/nrd/data/today.txt.gz";

/** Verified live fallback NRD feeds tried in order if the primary fails. */
export const DEFAULT_NRD_FALLBACK_URLS: readonly string[] = [
	"https://raw.githubusercontent.com/hagezi/nrd/main/domains/nrd7.txt",
	"https://raw.githubusercontent.com/cenk/nrd/main/nrd-last-10-days.txt",
];

export const DEFAULT_CZDS_AUTH_URL = "https://account-api.icann.org/api/authenticate";
export const DEFAULT_CZDS_BASE_URL = "https://czds-api.icann.org";

export const DEFAULT_NRD_NS_PIVOT_MAX_LOOKUPS = 5_000;

/** Common abuse TLDs prioritized after active campaigns' observed TLDs during NRD NS-pair pivoting. */
export const COMMON_ABUSE_TLDS: ReadonlySet<string> = new Set([
	"top",
	"cc",
	"fit",
	"pro",
	"xyz",
	"vip",
	"icu",
	"site",
	"online",
	"shop",
	"click",
	"live",
]);

const DEFAULT_INITIAL_DELAY_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 6 * 60 * 60_000; // 6 hours
const DEFAULT_VERIFY_CONCURRENCY = 4;
const DEFAULT_MAX_VERIFICATIONS_PER_RUN = 100;
const DEFAULT_CACHE_MAX_ENTRIES = 50_000;
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60_000; // 24 hours
const DEFAULT_FEED_TIMEOUT_MS = 60_000;
const DEFAULT_CZDS_API_TIMEOUT_MS = 30_000;
const DEFAULT_NS_LOOKUP_CONCURRENCY = 20;
const DEFAULT_NS_LOOKUP_TIMEOUT_MS = 2_500;
const MAX_ETAG_ENTRIES = 2_000;

export type NrdWatcherDiscoverySource = "nrd_feed" | "czds_zone" | "ns_pair_czds" | "ns_pair_nrd";

export type ResolveNsLike = (domain: string, signal?: AbortSignal) => Promise<string[]>;

export type ZoneDomainNsRecord = {
	domain: string;
	nameservers: string[];
};

export type CzdsConfig = {
	username: string;
	password: string;
	authUrl?: string;
	baseUrl?: string;
};

export type NrdWatcherOptions = {
	fetch?: FetchLike;
	now?: () => number;
	/** Explicit NRD feed URL(s); overrides `NRD_FEED_URL` and built-in defaults. */
	feedUrls?: readonly string[];
	/** Optional ICANN CZDS credentials; overrides `CZDS_USERNAME`/`CZDS_PASSWORD`. */
	czds?: CzdsConfig;
	/** Delay before first pass after `start()` (default 30s). */
	initialDelayMs?: number;
	/** Interval between passes (default 6h, overridable via `NRD_POLL_INTERVAL_MS`). */
	pollIntervalMs?: number;
	/** Max concurrent `verifyAndEnqueueCandidate` probes (default 4). */
	verifyConcurrency?: number;
	/** Max `verifyAndEnqueueCandidate` calls per pass across NRD/CZDS (default 100). */
	maxVerificationsPerRun?: number;
	/** Enable NRD daily feed DNS NS-pair pivoting (default true unless `NRD_NS_PIVOT_ENABLED` is `"false"`/`"0"`). */
	nsPivotEnabled?: boolean;
	/** Max DNS NS lookups per NRD feed pass (default 5,000, overridable via `NRD_NS_PIVOT_MAX_LOOKUPS`). */
	nsPivotMaxLookups?: number;
	/** Max concurrent DNS NS lookups during NRD NS-pair pivoting (default 20). */
	nsLookupConcurrency?: number;
	/** Per-domain DNS NS lookup timeout in ms (default 2,500). */
	nsLookupTimeoutMs?: number;
	/** Injectable DNS NS resolver (defaults to `dns.promises.resolveNs`). */
	resolveNs?: ResolveNsLike;
	/** Optional bounded CZDS NS-pair delta tracker instance. */
	czdsDeltaTracker?: CzdsNsPairDeltaTracker;
	cacheMaxEntries?: number;
	cacheTtlMs?: number;
	feedTimeoutMs?: number;
	czdsApiTimeoutMs?: number;
	loadWatches?: () => Promise<ActiveCampaignWatch[]>;
	verifyCandidate?: (
		params: { domain: string; campaign: ActiveCampaignWatch; source: NrdWatcherDiscoverySource; signal?: AbortSignal },
		deps?: VerifyCandidateDependencies,
	) => Promise<VerifyCandidateResult>;
	verifyDependencies?: VerifyCandidateDependencies;
	/**
	 * Optional streaming hook invoked for each apex domain's grouped NS records
	 * parsed from ICANN CZDS zone files.
	 */
	onZoneDomainNs?: (record: ZoneDomainNsRecord, context: { zoneUrl: string; signal?: AbortSignal }) => void | Promise<void>;
	onError?: (context: string, error: unknown) => void;
};

export type NrdFeedRunSummary = {
	feedUrl?: string;
	status: "ok" | "not_modified" | "skipped_no_watches" | "failed";
	domainsScanned: number;
	candidatesChecked: number;
	candidatesVerified: number;
	nsLookups?: number;
	nsPairMatches?: number;
};

export type CzdsRunSummary = {
	status: "ok" | "disabled" | "skipped_no_watches" | "failed";
	zonesProcessed: number;
	zonesNotModified: number;
	domainsScanned: number;
	candidatesChecked: number;
	candidatesVerified: number;
	nsPairDeltas?: number;
};

export type NrdPollSummary = {
	watchedLabels: number;
	watchedNsPairs: number;
	nrd: NrdFeedRunSummary;
	czds: CzdsRunSummary;
};

/** Whether the NRD watcher is enabled (enabled by default unless `NRD_WATCHER_ENABLED` is `"false"` or `"0"`). */
export function isNrdWatcherEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	const raw = env.NRD_WATCHER_ENABLED?.trim().toLowerCase();
	return raw !== "false" && raw !== "0";
}

/** Whether NRD DNS NS-pair pivoting is enabled (enabled by default unless `NRD_NS_PIVOT_ENABLED` is `"false"` or `"0"`). */
export function isNrdNsPivotEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	const raw = env.NRD_NS_PIVOT_ENABLED?.trim().toLowerCase();
	return raw !== "false" && raw !== "0";
}

function configuredNrdNsPivotMaxLookups(env: Readonly<Record<string, string | undefined>> = process.env): number {
	const parsed = Number.parseInt(env.NRD_NS_PIVOT_MAX_LOOKUPS ?? "", 10);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_NRD_NS_PIVOT_MAX_LOOKUPS;
	return parsed;
}

function configuredFeedUrls(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
	const raw = env.NRD_FEED_URL?.trim();
	if (raw) {
		const urls = raw.split(",").map((part) => part.trim()).filter(Boolean);
		if (urls.length > 0) return urls;
	}
	return [DEFAULT_NRD_FEED_URL, ...DEFAULT_NRD_FALLBACK_URLS];
}

function configuredPollIntervalMs(env: Readonly<Record<string, string | undefined>> = process.env): number {
	const parsed = Number.parseInt(env.NRD_POLL_INTERVAL_MS ?? "", 10);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_POLL_INTERVAL_MS;
	return Math.max(1_000, parsed);
}

function configuredCzds(env: Readonly<Record<string, string | undefined>> = process.env): CzdsConfig | undefined {
	const username = env.CZDS_USERNAME?.trim();
	const password = env.CZDS_PASSWORD?.trim();
	if (!username || !password) return undefined;
	return {
		username,
		password,
		authUrl: env.CZDS_AUTH_URL?.trim() || DEFAULT_CZDS_AUTH_URL,
		baseUrl: (env.CZDS_BASE_URL?.trim() || DEFAULT_CZDS_BASE_URL).replace(/\/+$/, ""),
	};
}

// ---------------------------------------------------------------------------
// Streaming decompression & line iteration (never buffers whole feeds/zones)
// ---------------------------------------------------------------------------

function isGzipMagic(bytes: Uint8Array): boolean {
	return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Stream UTF-8 lines from an HTTP `Response`, transparently gunzipping when
 * the stream begins with gzip magic bytes (`0x1f 0x8b`) or `forceGzip` is set.
 */
export async function* streamResponseLines(
	response: Response,
	options: { signal?: AbortSignal; forceGzip?: boolean } = {},
): AsyncIterable<string> {
	throwIfAborted(options.signal);
	if (!response.body) return;

	const reader = response.body.getReader();
	let firstChunk: Uint8Array | undefined;
	const onAbort = () => {
		void reader.cancel().catch(() => undefined);
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });

	let source: Readable | undefined;
	let gunzip: ReturnType<typeof createGunzip> | undefined;

	try {
		try {
			// Buffer only enough initial bytes (at least 2) to sniff gzip magic header.
			const headChunks: Uint8Array[] = [];
			let headBytes = 0;
			while (headBytes < 2) {
				throwIfAborted(options.signal);
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength > 0) {
					headChunks.push(value);
					headBytes += value.byteLength;
				}
			}
			if (headBytes === 0) return;
			firstChunk = headChunks.length === 1 ? headChunks[0]! : Buffer.concat(headChunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
		} catch (error) {
			await reader.cancel().catch(() => undefined);
			throw error;
		}

		const gzipped = options.forceGzip || isGzipMagic(firstChunk);

		async function* rawByteChunks(): AsyncIterable<Uint8Array> {
			try {
				yield firstChunk!;
				while (true) {
					throwIfAborted(options.signal);
					const { done, value } = await reader.read();
					if (done) break;
					if (value && value.byteLength > 0) yield value;
				}
			} finally {
				await reader.cancel().catch(() => undefined);
			}
		}

		let byteStream: AsyncIterable<Uint8Array>;
		if (gzipped) {
			source = Readable.from(rawByteChunks());
			gunzip = createGunzip();
			// `.pipe()` does not forward source errors; forward them to `gunzip`
			// so aborting mid-stream rejects `for await` instead of emitting an
			// unhandled `'error'` event (`uncaughtException`).
			source.on("error", (err) => {
				if (gunzip && !gunzip.destroyed) gunzip.destroy(err);
			});
			source.pipe(gunzip);
			byteStream = gunzip;
		} else {
			byteStream = rawByteChunks();
		}

		const decoder = new TextDecoder("utf-8");
		let carry = "";

		for await (const chunk of byteStream) {
			throwIfAborted(options.signal);
			const decoded = decoder.decode(chunk, { stream: true });
			const text = carry.length > 0 ? carry + decoded : decoded;
			let start = 0;
			let newlineIndex = text.indexOf("\n", start);
			while (newlineIndex !== -1) {
				const end = newlineIndex > start && text.charCodeAt(newlineIndex - 1) === 13 ? newlineIndex - 1 : newlineIndex;
				yield text.slice(start, end);
				start = newlineIndex + 1;
				newlineIndex = text.indexOf("\n", start);
			}
			// Detach the trailing partial line so `carry` never pins the 64 KiB decoded chunk.
			carry = start < text.length ? detachString(text.slice(start)) : "";
		}

		carry += decoder.decode();
		if (carry.length > 0) {
			yield carry.endsWith("\r") ? carry.slice(0, -1) : carry;
		}
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
		if (source && !source.destroyed) source.destroy();
		if (gunzip && !gunzip.destroyed) gunzip.destroy();
		await reader.cancel().catch(() => undefined);
	}
}

// ---------------------------------------------------------------------------
// NRD feed line normalization
// ---------------------------------------------------------------------------

/**
 * Parse a single NRD feed line into a normalized lowercase domain (stripping
 * `#` comments, whitespace, and trailing dots), or `undefined` if blank/invalid.
 */
export function parseNrdLine(line: string): string | undefined {
	const commentIndex = line.indexOf("#");
	const stripped = (commentIndex === -1 ? line : line.slice(0, commentIndex)).trim();
	if (!stripped) return undefined;
	const withoutDots = stripped.replace(/\.+$/, "").toLowerCase();
	if (!withoutDots) return undefined;
	return normalizeDomain(withoutDots);
}

// ---------------------------------------------------------------------------
// Streaming RFC 1035 zone file NS parser
// ---------------------------------------------------------------------------

const DNS_CLASSES = new Set(["IN", "CH", "HS", "CS", "ANY"]);
const IGNORED_DIRECTIVES = /^\$(?:ORIGIN|TTL|INCLUDE)\b/i;

function normalizeZoneName(raw: string, origin: string | undefined): string | undefined {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return undefined;
	if (trimmed === "@") {
		if (!origin) return undefined;
		return normalizeDomain(origin.replace(/\.+$/, ""));
	}
	if (trimmed.endsWith(".")) {
		return normalizeDomain(trimmed.replace(/\.+$/, ""));
	}
	const qualified = origin ? `${trimmed}.${origin.replace(/\.+$/, "")}` : trimmed;
	return normalizeDomain(qualified);
}

function countUnquotedParens(text: string): number {
	let delta = 0;
	let inQuotes = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === '"') {
			inQuotes = !inQuotes;
			continue;
		}
		if (!inQuotes) {
			if (ch === "(") delta += 1;
			else if (ch === ")") delta -= 1;
		}
	}
	return delta;
}

function stripZoneComment(line: string): string {
	let inQuotes = false;
	let escaped = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === '"') {
			inQuotes = !inQuotes;
			continue;
		}
		if (!inQuotes && ch === ";") {
			return line.slice(0, i);
		}
	}
	return line;
}

/**
 * Streaming RFC 1035 zone-file parser that extracts and groups contiguous NS
 * records per apex domain without ever buffering the zone in memory.
 *
 * Normalizes owner domains and nameservers to lowercase with trailing dots
 * stripped, ignores comments (`;`), blank lines, `$TTL` directives, and
 * non-NS records (`SOA`, `A`, `AAAA`, `RRSIG`, `DNSKEY`, `DS`, etc.).
 */
export async function* parseZoneFileNsRecords(lines: AsyncIterable<string>): AsyncIterable<ZoneDomainNsRecord> {
	let origin: string | undefined;
	let lastOwnerRaw: string | undefined;
	let currentDomain: string | undefined;
	let currentNs = new Set<string>();
	let parenDepth = 0;

	for await (const rawLine of lines) {
		const uncommented = stripZoneComment(rawLine);
		const trimmed = uncommented.trim();

		if (parenDepth > 0) {
			parenDepth = Math.max(0, parenDepth + countUnquotedParens(uncommented));
			continue;
		}

		if (!trimmed) continue;

		if (IGNORED_DIRECTIVES.test(trimmed)) {
			const originMatch = /^\$ORIGIN\s+(\S+)/i.exec(trimmed);
			if (originMatch?.[1]) {
				origin = originMatch[1].trim().toLowerCase();
			}
			continue;
		}

		const startsWithWhitespace = /^\s/.test(uncommented);
		const tokens = trimmed.split(/\s+/);
		if (tokens.length < 2) continue;

		let ownerRaw: string;
		let idx: number;
		if (startsWithWhitespace) {
			if (!lastOwnerRaw) continue;
			ownerRaw = lastOwnerRaw;
			idx = 0;
		} else {
			ownerRaw = tokens[0]!;
			lastOwnerRaw = ownerRaw;
			idx = 1;
		}

		// Optional TTL (numeric or BIND duration) and/or CLASS (IN/CH/HS) in either order.
		for (let step = 0; step < 2 && idx < tokens.length; step++) {
			const tok = tokens[idx]!;
			if (/^\d+[smhdw]?$/i.test(tok) || DNS_CLASSES.has(tok.toUpperCase())) {
				idx += 1;
			} else {
				break;
			}
		}

		const rrType = tokens[idx]?.toUpperCase();
		const rdata = tokens[idx + 1];

		// Track multi-line parenthesized records (e.g. SOA, DNSKEY, RRSIG).
		const delta = countUnquotedParens(uncommented);
		if (delta > 0) parenDepth += delta;

		const normalizedOwner = normalizeZoneName(ownerRaw, origin);

		// Flush the active NS group as soon as we move to a different owner name.
		if (currentDomain !== undefined && normalizedOwner !== currentDomain) {
			if (currentNs.size > 0) {
				yield { domain: currentDomain, nameservers: [...currentNs] };
			}
			currentDomain = undefined;
			currentNs = new Set<string>();
		}

		if (rrType !== "NS" || !rdata || !normalizedOwner) continue;

		const normalizedNs = normalizeZoneName(rdata, origin);
		if (!normalizedNs) continue;

		if (currentDomain === undefined) {
			currentDomain = detachString(normalizedOwner);
			currentNs = new Set<string>();
		}
		currentNs.add(detachString(normalizedNs));
	}

	if (currentDomain !== undefined && currentNs.size > 0) {
		yield { domain: currentDomain, nameservers: [...currentNs] };
	}
}

// ---------------------------------------------------------------------------
// Bounded HTTP helper for feed / CZDS requests
// ---------------------------------------------------------------------------

async function fetchWithTimeout(
	url: string,
	init: RequestInit,
	options: { fetch: FetchLike; timeoutMs: number; signal?: AbortSignal },
): Promise<Response> {
	throwIfAborted(options.signal);
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error(`Request to ${url} timed out after ${options.timeoutMs}ms.`));
		}, options.timeoutMs);
	});
	const combinedSignal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;

	try {
		return await Promise.race([
			options.fetch(url, { ...init, signal: combinedSignal }),
			timeout,
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function extractDomainTld(domain: string): string | undefined {
	const parsed = parseDomain(domain, { allowPrivateDomains: true });
	if (parsed.isIp || !parsed.publicSuffix) return undefined;
	return parsed.publicSuffix.toLowerCase();
}

async function resolveNsWithTimeout(
	resolveNs: ResolveNsLike,
	domain: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<string[] | undefined> {
	throwIfAborted(signal);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;

	const racers: Array<Promise<string[]>> = [
		resolveNs(domain, signal),
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`DNS NS lookup for ${domain} timed out after ${timeoutMs}ms.`)), timeoutMs);
		}),
	];

	if (signal) {
		racers.push(
			new Promise<never>((_resolve, reject) => {
				if (signal.aborted) {
					reject(signal.reason ?? new Error("Aborted"));
					return;
				}
				onAbort = () => reject(signal.reason ?? new Error("Aborted"));
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		);
	}

	try {
		return await Promise.race(racers);
	} catch (error) {
		if (signal?.aborted) throw error;
		return undefined;
	} finally {
		if (timer) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

// ---------------------------------------------------------------------------
// Bounded concurrency verification queue
// ---------------------------------------------------------------------------

class VerificationPool {
	private readonly inFlight = new Set<Promise<void>>();
	checked = 0;
	verified = 0;

	constructor(
		private readonly concurrency: number,
		private readonly maxPerRun: number,
		private readonly cache: BoundedTtlCache,
		private readonly verifyCandidate: NonNullable<NrdWatcherOptions["verifyCandidate"]>,
		private readonly verifyDependencies: VerifyCandidateDependencies | undefined,
		private readonly onError: (context: string, error: unknown) => void,
	) {}

	get isCapped(): boolean {
		return this.checked >= this.maxPerRun;
	}

	async submit(domain: string, campaign: ActiveCampaignWatch, source: NrdWatcherDiscoverySource, signal?: AbortSignal): Promise<void> {
		if (this.isCapped) return;
		const cacheKey = `${campaign.campaignId.toString()}:${domain}`;
		if (this.cache.has(cacheKey)) return;

		while (this.inFlight.size >= this.concurrency) {
			throwIfAborted(signal);
			await Promise.race(this.inFlight);
		}
		throwIfAborted(signal);
		if (this.isCapped || this.cache.has(cacheKey)) return;

		this.cache.add(cacheKey);
		this.checked += 1;

		let task!: Promise<void>;
		task = (async () => {
			try {
				const result = await this.verifyCandidate(
					{ domain, campaign, source, signal },
					this.verifyDependencies,
				);
				if (result.status === "verified") this.verified += 1;
			} catch (error) {
				if (signal?.aborted) return;
				this.onError(`verify ${domain} (${source}, campaign ${campaign.campaignId.toString()})`, error);
			}
		})().finally(() => {
			this.inFlight.delete(task);
		});

		this.inFlight.add(task);
	}

	async drain(): Promise<void> {
		if (this.inFlight.size === 0) return;
		await Promise.all([...this.inFlight]);
	}
}

// ---------------------------------------------------------------------------
// NRD + CZDS Watcher Engine
// ---------------------------------------------------------------------------

export class NrdWatcher {
	private readonly fetchImpl: FetchLike;
	private readonly now: () => number;
	private readonly feedUrls: readonly string[];
	private readonly czds?: CzdsConfig;
	private readonly initialDelayMs: number;
	private readonly pollIntervalMs: number;
	private readonly verifyConcurrency: number;
	private readonly maxVerificationsPerRun: number;
	private readonly nsPivotEnabled: boolean;
	private readonly nsPivotMaxLookups: number;
	private readonly nsLookupConcurrency: number;
	private readonly nsLookupTimeoutMs: number;
	private readonly resolveNsImpl: ResolveNsLike;
	private readonly feedTimeoutMs: number;
	private readonly czdsApiTimeoutMs: number;
	private readonly cache: BoundedTtlCache;
	private readonly nsLookupCache: BoundedTtlCache;
	private readonly czdsDeltaTracker: CzdsNsPairDeltaTracker;
	private readonly loadWatches: () => Promise<ActiveCampaignWatch[]>;
	private readonly verifyCandidate: NonNullable<NrdWatcherOptions["verifyCandidate"]>;
	private readonly verifyDependencies?: VerifyCandidateDependencies;
	private readonly onZoneDomainNs?: NrdWatcherOptions["onZoneDomainNs"];
	private readonly onError: (context: string, error: unknown) => void;

	private readonly etags = new Map<string, string>();
	private controller: AbortController | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private stopped = true;

	constructor(options: NrdWatcherOptions = {}, env: Readonly<Record<string, string | undefined>> = process.env) {
		this.fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
		this.now = options.now ?? Date.now;
		this.feedUrls = options.feedUrls && options.feedUrls.length > 0 ? [...options.feedUrls] : configuredFeedUrls(env);
		this.czds = options.czds ?? configuredCzds(env);
		this.initialDelayMs = Math.max(0, options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
		this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? configuredPollIntervalMs(env));
		this.verifyConcurrency = Math.max(1, options.verifyConcurrency ?? DEFAULT_VERIFY_CONCURRENCY);
		this.maxVerificationsPerRun = Math.max(1, options.maxVerificationsPerRun ?? DEFAULT_MAX_VERIFICATIONS_PER_RUN);
		this.nsPivotEnabled = options.nsPivotEnabled ?? isNrdNsPivotEnabled(env);
		this.nsPivotMaxLookups = Math.max(0, options.nsPivotMaxLookups ?? configuredNrdNsPivotMaxLookups(env));
		this.nsLookupConcurrency = Math.max(1, options.nsLookupConcurrency ?? DEFAULT_NS_LOOKUP_CONCURRENCY);
		this.nsLookupTimeoutMs = Math.max(50, options.nsLookupTimeoutMs ?? DEFAULT_NS_LOOKUP_TIMEOUT_MS);
		this.resolveNsImpl = options.resolveNs ?? ((domain) => dns.resolveNs(domain));
		this.feedTimeoutMs = Math.max(1_000, options.feedTimeoutMs ?? DEFAULT_FEED_TIMEOUT_MS);
		this.czdsApiTimeoutMs = Math.max(1_000, options.czdsApiTimeoutMs ?? DEFAULT_CZDS_API_TIMEOUT_MS);
		const cacheMaxEntries = options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
		const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
		this.cache = new BoundedTtlCache(cacheMaxEntries, cacheTtlMs, this.now);
		this.nsLookupCache = new BoundedTtlCache(cacheMaxEntries, cacheTtlMs, this.now);
		this.czdsDeltaTracker = options.czdsDeltaTracker ?? new CzdsNsPairDeltaTracker();
		this.loadWatches = options.loadWatches ?? (() => loadActiveCampaignWatches());
		this.verifyCandidate = options.verifyCandidate ?? verifyAndEnqueueCandidate;
		this.verifyDependencies = options.verifyDependencies;
		this.onZoneDomainNs = options.onZoneDomainNs;
		this.onError = options.onError ?? ((context, error) => console.warn(`[nrd-watcher] ${context}:`, error));
	}

	private setEtag(url: string, etag: string): void {
		const detachedUrl = detachString(url);
		const detachedEtag = detachString(etag);
		if (this.etags.has(detachedUrl)) this.etags.delete(detachedUrl);
		while (this.etags.size >= MAX_ETAG_ENTRIES) {
			const oldest = this.etags.keys().next().value;
			if (oldest === undefined) break;
			this.etags.delete(oldest);
		}
		this.etags.set(detachedUrl, detachedEtag);
	}

	/** Run one full NRD feed pass against the provided SLD and optional Cloudflare NS-pair watch indexes. */
	async pollNrdFeed(
		watchIndex: Map<string, ActiveCampaignWatch[]>,
		signal?: AbortSignal,
		pivotOptions: { nsPairIndex?: Map<string, ActiveCampaignWatch[]>; observedTlds?: ReadonlySet<string> } = {},
	): Promise<NrdFeedRunSummary> {
		throwIfAborted(signal);
		const nsPairIndex = pivotOptions.nsPairIndex ?? new Map<string, ActiveCampaignWatch[]>();
		const observedTlds = pivotOptions.observedTlds ?? new Set<string>();
		const runNsPivot = this.nsPivotEnabled && nsPairIndex.size > 0 && this.nsPivotMaxLookups > 0;

		if (watchIndex.size === 0 && !runNsPivot) {
			return { status: "skipped_no_watches", domainsScanned: 0, candidatesChecked: 0, candidatesVerified: 0 };
		}

		for (const feedUrl of this.feedUrls) {
			throwIfAborted(signal);
			try {
				const headers: Record<string, string> = {
					"User-Agent": serviceUserAgent,
					Accept: "text/plain, application/gzip, */*",
				};
				const cachedEtag = this.etags.get(feedUrl);
				if (cachedEtag) headers["If-None-Match"] = cachedEtag;

				const response = await fetchWithTimeout(
					feedUrl,
					{ method: "GET", headers, redirect: "follow" },
					{ fetch: this.fetchImpl, timeoutMs: this.feedTimeoutMs, signal },
				);

				if (response.status === 304) {
					void response.body?.cancel().catch(() => undefined);
					return { feedUrl, status: "not_modified", domainsScanned: 0, candidatesChecked: 0, candidatesVerified: 0 };
				}

				if (!response.ok) {
					void response.body?.cancel().catch(() => undefined);
					throw new Error(`NRD feed ${feedUrl} returned HTTP ${response.status}.`);
				}

				const pool = new VerificationPool(
					this.verifyConcurrency,
					this.maxVerificationsPerRun,
					this.cache,
					this.verifyCandidate,
					this.verifyDependencies,
					this.onError,
				);

				let domainsScanned = 0;

				// Bounded 3-tier priority collector for NRD DNS NS-pair pivoting:
				// Tier 1: active campaigns' observed TLDs; Tier 2: common abuse TLDs; Tier 3: remaining TLDs.
				const tier1: string[] = [];
				const tier2: string[] = [];
				const tier3: string[] = [];
				const tier1Set = new Set<string>();
				const tier2Set = new Set<string>();
				const tier3Set = new Set<string>();
				const maxLookups = this.nsPivotMaxLookups;

				for await (const line of streamResponseLines(response, { signal })) {
					throwIfAborted(signal);
					const domain = parseNrdLine(line);
					if (!domain) continue;
					domainsScanned += 1;

					let sldMatched = false;
					if (watchIndex.size > 0) {
						const sld = candidateSldLabel(domain);
						const matchedCampaigns = sld ? watchIndex.get(sld) : undefined;
						if (matchedCampaigns) {
							sldMatched = true;
							if (!pool.isCapped) {
								for (const campaign of matchedCampaigns) {
									if (pool.isCapped) break;
									await pool.submit(domain, campaign, "nrd_feed", signal);
								}
							}
						}
					}

					if (runNsPivot && !sldMatched && !this.nsLookupCache.has(domain)) {
						const tld = extractDomainTld(domain);
						if (tld && observedTlds.has(tld)) {
							if (tier1.length < maxLookups && !tier1Set.has(domain)) {
								// Detach before storing so queued domains do not pin 64 KiB stream chunks in JSC.
								const owned = detachString(domain);
								tier1Set.add(owned);
								tier1.push(owned);
								if (tier1.length >= maxLookups) {
									tier2.length = 0;
									tier3.length = 0;
									tier2Set.clear();
									tier3Set.clear();
								} else if (tier1.length + tier2.length >= maxLookups && tier3.length > 0) {
									tier3.length = 0;
									tier3Set.clear();
								}
							}
						} else if (tld && COMMON_ABUSE_TLDS.has(tld)) {
							if (tier1.length + tier2.length < maxLookups && !tier2Set.has(domain)) {
								const owned = detachString(domain);
								tier2Set.add(owned);
								tier2.push(owned);
								if (tier1.length + tier2.length >= maxLookups && tier3.length > 0) {
									tier3.length = 0;
									tier3Set.clear();
								}
							}
						} else if (tier1.length + tier2.length + tier3.length < maxLookups && !tier3Set.has(domain)) {
							const owned = detachString(domain);
							tier3Set.add(owned);
							tier3.push(owned);
						}
					}
				}

				const lookupQueue = runNsPivot && !pool.isCapped ? [...tier1, ...tier2, ...tier3].slice(0, maxLookups) : [];
				// Release temporary priority collectors before async DNS lookups and verification drain.
				tier1.length = 0;
				tier2.length = 0;
				tier3.length = 0;
				tier1Set.clear();
				tier2Set.clear();
				tier3Set.clear();

				let nsLookups = 0;
				let nsPairMatches = 0;

				if (lookupQueue.length > 0) {
					let cursor = 0;
					const workerCount = Math.min(this.nsLookupConcurrency, lookupQueue.length);

					const workers = Array.from({ length: workerCount }, async () => {
						while (cursor < lookupQueue.length) {
							throwIfAborted(signal);
							if (pool.isCapped) break;
							const idx = cursor++;
							const domain = lookupQueue[idx]!;
							lookupQueue[idx] = "";
							this.nsLookupCache.add(domain);
							nsLookups += 1;

							const nameservers = await resolveNsWithTimeout(this.resolveNsImpl, domain, this.nsLookupTimeoutMs, signal);
							if (!nameservers || nameservers.length === 0) continue;

							const nsPair = normalizeCloudflareNsPair(nameservers);
							if (!nsPair) continue;

							const matchedCampaigns = nsPairIndex.get(nsPair);
							if (!matchedCampaigns) continue;

							nsPairMatches += 1;
							for (const campaign of matchedCampaigns) {
								if (pool.isCapped) break;
								await pool.submit(domain, campaign, "ns_pair_nrd", signal);
							}
						}
					});

					await Promise.all(workers);
				}

				await pool.drain();

				const nextEtag = response.headers.get("etag")?.trim();
				if (nextEtag) this.setEtag(feedUrl, nextEtag);

				return {
					feedUrl,
					status: "ok",
					domainsScanned,
					candidatesChecked: pool.checked,
					candidatesVerified: pool.verified,
					...(runNsPivot ? { nsLookups, nsPairMatches } : {}),
				};
			} catch (error) {
				if (signal?.aborted) throw error;
				this.onError(`fetch NRD feed ${feedUrl}`, error);
			}
		}

		return { status: "failed", domainsScanned: 0, candidatesChecked: 0, candidatesVerified: 0 };
	}

	/** Authenticate with ICANN CZDS and return a bearer access token. */
	async authenticateCzds(config: CzdsConfig, signal?: AbortSignal): Promise<string> {
		const authUrl = config.authUrl || DEFAULT_CZDS_AUTH_URL;
		const response = await fetchWithTimeout(
			authUrl,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json",
					"User-Agent": serviceUserAgent,
				},
				body: JSON.stringify({ username: config.username, password: config.password }),
			},
			{ fetch: this.fetchImpl, timeoutMs: this.czdsApiTimeoutMs, signal },
		);

		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined);
			throw new Error(`CZDS authentication failed with HTTP ${response.status}.`);
		}

		const data = (await response.json()) as { accessToken?: unknown; access_token?: unknown };
		const token = typeof data.accessToken === "string" ? data.accessToken : typeof data.access_token === "string" ? data.access_token : "";
		if (!token.trim()) {
			throw new Error("CZDS authentication response did not contain an accessToken.");
		}
		return token.trim();
	}

	/** List authorized ICANN CZDS zone download URLs. */
	async listCzdsZoneLinks(config: CzdsConfig, accessToken: string, signal?: AbortSignal): Promise<string[]> {
		const baseUrl = (config.baseUrl || DEFAULT_CZDS_BASE_URL).replace(/\/+$/, "");
		const linksUrl = `${baseUrl}/czds/downloads/links`;
		const response = await fetchWithTimeout(
			linksUrl,
			{
				method: "GET",
				headers: {
					Authorization: `Bearer ${accessToken}`,
					Accept: "application/json",
					"User-Agent": serviceUserAgent,
				},
			},
			{ fetch: this.fetchImpl, timeoutMs: this.czdsApiTimeoutMs, signal },
		);

		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined);
			throw new Error(`CZDS zone links listing failed with HTTP ${response.status}.`);
		}

		const data = (await response.json()) as unknown;
		if (!Array.isArray(data)) {
			throw new Error("CZDS zone links response was not a JSON array.");
		}
		return data.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
	}

	/** Stream all authorized CZDS zone files, invoking `onZoneDomainNs`, verifying SLD matches, and pivoting on Cloudflare NS-pair deltas. */
	async pollCzdsZones(
		watchIndex: Map<string, ActiveCampaignWatch[]>,
		signal?: AbortSignal,
		pivotOptions: { nsPairIndex?: Map<string, ActiveCampaignWatch[]> } = {},
	): Promise<CzdsRunSummary> {
		throwIfAborted(signal);
		const nsPairIndex = pivotOptions.nsPairIndex ?? new Map<string, ActiveCampaignWatch[]>();
		if (!this.czds) {
			return { status: "disabled", zonesProcessed: 0, zonesNotModified: 0, domainsScanned: 0, candidatesChecked: 0, candidatesVerified: 0 };
		}
		if (watchIndex.size === 0 && nsPairIndex.size === 0 && !this.onZoneDomainNs) {
			return { status: "skipped_no_watches", zonesProcessed: 0, zonesNotModified: 0, domainsScanned: 0, candidatesChecked: 0, candidatesVerified: 0 };
		}

		let accessToken: string;
		let zoneUrls: string[];
		try {
			accessToken = await this.authenticateCzds(this.czds, signal);
			zoneUrls = await this.listCzdsZoneLinks(this.czds, accessToken, signal);
		} catch (error) {
			if (signal?.aborted) throw error;
			this.onError("CZDS session setup", error);
			return { status: "failed", zonesProcessed: 0, zonesNotModified: 0, domainsScanned: 0, candidatesChecked: 0, candidatesVerified: 0 };
		}

		const pool = new VerificationPool(
			this.verifyConcurrency,
			this.maxVerificationsPerRun,
			this.cache,
			this.verifyCandidate,
			this.verifyDependencies,
			this.onError,
		);

		let zonesProcessed = 0;
		let zonesNotModified = 0;
		let domainsScanned = 0;
		let nsPairDeltas = 0;

		for (const zoneUrl of zoneUrls) {
			throwIfAborted(signal);
			try {
				const headers: Record<string, string> = {
					Authorization: `Bearer ${accessToken}`,
					"User-Agent": serviceUserAgent,
				};
				const cachedEtag = this.etags.get(zoneUrl);
				if (cachedEtag) headers["If-None-Match"] = cachedEtag;

				const response = await fetchWithTimeout(
					zoneUrl,
					{ method: "GET", headers, redirect: "follow" },
					{ fetch: this.fetchImpl, timeoutMs: this.feedTimeoutMs, signal },
				);

				if (response.status === 304) {
					void response.body?.cancel().catch(() => undefined);
					zonesNotModified += 1;
					continue;
				}
				if (!response.ok) {
					void response.body?.cancel().catch(() => undefined);
					throw new Error(`CZDS zone download ${zoneUrl} returned HTTP ${response.status}.`);
				}

				const lines = streamResponseLines(response, { signal });
				for await (const record of parseZoneFileNsRecords(lines)) {
					throwIfAborted(signal);
					domainsScanned += 1;

					if (this.onZoneDomainNs) {
						try {
							await this.onZoneDomainNs(record, { zoneUrl, signal });
						} catch (error) {
							if (signal?.aborted) throw error;
							this.onError(`onZoneDomainNs ${record.domain}`, error);
						}
					}

					if (watchIndex.size > 0 && !pool.isCapped) {
						const sld = candidateSldLabel(record.domain);
						const matchedCampaigns = sld ? watchIndex.get(sld) : undefined;
						if (matchedCampaigns) {
							for (const campaign of matchedCampaigns) {
								if (pool.isCapped) break;
								await pool.submit(record.domain, campaign, "czds_zone", signal);
							}
						}
					}

					if (nsPairIndex.size > 0) {
						const nsPair = normalizeCloudflareNsPair(record.nameservers);
						const nsCampaigns = nsPair ? nsPairIndex.get(nsPair) : undefined;
						if (nsPair && nsCampaigns) {
							const isFreshDelta = this.czdsDeltaTracker.observe(zoneUrl, nsPair, record.domain);
							if (isFreshDelta && !pool.isCapped) {
								nsPairDeltas += 1;
								for (const campaign of nsCampaigns) {
									if (pool.isCapped) break;
									await pool.submit(record.domain, campaign, "ns_pair_czds", signal);
								}
							}
						}
					}
				}

				if (nsPairIndex.size > 0) {
					this.czdsDeltaTracker.completeZonePass(zoneUrl, nsPairIndex.keys());
				}

				const nextEtag = response.headers.get("etag")?.trim();
				if (nextEtag) this.setEtag(zoneUrl, nextEtag);
				zonesProcessed += 1;
			} catch (error) {
				if (signal?.aborted) throw error;
				this.onError(`stream CZDS zone ${zoneUrl}`, error);
			}
		}

		await pool.drain();

		return {
			status: "ok",
			zonesProcessed,
			zonesNotModified,
			domainsScanned,
			candidatesChecked: pool.checked,
			candidatesVerified: pool.verified,
			...(nsPairIndex.size > 0 ? { nsPairDeltas } : {}),
		};
	}

	/** Run one full pass: refresh active campaign watches, poll NRD feed, and poll CZDS zones if configured. */
	async pollOnce(signal?: AbortSignal): Promise<NrdPollSummary> {
		throwIfAborted(signal);
		let watches: ActiveCampaignWatch[] = [];
		try {
			watches = await this.loadWatches();
		} catch (error) {
			if (signal?.aborted) throw error;
			this.onError("load active campaign watches", error);
		}

		const watchIndex = buildSldWatchIndex(watches);
		const nsPairIndex = buildNsPairWatchIndex(watches);
		const observedTlds = new Set<string>();
		for (const watch of watches) {
			for (const tld of watch.observedTlds) {
				observedTlds.add(tld);
			}
		}

		const nrd = await this.pollNrdFeed(watchIndex, signal, { nsPairIndex, observedTlds });
		const czds = await this.pollCzdsZones(watchIndex, signal, { nsPairIndex });

		return {
			watchedLabels: watchIndex.size,
			watchedNsPairs: nsPairIndex.size,
			nrd,
			czds,
		};
	}

	/** Start background polling after `initialDelayMs`. Returns a stop callback. */
	start(): () => void {
		if (!this.stopped) return () => this.stop();
		this.stopped = false;
		const controller = new AbortController();
		this.controller = controller;

		const schedule = (delayMs: number) => {
			if (this.stopped || controller.signal.aborted) return;
			this.timer = setTimeout(() => {
				this.timer = undefined;
				void runCycle();
			}, delayMs);
			this.timer.unref?.();
		};

		const runCycle = async () => {
			if (this.stopped || controller.signal.aborted) return;
			try {
				await this.pollOnce(controller.signal);
			} catch (error) {
				if (!controller.signal.aborted) this.onError("poll cycle", error);
			} finally {
				schedule(this.pollIntervalMs);
			}
		};

		schedule(this.initialDelayMs);
		return () => this.stop();
	}

	/** Gracefully stop polling and abort any in-flight downloads or probes. */
	stop(): void {
		this.stopped = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.controller?.abort(new Error("NRD watcher stopped."));
		this.controller = undefined;
	}
}

/**
 * Start the daily NRD feed + optional ICANN CZDS zone-file watcher unless
 * disabled via `NRD_WATCHER_ENABLED=false` or `"0"`. Matches `startCtTailer()`
 * and returns a stop callback.
 */
export function startNrdWatcher(
	options: NrdWatcherOptions = {},
	env: Readonly<Record<string, string | undefined>> = process.env,
): () => void {
	if (!isNrdWatcherEnabled(env)) return () => undefined;
	const watcher = new NrdWatcher(options, env);
	return watcher.start();
}
