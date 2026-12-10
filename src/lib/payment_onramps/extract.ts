import { normalizeDomain } from "../abuse/security/security";
import type { CapturedNetworkRequest } from "../exfiltration/types";
import { sha256Hex } from "../util/hash";
import type { PaymentOnrampDrop, PaymentOnrampProviderKey } from "./types";

export type ExtractPaymentOnrampsInput = {
	capturedRequests: readonly CapturedNetworkRequest[];
	visitedUrls?: readonly string[];
	sourceOrigin?: string;
	observedAt?: string;
};

const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|otf|map|mp4|webm|mp3)(?:$|\?)/i;
const STATIC_RESOURCE_TYPES = new Set(["image", "stylesheet", "font", "media"]);

const BANXA_IGNORED_SUBDOMAINS = new Set([
	"",
	"www",
	"support",
	"docs",
	"api-docs",
	"help",
	"blog",
	"status",
	"careers",
	"legal",
	"privacy",
	"static",
	"cdn",
	"assets",
	"media",
	"sandbox",
]);
const BANXA_GENERIC_CHECKOUT_SUBDOMAINS = new Set([
	"checkout",
	"pay",
	"buy",
	"api",
	"widget",
	"app",
	"verify",
	"verification",
]);

const ONRAMPER_ACTIVE_HOSTS = new Set([
	"buy.onramper.com",
	"widget.onramper.com",
	"api.onramper.com",
]);

const TARGET_ID_SAFE_RE = /[^A-Za-z0-9._-]+/g;

/** Produces a URL-safe, bounded (2..80 chars) identifier valid for `<provider>-merchant:<targetId>`. */
export function sanitizeOnrampTargetId(raw: string, fallbackSeed: string): string {
	const cleaned = raw.trim().replace(TARGET_ID_SAFE_RE, "-").replace(/^-+|-+$/g, "");
	if (cleaned.length >= 2 && cleaned.length <= 80) return cleaned;
	if (cleaned.length > 80) {
		return `${cleaned.slice(0, 63)}-${sha256Hex(raw).slice(0, 16)}`;
	}
	return `id-${sha256Hex(fallbackSeed).slice(0, 16)}`;
}

function parseUrlSafe(raw: string): URL | undefined {
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return url;
	} catch {
		return undefined;
	}
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const needle = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === needle && value.trim()) return value.trim();
	}
	return undefined;
}

/** Collects case-insensitive key -> values from URL query params and optional POST body (JSON or form-urlencoded). */
function collectParams(url: URL, postData?: string): Map<string, string[]> {
	const params = new Map<string, string[]>();
	const add = (key: string, value: unknown) => {
		if (value === undefined || value === null) return;
		const text = typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
		if (!text) return;
		const normalizedKey = key.trim().toLowerCase();
		if (!normalizedKey) return;
		const existing = params.get(normalizedKey);
		if (existing) {
			if (!existing.includes(text)) existing.push(text);
		} else {
			params.set(normalizedKey, [text]);
		}
	};

	for (const [key, value] of url.searchParams.entries()) {
		add(key, value);
	}

	if (postData && postData.trim()) {
		const trimmed = postData.trim();
		if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				collectJsonFields(parsed, add, 0);
			} catch {
				// Not valid JSON; ignore.
			}
		} else if (trimmed.includes("=")) {
			try {
				const form = new URLSearchParams(trimmed);
				for (const [key, value] of form.entries()) {
					add(key, value);
				}
			} catch {
				// Ignore malformed form payloads.
			}
		}
	}

	return params;
}

function collectJsonFields(value: unknown, add: (key: string, val: unknown) => void, depth: number): void {
	if (depth > 4 || !value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value.slice(0, 32)) collectJsonFields(item, add, depth + 1);
		return;
	}
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
			add(key, entry);
		} else if (entry && typeof entry === "object") {
			// Handle structured `wallets: { btc: "bc1...", eth: "0x..." }` objects by serializing pairs.
			if ((key.toLowerCase() === "wallets" || key.toLowerCase() === "networkwallets") && !Array.isArray(entry)) {
				const pairs: string[] = [];
				for (const [asset, addr] of Object.entries(entry as Record<string, unknown>)) {
					if (typeof addr === "string" && addr.trim()) pairs.push(`${asset}:${addr.trim()}`);
				}
				if (pairs.length) add(key, pairs.join(","));
			}
			collectJsonFields(entry, add, depth + 1);
		}
	}
}

function firstParam(params: Map<string, string[]>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const values = params.get(key.toLowerCase());
		if (values && values.length > 0 && values[0]) return values[0];
	}
	return undefined;
}

