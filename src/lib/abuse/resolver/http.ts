import { AbuseInputError, assertPublicDnsHost } from "../security/security";
import { readResponseBody, retryWithTimeout } from "../../network/bounded_fetch";
import { fetchAs } from "../../http/fetch";
import { serviceUserAgent } from "../../network/service_identity";
import { asRecord } from "../../util/values";
import type { JsonRecord, ResolverDependencies } from "./types";
import { defaultRdapLocator, type RdapObject } from "../../network/rdap_bootstrap";

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_HTTP_TIMEOUT_MS = 12_000;
const DEFAULT_HTTP_RETRY_ATTEMPTS = 2;

/** What one SSRF-safe request asks for and how much of it is read. */
type SafeRequest = {
	accept: string;
	maxBytes: number;
	/** Who the request says it is: the service for APIs, a browser for a site's own pages. */
	userAgent?: string;
	/** Ends the request, whichever hop or attempt it is in. */
	signal?: AbortSignal;
};

/**
 * A document an SSRF-safe request received: where it ended after redirects,
 * every address requested on the way there (the first is the one asked
 * for), and what the last server answered.
 */
export type SafeResponse = { url: string; hops: string[]; status: number; headers: Headers; body: Buffer };

type ServerAnswer = Omit<SafeResponse, "hops">;

/** A server's refusal of a request: its status and headers, which say whose refusal it was (a CDN's bot check). */
export class HttpStatusError extends Error {
	constructor(readonly url: string, readonly status: number, readonly headers: Headers) {
		super(`Request to ${new URL(url).hostname} failed with HTTP ${status}.`);
		this.name = "HttpStatusError";
	}
}

type RequestResult =
	| { kind: "redirect"; location: string }
	| { kind: "result"; response: ServerAnswer };

function timeoutMs(dependencies: ResolverDependencies): number {
	const configured = dependencies.httpTimeoutMs;
	return typeof configured === "number" && Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_HTTP_TIMEOUT_MS;
}

async function requestOnce(url: URL, request: SafeRequest, dependencies: ResolverDependencies): Promise<RequestResult> {
	const fetchImplementation = fetchAs(request.userAgent ?? serviceUserAgent, dependencies.fetch);
	const controller = new AbortController();
	let timeout: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timeout = setTimeout(() => {
			controller.abort();
			reject(new Error(`Request to ${url.hostname} timed out.`));
		}, timeoutMs(dependencies));
	});
	try {
		return await Promise.race([
			(async (): Promise<RequestResult> => {
				const response = await fetchImplementation(url, {
					method: "GET",
					redirect: "manual",
					headers: { Accept: request.accept },
					signal: request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal,
				});
				if (response.status >= 300 && response.status < 400) {
					const location = response.headers.get("location");
					if (!location) throw new Error(`Request to ${url.hostname} received a redirect without a location.`);
					return { kind: "redirect", location };
				}
				if (response.status === 404) return { kind: "result", response: { url: url.toString(), status: 404, headers: response.headers, body: Buffer.alloc(0) } };
				if (!response.ok) throw new HttpStatusError(url.toString(), response.status, response.headers);
				return { kind: "result", response: { url: url.toString(), status: response.status, headers: response.headers, body: await readResponseBody(response, request.maxBytes) } };
			})(),
			deadline,
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

/**
 * GET a public HTTPS document while enforcing the service's SSRF contract:
 * only https on the default port without credentials, every host of every
 * redirect hop resolved and refused unless all its addresses are public, the
 * body bounded in size and every attempt in time. A 404 is a response with
 * an empty body; other failures throw.
 */
export async function safeFetch(urlValue: string, request: SafeRequest, dependencies: ResolverDependencies): Promise<SafeResponse> {
	const assertHost = dependencies.assertPublicHost ?? assertPublicDnsHost;
	let url = new URL(urlValue);
	const hops: string[] = [];
	for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
		if (url.protocol !== "https:" || url.username || url.password || url.port) {
			throw new AbuseInputError(`Refused to request an unsafe endpoint (${url.protocol}//${url.host}).`);
		}
		request.signal?.throwIfAborted();
		await assertHost(url.hostname);
		hops.push(url.toString());
		const result = await retryWithTimeout(
			() => requestOnce(url, request, dependencies),
			{
				label: `Request to ${url.hostname}`,
				timeoutMs: timeoutMs(dependencies),
				attempts: dependencies.httpRetryAttempts ?? DEFAULT_HTTP_RETRY_ATTEMPTS,
				retryDelayMs: 250,
				shouldRetry: (error) => !request.signal?.aborted && !(error instanceof Error && /size limit|redirect without a location/i.test(error.message)),
			},
		);
		if (result.kind === "redirect") {
			url = new URL(result.location, url);
			continue;
		}
		return { ...result.response, hops };
	}
	throw new Error("HTTP request exceeded its redirect limit.");
}

/** The record from its authoritative RDAP server; undefined when no server or record exists. */
export async function fetchRdapRecord(object: RdapObject, value: string, dependencies: ResolverDependencies): Promise<JsonRecord | undefined> {
	const url = await (dependencies.rdapLocator ?? defaultRdapLocator)(object, value);
	return url ? safeJsonFetch(url, dependencies) : undefined;
}

/** Fetch an RDAP/RIPE endpoint while enforcing the resolver's SSRF contract; undefined when it answers 404. */
export async function safeJsonFetch(urlValue: string, dependencies: ResolverDependencies): Promise<JsonRecord | undefined> {
	const response = await safeFetch(urlValue, { accept: "application/rdap+json, application/json;q=0.9", maxBytes: MAX_JSON_BYTES }, dependencies);
	if (response.status === 404) return undefined;
	try {
		return asRecord(JSON.parse(response.body.toString("utf8")));
	} catch {
		throw new Error(`Response from ${new URL(response.url).hostname} was not valid JSON.`);
	}
}
