import http, { type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import type { Socket } from "node:net";

/** One HTTP request pinned to an address, for a host name the address may serve. */
export type AddressRequest = {
	ip: string;
	/** The site asked for: the `Host` header and, over HTTPS, the TLS server name. */
	host: string;
	scheme: "https" | "http";
	path: string;
	headers?: Record<string, string>;
	timeoutMs: number;
	/** A larger body is not read: the request answers nothing. */
	maxBytes: number;
	signal?: AbortSignal;
	/** Another port than the scheme's (tests). */
	port?: number;
	/** The connection to send the request over instead of one to `ip` (a SOCKS tunnel). */
	connection?: () => Socket;
};

/** What the address answered: status, headers and the whole body, as served (no decoding). */
export type AddressAnswer = { status: number; headers: Headers; body: Buffer };

function headersOf(raw: IncomingHttpHeaders): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(raw)) {
		if (value === undefined) continue;
		for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
	}
	return headers;
}

/**
 * Ask one address for a page of a site, the way a browser would ask the site
 * if its name resolved there: `Host` (and SNI) name the site, the
 * certificate is not checked. Redirects are not followed. Undefined when the
 * address does not answer in time, the body is too large, or the request is
 * cancelled.
 */
export function requestAtAddress(request: AddressRequest): Promise<AddressAnswer | undefined> {
	return new Promise((resolve) => {
		let settled = false;
		let outgoing: http.ClientRequest | undefined;
		const finish = (answer: AddressAnswer | undefined) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			request.signal?.removeEventListener("abort", abort);
			outgoing?.destroy();
			resolve(answer);
		};
		const abort = () => finish(undefined);
		// Wall-clock deadline: Bun's node:http `timeout` option does not fire on hanging TCP connects.
		const timer = setTimeout(() => finish(undefined), request.timeoutMs);
		const options = {
			host: request.ip,
			port: request.port ?? (request.scheme === "https" ? 443 : 80),
			path: request.path,
			method: "GET",
			headers: { ...request.headers, Host: request.host },
			timeout: request.timeoutMs,
			...(request.connection ? { createConnection: request.connection } : {}),
		};
		const onResponse = (response: http.IncomingMessage) => {
			const chunks: Buffer[] = [];
			let bytes = 0;
			response.on("data", (chunk: Buffer) => {
				bytes += chunk.byteLength;
				if (bytes > request.maxBytes) return finish(undefined);
				chunks.push(chunk);
			});
			response.once("end", () => finish({ status: response.statusCode ?? 0, headers: headersOf(response.headers), body: Buffer.concat(chunks, bytes) }));
			response.once("error", () => finish(undefined));
		};
		outgoing = request.scheme === "https"
			? https.request({ ...options, servername: request.host, rejectUnauthorized: false }, onResponse)
			: http.request(options, onResponse);
		outgoing.once("timeout", () => finish(undefined));
		outgoing.once("error", () => finish(undefined));
		if (request.signal?.aborted) finish(undefined);
		else request.signal?.addEventListener("abort", abort, { once: true });
		outgoing.end();
	});
}