function allParams(params: Map<string, string[]>, keys: readonly string[]): string[] {
	const out: string[] = [];
	for (const key of keys) {
		const values = params.get(key.toLowerCase());
		if (!values) continue;
		for (const value of values) {
			if (value && !out.includes(value)) out.push(value);
		}
	}
	return out;
}

/**
 * Parses wallet values from both direct address params (`bc1q...`, `0x...`) and
 * Onramper's `asset:address` comma-separated or JSON format (`btc:bc1q...,eth:0x...`).
 */
function parseWalletValues(rawValues: readonly string[]): { wallets: string[]; inferredCrypto?: string } {
	const wallets: string[] = [];
	let inferredCrypto: string | undefined;

	const pushWallet = (candidate: string) => {
		const trimmed = candidate.trim();
		// Reject obviously empty/placeholder strings.
		if (trimmed.length < 16 || /\s/.test(trimmed)) return;
		if (!wallets.includes(trimmed)) wallets.push(trimmed);
	};

	for (const raw of rawValues) {
		const trimmed = raw.trim();
		if (!trimmed) continue;

		if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				if (Array.isArray(parsed)) {
					for (const item of parsed) {
						if (typeof item === "string") {
							const nested = parseWalletValues([item]);
							for (const w of nested.wallets) pushWallet(w);
							if (!inferredCrypto && nested.inferredCrypto) inferredCrypto = nested.inferredCrypto;
						} else if (item && typeof item === "object") {
							const obj = item as Record<string, unknown>;
							const addr = obj.address ?? obj.walletAddress ?? obj.wallet;
							if (typeof addr === "string") pushWallet(addr);
							const asset = obj.crypto ?? obj.currency ?? obj.asset ?? obj.network;
							if (!inferredCrypto && typeof asset === "string" && asset.trim()) inferredCrypto = asset.trim().toUpperCase();
						}
					}
					continue;
				}
				if (parsed && typeof parsed === "object") {
					for (const [asset, addr] of Object.entries(parsed as Record<string, unknown>)) {
						if (typeof addr === "string") {
							if (!inferredCrypto && /^[A-Za-z0-9_-]{2,15}$/.test(asset)) inferredCrypto = asset.toUpperCase();
							pushWallet(addr);
						}
					}
					continue;
				}
			} catch {
				// Fall through to comma-separated parsing.
			}
		}

		for (const token of trimmed.split(",")) {
			const part = token.trim();
			if (!part) continue;
			const colonIndex = part.indexOf(":");
			if (colonIndex > 0 && colonIndex <= 16) {
				const prefix = part.slice(0, colonIndex).trim();
				const rest = part.slice(colonIndex + 1).trim();
				if (/^[A-Za-z0-9_-]{2,16}$/.test(prefix) && rest.length >= 16) {
					if (!inferredCrypto) inferredCrypto = prefix.toUpperCase();
					pushWallet(rest);
					continue;
				}
			}
			pushWallet(part);
		}
	}

	return { wallets, ...(inferredCrypto ? { inferredCrypto } : {}) };
}

function normalizeCurrencyCode(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const first = raw.split(",")[0]?.trim();
	if (!first) return undefined;
	const cleaned = first.replace(/[^A-Za-z0-9_-]/g, "").toUpperCase();
	return cleaned.length >= 2 && cleaned.length <= 16 ? cleaned : undefined;
}

type CandidateObservation = {
	url: URL;
	rawUrl: string;
	postData?: string;
	resourceType?: string;
	requestHeaders?: Record<string, string>;
	documentUrl?: string;
	observedAt: string;
	isVisitedUrl: boolean;
};

type ProviderExtractor = {
	provider: PaymentOnrampProviderKey;
	extract(obs: CandidateObservation, sourceOrigin?: string): PaymentOnrampDrop | undefined;
};

function isStaticAssetObservation(obs: CandidateObservation): boolean {
	if (obs.isVisitedUrl) return false;
	if (obs.resourceType && STATIC_RESOURCE_TYPES.has(obs.resourceType.toLowerCase())) return true;
	return STATIC_ASSET_EXT_RE.test(obs.url.pathname);
}

