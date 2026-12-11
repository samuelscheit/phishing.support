import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

import { normalizeDomain } from "../abuse/security/security";
import { throwIfAborted } from "../abuse/worker/shared";
import type { FetchLike } from "../http/fetch";
import { serviceUserAgent } from "../network/service_identity";
import { BoundedTtlCache } from "./ct_tailer";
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

const DEFAULT_INITIAL_DELAY_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 6 * 60 * 60_000; // 6 hours
const DEFAULT_VERIFY_CONCURRENCY = 4;
const DEFAULT_MAX_VERIFICATIONS_PER_RUN = 100;
const DEFAULT_CACHE_MAX_ENTRIES = 50_000;
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60_000; // 24 hours
const DEFAULT_FEED_TIMEOUT_MS = 60_000;
const DEFAULT_CZDS_API_TIMEOUT_MS = 30_000;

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
	cacheMaxEntries?: number;
	cacheTtlMs?: number;
	feedTimeoutMs?: number;
	czdsApiTimeoutMs?: number;
	loadWatches?: () => Promise<ActiveCampaignWatch[]>;
	verifyCandidate?: (
		params: { domain: string; campaign: ActiveCampaignWatch; source: "nrd_feed" | "czds_zone"; signal?: AbortSignal },
		deps?: VerifyCandidateDependencies,
	) => Promise<VerifyCandidateResult>;
	verifyDependencies?: VerifyCandidateDependencies;
	/**
	 * Optional streaming hook invoked for each apex domain's grouped NS records
	 * parsed from ICANN CZDS zone files (used by Step 4 without re-downloading).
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
};

export type CzdsRunSummary = {
	status: "ok" | "disabled" | "skipped_no_watches" | "failed";
	zonesProcessed: number;
	zonesNotModified: number;
	domainsScanned: number;
	candidatesChecked: number;
	candidatesVerified: number;
};

export type NrdPollSummary = {
	watchedLabels: number;
	nrd: NrdFeedRunSummary;
	czds: CzdsRunSummary;
};

/** Whether the NRD watcher is enabled (enabled by default unless `NRD_WATCHER_ENABLED` is `"false"` or `"0"`). */
export function isNrdWatcherEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	const raw = env.NRD_WATCHER_ENABLED?.trim().toLowerCase();
	return raw !== "false" && raw !== "0";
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

	const byteStream: AsyncIterable<Uint8Array> = gzipped
		? Readable.from(rawByteChunks()).pipe(createGunzip())
		: rawByteChunks();

	const decoder = new TextDecoder("utf-8");
	let carry = "";

	for await (const chunk of byteStream) {
		throwIfAborted(options.signal);
		carry += decoder.decode(chunk, { stream: true });
		let newlineIndex = carry.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = carry.slice(0, newlineIndex).replace(/\r$/, "");
			carry = carry.slice(newlineIndex + 1);
			yield line;
			newlineIndex = carry.indexOf("\n");
		}
	}

	carry += decoder.decode();
	if (carry.length > 0) {
		yield carry.replace(/\r$/, "");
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
			currentDomain = normalizedOwner;
			currentNs = new Set<string>();
		}
		currentNs.add(normalizedNs);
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

	async submit(domain: string, campaign: ActiveCampaignWatch, source: "nrd_feed" | "czds_zone", signal?: AbortSignal): Promise<void> {
		if (this.isCapped) return;
		const cacheKey = `${campaign.campaignId.toString()}:${domain}`;
		if (this.cache.has(cacheKey)) return;

		while (this.inFlight.size >= this.concurrency) {
			throwIfAborted(signal);
			await Promise.race(this.inFlight);
		}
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
				if (signal?.aborted) throw error;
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
	private readonly feedTimeoutMs: number;
	private readonly czdsApiTimeoutMs: number;
	private readonly cache: BoundedTtlCache;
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
		this.feedTimeoutMs = Math.max(1_000, options.feedTimeoutMs ?? DEFAULT_FEED_TIMEOUT_MS);
		this.czdsApiTimeoutMs = Math.max(1_000, options.czdsApiTimeoutMs ?? DEFAULT_CZDS_API_TIMEOUT_MS);
		this.cache = new BoundedTtlCache(
			options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES,
			options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
			this.now,
		);
		this.loadWatches = options.loadWatches ?? (() => loadActiveCampaignWatches());
		this.verifyCandidate = options.verifyCandidate ?? verifyAndEnqueueCandidate;
		this.verifyDependencies = options.verifyDependencies;
		this.onZoneDomainNs = options.onZoneDomainNs;
		this.onError = options.onError ?? ((context, error) => console.warn(`[nrd-watcher] ${context}:`, error));
	}

	/** Run one full NRD feed pass against the provided SLD watch index. */
	async pollNrdFeed(watchIndex: Map<string, ActiveCampaignWatch[]>, signal?: AbortSignal): Promise<NrdFeedRunSummary> {
		throwIfAborted(signal);
		if (watchIndex.size === 0) {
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
					void response.body?.cancel();
					return { feedUrl, status: "not_modified", domainsScanned: 0, candidatesChecked: 0, candidatesVerified: 0 };
				}

				if (!response.ok) {
					void response.body?.cancel();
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

				for await (const line of streamResponseLines(response, { signal })) {
					throwIfAborted(signal);
					const domain = parseNrdLine(line);
					if (!domain) continue;
					domainsScanned += 1;

					if (pool.isCapped) continue;
					const sld = candidateSldLabel(domain);
					if (!sld) continue;
					const matchedCampaigns = watchIndex.get(sld);
					if (!matchedCampaigns) continue;

					for (const campaign of matchedCampaigns) {
						if (pool.isCapped) break;
						await pool.submit(domain, campaign, "nrd_feed", signal);
					}
				}

				await pool.drain();

				const nextEtag = response.headers.get("etag")?.trim();
				if (nextEtag) this.etags.set(feedUrl, nextEtag);

				return {
					feedUrl,
					status: "ok",
					domainsScanned,
					candidatesChecked: pool.checked,
					candidatesVerified: pool.verified,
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
			void response.body?.cancel();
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
			void response.body?.cancel();
			throw new Error(`CZDS zone links listing failed with HTTP ${response.status}.`);
		}

		const data = (await response.json()) as unknown;
		if (!Array.isArray(data)) {
			throw new Error("CZDS zone links response was not a JSON array.");
		}
		return data.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
	}

	/** Stream all authorized CZDS zone files, invoking `onZoneDomainNs` and verifying SLD matches. */
	async pollCzdsZones(watchIndex: Map<string, ActiveCampaignWatch[]>, signal?: AbortSignal): Promise<CzdsRunSummary> {
		throwIfAborted(signal);
		if (!this.czds) {
			return { status: "disabled", zonesProcessed: 0, zonesNotModified: 0, domainsScanned: 0, candidatesChecked: 0, candidatesVerified: 0 };
		}
		if (watchIndex.size === 0 && !this.onZoneDomainNs) {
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
					void response.body?.cancel();
					zonesNotModified += 1;
					continue;
				}
				if (!response.ok) {
					void response.body?.cancel();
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

					if (watchIndex.size === 0 || pool.isCapped) continue;
					const sld = candidateSldLabel(record.domain);
					if (!sld) continue;
					const matchedCampaigns = watchIndex.get(sld);
					if (!matchedCampaigns) continue;

					for (const campaign of matchedCampaigns) {
						if (pool.isCapped) break;
						await pool.submit(record.domain, campaign, "czds_zone", signal);
					}
				}

				const nextEtag = response.headers.get("etag")?.trim();
				if (nextEtag) this.etags.set(zoneUrl, nextEtag);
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
		};
	}

	/** Run one full pass: refresh active campaign watches, poll NRD feed, and poll CZDS zones if configured. */
	async pollOnce(signal?: AbortSignal): Promise<NrdPollSummary> {
		throwIfAborted(signal);
		let watchIndex = new Map<string, ActiveCampaignWatch[]>();
		try {
			const watches = await this.loadWatches();
			watchIndex = buildSldWatchIndex(watches);
		} catch (error) {
			if (signal?.aborted) throw error;
			this.onError("load active campaign watches", error);
		}

		const nrd = await this.pollNrdFeed(watchIndex, signal);
		const czds = await this.pollCzdsZones(watchIndex, signal);

		return {
			watchedLabels: watchIndex.size,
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
