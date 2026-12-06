import { z } from "zod";

import { type FetchLike } from "../http/fetch";
import { errorSummary } from "../util/error_text";
import { spacedTurns } from "../util/spacing";
import { fetchJson, RequestStatusError } from "./bounded_fetch";
import { socksFetch } from "./socks_fetch";

/**
 * Censys' record of one address: where it stands, the network announcing it,
 * what it serves, and the names that resolve to it. The free tier answers
 * only this host lookup (`GET /v3/global/asset/host/{ip}`); its searches are
 * refused, so they are never used.
 */
const CENSYS_HOST_API = "https://api.platform.censys.io/v3/global/asset/host";

/** Censys' free tier allows about one request a second; a lookup is rare, so one every two keeps clear of it. */
const turn = spacedTurns(2_000);
const MAX_SERVICES = 20;
const MAX_NAMES = 20;

type CensysHost = {
	ip: string;
	location?: { countryCode?: string; country?: string; city?: string; province?: string };
	asn?: number;
	/** "HETZNER-AS - Hetzner Online GmbH". */
	asName?: string;
	/** Where the announcing network is registered. */
	asCountryCode?: string;
	services: Array<{ port: number; protocol: string; transport?: string; software: string[] }>;
	/** Host names Censys saw resolving to the address: other sites on the same server. */
	names: string[];
	observedAt: string;
};

/** A lookup's outcome: the record, or why there is none (never thrown, so callers fall back). */
export type CensysLookup = { status: "found"; host: CensysHost } | { status: "unavailable"; reason: string };

const hostSchema = z.object({
	result: z.object({
		resource: z.object({
			ip: z.string(),
			location: z.object({
				country: z.string().optional(),
				country_code: z.string().optional(),
				city: z.string().optional(),
				province: z.string().optional(),
			}).passthrough().optional(),
			autonomous_system: z.object({
				asn: z.number().int().optional(),
				name: z.string().optional(),
				country_code: z.string().optional(),
			}).passthrough().optional(),
			services: z.array(z.object({
				port: z.number().int(),
				protocol: z.string().optional(),
				transport_protocol: z.string().optional(),
				software: z.array(z.object({ product: z.string().optional(), version: z.string().optional() }).passthrough()).optional(),
			}).passthrough()).optional(),
			dns: z.object({ names: z.array(z.string()).optional() }).passthrough().optional(),
		}).passthrough(),
	}).passthrough(),
}).passthrough();

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The `fetch` Censys is asked through: `CENSYS_PROXY_URL` (a SOCKS5 exit,
 * because Censys refuses the server's own addresses) or a direct request.
 */
function censysFetch(environment: Environment): FetchLike | undefined {
	const proxy = environment.CENSYS_PROXY_URL?.trim();
	return proxy ? socksFetch(proxy) : undefined;
}

/** Look one address up; unset `CENSYS_API_TOKEN`, a refusal, quota or outage all come back as `unavailable` with why. */
export async function censysHost(ip: string, options: { environment?: Environment; fetch?: FetchLike; signal?: AbortSignal; turn?: (signal?: AbortSignal) => Promise<void> } = {}): Promise<CensysLookup> {
	const environment = options.environment ?? process.env;
	const token = environment.CENSYS_API_TOKEN?.trim();
	if (!token) return { status: "unavailable", reason: "CENSYS_API_TOKEN is not set" };
	let response: unknown;
	try {
		const fetch = options.fetch ?? censysFetch(environment);
		await (options.turn ?? turn)(options.signal);
		response = await fetchJson<unknown>(
			`${CENSYS_HOST_API}/${encodeURIComponent(ip)}`,
			{ method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.censys.api.v3.host.v1+json" }, ...(options.signal ? { signal: options.signal } : {}) },
			{ ...(fetch ? { fetch } : {}), timeoutMs: 20_000, attempts: 1, maxResponseBytes: 4 * 1024 * 1024 },
		);
	} catch (error) {
		options.signal?.throwIfAborted();
		if (error instanceof RequestStatusError && (error.status === 401 || error.status === 403)) return { status: "unavailable", reason: `Censys refused the lookup (HTTP ${error.status})` };
		if (error instanceof RequestStatusError && error.status === 429) return { status: "unavailable", reason: "Censys quota exhausted (HTTP 429)" };
		return { status: "unavailable", reason: `Censys lookup failed: ${errorSummary(error)}` };
	}
	if (response === undefined) return { status: "unavailable", reason: "Censys has no record of the address" };
	const parsed = hostSchema.safeParse(response);
	if (!parsed.success) return { status: "unavailable", reason: "Censys returned an invalid host record" };
	const resource = parsed.data.result.resource;
	const location = resource.location;
	const as = resource.autonomous_system;
	const countryCode = location?.country_code?.toUpperCase();
	return {
		status: "found",
		host: {
			ip: resource.ip,
			...(location ? {
				location: {
					...(countryCode && /^[A-Z]{2}$/.test(countryCode) ? { countryCode } : {}),
					...(location.country ? { country: location.country } : {}),
					...(location.city ? { city: location.city } : {}),
					...(location.province ? { province: location.province } : {}),
				},
			} : {}),
			...(as?.asn ? { asn: as.asn } : {}),
			...(as?.name ? { asName: as.name.slice(0, 200) } : {}),
			...(as?.country_code ? { asCountryCode: as.country_code.toUpperCase() } : {}),
			services: (resource.services ?? []).slice(0, MAX_SERVICES).map((service) => ({
				port: service.port,
				protocol: (service.protocol ?? "UNKNOWN").slice(0, 40),
				...(service.transport_protocol ? { transport: service.transport_protocol.slice(0, 10) } : {}),
				software: [...new Set((service.software ?? []).map(({ product, version }) => [product, version].filter(Boolean).join(" ")).filter(Boolean))].slice(0, 5).map((name) => name.slice(0, 80)),
			})),
			names: [...new Set((resource.dns?.names ?? []).map((name) => name.toLowerCase()))].slice(0, MAX_NAMES),
			observedAt: new Date().toISOString(),
		},
	};
}
