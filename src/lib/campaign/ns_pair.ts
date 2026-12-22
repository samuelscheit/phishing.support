import { detachString } from "../util/text";
import type { WhoISInfo } from "../website/info/info";

/**
 * Zero-cost Cloudflare NS-pair normalization and bounded CZDS delta tracking.
 *
 * Cloudflare assigns each account/zone a deterministic pair of nameservers from
 * a large pool (~40,000+ combinations). Tracking newly registered domains that
 * share an active campaign's Cloudflare NS pair catches fresh sibling domains
 * even when the operator rotates to a completely unrelated SLD.
 */

const CLOUDFLARE_NS_PATTERN = /^[a-z0-9-]+\.ns\.cloudflare\.com$/;

const DEFAULT_MAX_BUCKETS = 2_000;
const DEFAULT_MAX_DOMAINS_PER_BUCKET = 10_000;
const DEFAULT_MAX_TOTAL_DOMAINS = 200_000;

/**
 * Normalize a list of nameservers into a canonical Cloudflare NS pair key
 * (`"ns1,ns2"`, sorted alphabetically), or `undefined` if there are not
 * exactly two distinct Cloudflare nameservers matching
 * `/^[a-z0-9-]+\.ns\.cloudflare\.com$/`.
 *
 * Non-Cloudflare nameservers (e.g. generic registrar NS like `dnsowl.com`),
 * single Cloudflare NS entries, and 3+ distinct Cloudflare NS entries are
 * ignored / rejected.
 */
export function normalizeCloudflareNsPair(nameservers: readonly string[] | null | undefined): string | undefined {
	if (!nameservers || nameservers.length === 0) return undefined;
	const cfNameservers = new Set<string>();
	for (const raw of nameservers) {
		if (typeof raw !== "string") continue;
		const normalized = raw.trim().toLowerCase().replace(/\.+$/, "");
		if (!normalized) continue;
		if (CLOUDFLARE_NS_PATTERN.test(normalized)) {
			cfNameservers.add(normalized);
		}
	}
	if (cfNameservers.size !== 2) return undefined;
	const [first, second] = [...cfNameservers].sort();
	return `${first},${second}`;
}

function extractFromWhois(whois: WhoISInfo | undefined, depth = 0): string | undefined {
	if (!whois || depth > 2) return undefined;
	const fromDns = normalizeCloudflareNsPair(whois.dns?.NS);
	if (fromDns) return fromDns;
	const fromRdap = normalizeCloudflareNsPair(whois.rdap?.nameservers);
	if (fromRdap) return fromRdap;
	if (whois.root_info) {
		return extractFromWhois(whois.root_info, depth + 1);
	}
	return undefined;
}

/**
 * Extract a normalized Cloudflare NS pair from a website submission's stored
 * WHOIS data, preferring `whois.dns.NS` and falling back to
 * `whois.rdap.nameservers` (and `whois.root_info` for subdomain submissions)
 * so dead/held domains with empty live DNS NS records still yield their pair.
 */
export function extractSubmissionCloudflareNsPair(
	website: { whois?: WhoISInfo } | null | undefined,
): string | undefined {
	if (!website?.whois) return undefined;
	return extractFromWhois(website.whois);
}

export type CzdsNsPairDeltaTrackerOptions = {
	/** Maximum number of `(zone, nsPair)` buckets retained (default 2,000). */
	maxBuckets?: number;
	/** Maximum number of domains retained per `(zone, nsPair)` bucket (default 10,000). */
	maxDomainsPerBucket?: number;
	/** Global cap on total domains retained across all buckets (default 200,000). */
	maxTotalDomains?: number;
};

type DeltaBucket = {
	zoneKey: string;
	nsPair: string;
	seeded: boolean;
	domains: Set<string>;
};

/**
 * Bounded in-memory delta tracker for CZDS zone NS-pair pivoting.
 *
 * On a zone's first pass for an active NS pair, matching domains seed the
 * baseline without being emitted (`observe` returns `false`), avoiding probing
 * hundreds of legacy unrelated domains. Once `completeZonePass` marks the
 * zone's active pairs as seeded, any newly appearing domain on subsequent
 * passes is emitted as a fresh delta (`observe` returns `true`).
 */
export class CzdsNsPairDeltaTracker {
	private readonly maxBuckets: number;
	private readonly maxDomainsPerBucket: number;
	private readonly maxTotalDomains: number;
	private readonly buckets = new Map<string, DeltaBucket>();
	private _totalDomains = 0;