const banxaExtractor: ProviderExtractor = {
	provider: "banxa",
	extract(obs, sourceOrigin) {
		const hostname = normalizeDomain(obs.url.hostname) ?? obs.url.hostname.toLowerCase();
		// Exclude sandbox domains (*.banxa-sandbox.com or *sandbox*.banxa.com).
		if (hostname.includes("sandbox")) return undefined;
		if (!hostname.endsWith(".banxa.com")) return undefined;

		const sub = hostname.slice(0, -".banxa.com".length);
		if (!sub || BANXA_IGNORED_SUBDOMAINS.has(sub)) return undefined;
		// Multi-label subdomains like `a.support.banxa.com` are also ignored if any label is ignored.
		const subLabels = sub.split(".");
		if (subLabels.some((label) => BANXA_IGNORED_SUBDOMAINS.has(label))) return undefined;

		const params = collectParams(obs.url, obs.postData);
		const walletRaw = allParams(params, ["walletAddress", "address", "blockchainAddress", "cryptoAddress", "wallet", "destinationAddress"]);
		const { wallets, inferredCrypto } = parseWalletValues(walletRaw);

		const partnerParam = firstParam(params, ["merchant", "partner", "merchantId", "partnerId"]);
		const accountRef = firstParam(params, ["accountReference", "orderId"]);
		const subdomainHint = !BANXA_GENERIC_CHECKOUT_SUBDOMAINS.has(sub) ? sub : undefined;
		const merchantId = partnerParam ?? subdomainHint ?? accountRef;

		// Ignore static asset fetches unless they carry explicit wallet or partner parameters.
		if (isStaticAssetObservation(obs) && !partnerParam && wallets.length === 0) return undefined;

		// Generic checkout/api subdomains with zero partner/account/wallet parameters carry no actionable identity.
		if (!merchantId && wallets.length === 0) return undefined;

		const fiatCurrency = normalizeCurrencyCode(firstParam(params, ["fiatType", "fiatCode", "fiat", "fiatCurrency"]));
		const cryptoAsset = normalizeCurrencyCode(firstParam(params, ["coinType", "coinCode", "crypto", "coin", "blockchain"]) ?? inferredCrypto);

		const rawTarget = partnerParam
			? partnerParam.toLowerCase()
			: subdomainHint
				? subdomainHint.toLowerCase()
				: accountRef
					? accountRef.toLowerCase()
					: `wallet-${sha256Hex(wallets[0]!).slice(0, 16)}`;
		const targetId = sanitizeOnrampTargetId(rawTarget, `${hostname}:${obs.url.search}`);
		const referrerUrl = headerValue(obs.requestHeaders, "referer") ?? obs.documentUrl ?? sourceOrigin;

		return {
			provider: "banxa",
			key: `banxa:${targetId}`,
			targetId,
			endpointUrl: obs.rawUrl,
			hostname,
			...(merchantId ? { merchantId } : {}),
			walletAddresses: wallets,
			...(fiatCurrency ? { fiatCurrency } : {}),
			...(cryptoAsset ? { cryptoAsset } : {}),
			...(referrerUrl ? { referrerUrl } : {}),
			observedAt: obs.observedAt,
		};
	},
};

function extractOnramperApiKeyFromContext(obs: CandidateObservation, params: Map<string, string[]>): string | undefined {
	const direct = firstParam(params, ["apiKey", "api_key", "apikey"]);
	if (direct) return direct;

	const headerKey = headerValue(obs.requestHeaders, "x-api-key")
		?? headerValue(obs.requestHeaders, "authorization")?.replace(/^Bearer\s+/i, "").trim();
	if (headerKey && /^pk_[a-z]+_[A-Za-z0-9_-]{6,}$/i.test(headerKey)) return headerKey;

	// Widget XHR calls to api.onramper.com often carry the widget's apiKey in Referer or documentUrl.
	for (const candidateUrl of [headerValue(obs.requestHeaders, "referer"), obs.documentUrl]) {
		if (!candidateUrl) continue;
		const parsed = parseUrlSafe(candidateUrl);
		if (!parsed) continue;
		const host = normalizeDomain(parsed.hostname) ?? parsed.hostname.toLowerCase();
		if (!ONRAMPER_ACTIVE_HOSTS.has(host)) continue;
		const refKey = parsed.searchParams.get("apiKey") ?? parsed.searchParams.get("api_key") ?? parsed.searchParams.get("apikey");
		if (refKey?.trim()) return refKey.trim();
	}

	return undefined;
}

