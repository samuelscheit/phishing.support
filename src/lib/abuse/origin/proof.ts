import { requestAtAddress, type AddressAnswer, type AddressRequest } from "../../network/at_address";
import { proxyOfResponse } from "../../network/cdn";
import { browserRequestHeaders } from "../../network/service_identity";
import { pageMatches, type ContentMatch, type ContentReference } from "../../liveness/content";
import { proofFilesOn } from "../../liveness/kit_files";
import { sha256Hex } from "../../util/hash";
import { htmlFingerprints } from "../../website/page_fingerprint";
import { presentedCertificate, type PresentedCertificate, type TlsProbe } from "./sweep";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** Redirects followed on the address itself (`/` to `/login`); one to another host leaves it. */
const MAX_SAME_HOST_REDIRECTS = 3;

/**
 * What proves an address is the site's own server: asked for the site by name
 * (`Host`, and SNI over HTTPS), it answered itself, not through a proxy, with
 * what the case captured of the site: its page byte for byte apart from the
 * site's address (`page_body`), the same template (`page_structure`), or a
 * file only its kit has, byte for byte (`kit_file`).
 */
export type OriginProof = {
	ip: string;
	scheme: "https" | "http";
	/** The page asked for, as the site's URL. */
	url: string;
	requestedAt: string;
	status: number;
	/** The SHA-256 of the page body as the address served it. */
	responseSha256: string;
	server?: string;
	matches: ContentMatch[];
	/** The certificate the address presented for the site, over HTTPS. */
	certificate?: PresentedCertificate;
};

export type OriginProofDependencies = {
	request?: (request: AddressRequest) => Promise<AddressAnswer | undefined>;
	probe?: TlsProbe;
};

/** The page at the address, following its redirects while they stay on the site; undefined when it answers through a proxy or not at all. */
async function pageAtAddress(params: { ip: string; domain: string; scheme: "https" | "http"; path: string; headers: Record<string, string>; signal?: AbortSignal }, request: NonNullable<OriginProofDependencies["request"]>): Promise<{ path: string; answer: AddressAnswer } | undefined> {
	let path = params.path;
	for (let hop = 0; hop <= MAX_SAME_HOST_REDIRECTS; hop++) {
		const answer = await request({ ip: params.ip, host: params.domain, scheme: params.scheme, path, headers: params.headers, timeoutMs: REQUEST_TIMEOUT_MS, maxBytes: MAX_PAGE_BYTES, ...(params.signal ? { signal: params.signal } : {}) });
		if (!answer || proxyOfResponse(answer.headers)) return undefined;
		const location = answer.status >= 300 && answer.status < 400 ? answer.headers.get("location") : null;
		if (!location) return { path, answer };
		let next: URL;
		try {
			next = new URL(location, `${params.scheme}://${params.domain}${path}`);
		} catch {
			return { path, answer };
		}
		if (next.hostname !== params.domain || next.protocol !== `${params.scheme}:`) return { path, answer };
		path = `${next.pathname}${next.search}`;
	}
	return undefined;
}

/**
 * Ask a candidate address for the reported page, over HTTPS and then plain
 * HTTP (a proxy's "flexible" mode reaches its origin on port 80), the way the
 * case's visitor asked for it, and compare what it serves with the case's
 * capture. Undefined unless something matches: an address that serves
 * anything else, or answers only through a proxy, is not the origin.
 */
export async function proveOrigin(params: {
	ip: string;
	domain: string;
	/** The reported page on the site. */
	url: string;
	reference: ContentReference;
	userAgent?: string;
	signal?: AbortSignal;
}, dependencies: OriginProofDependencies = {}): Promise<OriginProof | undefined> {
	const request = dependencies.request ?? requestAtAddress;
	const reported = new URL(params.url);
	const headers = { ...browserRequestHeaders, ...(params.userAgent ? { "user-agent": params.userAgent } : {}) };
	const files = proofFilesOn(params.reference.kitFiles, params.domain);
	for (const scheme of ["https", "http"] as const) {
		params.signal?.throwIfAborted();
		const requestedAt = new Date().toISOString();
		const page = await pageAtAddress({ ip: params.ip, domain: params.domain, scheme, path: `${reported.pathname}${reported.search}`, headers, ...(params.signal ? { signal: params.signal } : {}) }, request);
		if (!page) continue;
		const url = `${scheme}://${params.domain}${page.path}`;
		const observed = htmlFingerprints(page.answer.body.toString("utf8"), url);
		const matches = [...pageMatches(observed, params.reference.served, url), ...pageMatches(observed, params.reference.rendered, url)];
		for (const file of files) {
			const fileUrl = `${scheme}://${params.domain}${file.path}`;
			const answer = await request({ ip: params.ip, host: params.domain, scheme, path: file.path, headers, timeoutMs: REQUEST_TIMEOUT_MS, maxBytes: MAX_PAGE_BYTES, ...(params.signal ? { signal: params.signal } : {}) });
			if (answer && answer.body.byteLength && !proxyOfResponse(answer.headers) && sha256Hex(answer.body) === file.sha256) matches.push({ kind: "kit_file", sha256: file.sha256, url: fileUrl });
		}
		const unique = [...new Map(matches.map((match) => [`${match.kind}:${match.sha256}`, match])).values()];
		if (!unique.length) continue;
		const certificate = scheme === "https" ? await (dependencies.probe ?? presentedCertificate)(params.ip, params.domain, REQUEST_TIMEOUT_MS, params.signal ? { signal: params.signal } : {}) : undefined;
		const server = page.answer.headers.get("server")?.slice(0, 200);
		return {
			ip: params.ip,
			scheme,
			url,
			requestedAt,
			status: page.answer.status,
			responseSha256: sha256Hex(page.answer.body),
			...(server ? { server } : {}),
			matches: unique,
			...(certificate ? { certificate } : {}),
		};
	}
	return undefined;
}