	constructor(options: CzdsNsPairDeltaTrackerOptions = {}) {
		this.maxBuckets = Math.max(1, options.maxBuckets ?? DEFAULT_MAX_BUCKETS);
		this.maxDomainsPerBucket = Math.max(1, options.maxDomainsPerBucket ?? DEFAULT_MAX_DOMAINS_PER_BUCKET);
		this.maxTotalDomains = Math.max(1, options.maxTotalDomains ?? DEFAULT_MAX_TOTAL_DOMAINS);
	}

	get bucketCount(): number {
		return this.buckets.size;
	}

	get totalDomains(): number {
		return this._totalDomains;
	}

	private bucketKey(zoneKey: string, nsPair: string): string {
		return `${zoneKey}\0${nsPair}`;
	}

	private getOrCreateBucket(zoneKey: string, nsPair: string): DeltaBucket {
		const key = this.bucketKey(zoneKey, nsPair);
		const existing = this.buckets.get(key);
		if (existing) {
			// Refresh LRU order.
			this.buckets.delete(key);
			this.buckets.set(key, existing);
			return existing;
		}
		while (this.buckets.size >= this.maxBuckets) {
			const oldestKey = this.buckets.keys().next().value;
			if (oldestKey === undefined) break;
			const evicted = this.buckets.get(oldestKey);
			this.buckets.delete(oldestKey);
			if (evicted) this._totalDomains -= evicted.domains.size;
		}
		const created: DeltaBucket = {
			zoneKey: detachString(zoneKey),
			nsPair: detachString(nsPair),
			seeded: false,
			domains: new Set<string>(),
		};
		this.buckets.set(key, created);
		return created;
	}

	private evictOldestDomain(excludeKey?: string): boolean {
		for (const [key, bucket] of this.buckets) {
			if (key === excludeKey) continue;
			const oldest = bucket.domains.values().next().value;
			if (oldest !== undefined) {
				bucket.domains.delete(oldest);
				this._totalDomains -= 1;
				return true;
			}
		}
		if (excludeKey) {
			const bucket = this.buckets.get(excludeKey);
			const oldest = bucket?.domains.values().next().value;
			if (bucket && oldest !== undefined) {
				bucket.domains.delete(oldest);
				this._totalDomains -= 1;
				return true;
			}
		}
		return false;
	}

	/**
	 * Record a domain observed with `nsPair` in `zoneKey`.
	 * Returns `true` only if the `(zoneKey, nsPair)` baseline has already been
	 * seeded and `domain` has not been seen before in this bucket.
	 */
	observe(zoneKey: string, nsPair: string, domain: string): boolean {
		const normalizedDomain = domain.trim().toLowerCase().replace(/\.+$/, "");
		if (!normalizedDomain) return false;

		const key = this.bucketKey(zoneKey, nsPair);
		const bucket = this.getOrCreateBucket(zoneKey, nsPair);

		if (bucket.domains.has(normalizedDomain)) {
			return false;
		}

		if (bucket.domains.size >= this.maxDomainsPerBucket) {
			const oldest = bucket.domains.values().next().value;
			if (oldest !== undefined) {
				bucket.domains.delete(oldest);
				this._totalDomains -= 1;
			}
		}

		while (this._totalDomains >= this.maxTotalDomains) {
			if (!this.evictOldestDomain(key)) break;
		}

		bucket.domains.add(detachString(normalizedDomain));
		this._totalDomains += 1;

		return bucket.seeded;
	}

	/**
	 * Mark all observed and currently active NS pairs for `zoneKey` as seeded
	 * once a full zone stream completes cleanly. Ensuring `activePairs` are
	 * marked seeded even when 0 matches occurred on pass 1 allows any match on
	 * pass 2 to be emitted immediately as a fresh delta.
	 */
	completeZonePass(zoneKey: string, activePairs: Iterable<string> = []): void {
		for (const bucket of this.buckets.values()) {
			if (bucket.zoneKey === zoneKey) {
				bucket.seeded = true;
			}
		}
		for (const nsPair of activePairs) {
			const bucket = this.getOrCreateBucket(zoneKey, nsPair);
			bucket.seeded = true;
		}
	}

	isSeeded(zoneKey: string, nsPair: string): boolean {
		return this.buckets.get(this.bucketKey(zoneKey, nsPair))?.seeded ?? false;
	}

	clear(): void {
		this.buckets.clear();
		this._totalDomains = 0;
	}
}