const onramperExtractor: ProviderExtractor = {
	provider: "onramper",
	extract(obs, sourceOrigin) {
		const hostname = normalizeDomain(obs.url.hostname) ?? obs.url.hostname.toLowerCase();
		if (!ONRAMPER_ACTIVE_HOSTS.has(hostname)) return undefined;

		const params = collectParams(obs.url, obs.postData);
		const apiKey = extractOnramperApiKeyFromContext(obs, params);

		// Skip clearly sandbox/test API keys.
		if (apiKey && /^(?:pk|sk)_test_/i.test(apiKey)) return undefined;

		const walletRaw = allParams(params, ["wallets", "networkWallets", "walletAddress", "address", "cryptoAddress", "blockchainAddress"]);
		const { wallets, inferredCrypto } = parseWalletValues(walletRaw);

		if (isStaticAssetObservation(obs) && !apiKey && wallets.length === 0) return undefined;
		if (!apiKey && wallets.length === 0) return undefined;

		const cryptoAsset = normalizeCurrencyCode(firstParam(params, ["defaultCrypto", "onlyCryptos", "crypto", "coinType"]) ?? inferredCrypto);
		const fiatCurrency = normalizeCurrencyCode(firstParam(params, ["defaultFiat", "fiat", "fiatCurrency", "onlyFiats"]));

		const rawTarget = apiKey ?? `wallet-${sha256Hex(wallets[0]!).slice(0, 16)}`;
		const targetId = sanitizeOnrampTargetId(rawTarget, `${hostname}:${obs.url.search}`);
		const referrerUrl = headerValue(obs.requestHeaders, "referer") ?? obs.documentUrl ?? sourceOrigin;

		return {
			provider: "onramper",
			key: `onramper:${targetId}`,
			targetId,
			endpointUrl: obs.rawUrl,
			hostname,
			...(apiKey ? { apiKey, merchantId: apiKey } : {}),
			walletAddresses: wallets,
			...(fiatCurrency ? { fiatCurrency } : {}),
			...(cryptoAsset ? { cryptoAsset } : {}),
			...(referrerUrl ? { referrerUrl } : {}),
			observedAt: obs.observedAt,
		};
	},
};

const EXTRACTORS: readonly ProviderExtractor[] = [banxaExtractor, onramperExtractor];

function mergeDrops(existing: PaymentOnrampDrop, incoming: PaymentOnrampDrop): PaymentOnrampDrop {
	const mergedWallets = [...existing.walletAddresses];
	for (const wallet of incoming.walletAddresses) {
		if (!mergedWallets.includes(wallet)) mergedWallets.push(wallet);
	}
	// Prefer a non-API checkout URL when available, or whichever URL has richer query parameters.
	const existingIsApi = existing.hostname.startsWith("api.");
	const incomingIsApi = incoming.hostname.startsWith("api.");
	const preferIncomingEndpoint = (existingIsApi && !incomingIsApi)
		|| (existingIsApi === incomingIsApi && incoming.endpointUrl.length > existing.endpointUrl.length && !existing.endpointUrl.includes("?"));

	return {
		...existing,
		endpointUrl: preferIncomingEndpoint ? incoming.endpointUrl : existing.endpointUrl,
		hostname: preferIncomingEndpoint ? incoming.hostname : existing.hostname,
		merchantId: existing.merchantId ?? incoming.merchantId,
		apiKey: existing.apiKey ?? incoming.apiKey,
		walletAddresses: mergedWallets,
		fiatCurrency: existing.fiatCurrency ?? incoming.fiatCurrency,
		cryptoAsset: existing.cryptoAsset ?? incoming.cryptoAsset,
		referrerUrl: existing.referrerUrl ?? incoming.referrerUrl,
		observedAt: existing.observedAt <= incoming.observedAt ? existing.observedAt : incoming.observedAt,
	};
}

/**
 * Extracts third-party fiat-to-crypto payment onramp ("value drop") integrations
 * from captured network requests and visited URLs.
 */
export function extractPaymentOnramps(input: ExtractPaymentOnrampsInput): PaymentOnrampDrop[] {
	const fallbackObservedAt = input.observedAt ?? new Date().toISOString();
	const observations: CandidateObservation[] = [];

	for (const rawUrl of input.visitedUrls ?? []) {
		const url = parseUrlSafe(rawUrl);
		if (!url) continue;
		observations.push({
			url,
			rawUrl,
			observedAt: fallbackObservedAt,
			isVisitedUrl: true,
		});
	}

	for (const request of input.capturedRequests) {
		const url = parseUrlSafe(request.url);
		if (!url) continue;
		observations.push({
			url,
			rawUrl: request.url,
			postData: request.postData,
			resourceType: request.resourceType,
			requestHeaders: request.requestHeaders,
			documentUrl: request.documentUrl,
			observedAt: request.timestamp || fallbackObservedAt,
			isVisitedUrl: false,
		});
	}

	const byKey = new Map<string, PaymentOnrampDrop>();
	for (const obs of observations) {
		for (const extractor of EXTRACTORS) {
			const drop = extractor.extract(obs, input.sourceOrigin);
			if (!drop) continue;
			const existing = byKey.get(drop.key);
			byKey.set(drop.key, existing ? mergeDrops(existing, drop) : drop);
		}
	}

	return [...byKey.values()];
}
