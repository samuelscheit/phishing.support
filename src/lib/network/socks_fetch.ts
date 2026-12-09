import tls from "node:tls";

import { SocksClient } from "socks";

import type { FetchLike } from "../http/fetch";
import { requestAtAddress } from "./at_address";

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** The SOCKS5 proxy a `socks5://host:port` URL names; throws on anything else. */
export function socksProxy(url: string): { host: string; port: number } {
	const parsed = new URL(url);
	if (parsed.protocol !== "socks5:" && parsed.protocol !== "socks5h:") throw new Error(`Not a SOCKS5 proxy URL: ${url}`);
	const port = Number(parsed.port || 1080);
	if (!parsed.hostname || !Number.isSafeInteger(port)) throw new Error(`Invalid SOCKS5 proxy URL: ${url}`);
	return { host: parsed.hostname, port };
}

/**
 * A `fetch` whose requests leave through a SOCKS5 proxy, which also resolves
 * the names: for APIs that refuse the server's own address. GET-style
 * requests only (no request body); the response body is read whole.
 */
export function socksFetch(proxyUrl: string, options: { timeoutMs?: number } = {}): FetchLike {
	const proxy = socksProxy(proxyUrl);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	return async (input, init) => {
		const url = new URL(String(input));
		const https = url.protocol === "https:";
		const port = Number(url.port || (https ? 443 : 80));
		const signal = init?.signal ?? undefined;
		signal?.throwIfAborted();
		const { socket } = await SocksClient.createConnection({
			proxy: { ...proxy, type: 5 },
			command: "connect",
			destination: { host: url.hostname, port },
			timeout: timeoutMs,
		});
		socket.on("error", () => undefined);
		const connection = https ? tls.connect({ socket, servername: url.hostname }) : socket;
		if (connection !== socket) connection.on("error", () => undefined);
		let answer: Awaited<ReturnType<typeof requestAtAddress>>;
		try {
			answer = await requestAtAddress({
				ip: url.hostname,
				host: url.host,
				scheme: https ? "https" : "http",
				path: `${url.pathname}${url.search}`,
				headers: Object.fromEntries(new Headers(init?.headers).entries()),
				timeoutMs,
				maxBytes: MAX_BODY_BYTES,
				...(signal ? { signal } : {}),
				connection: () => connection,
			});
		} finally {
			connection.destroy();
			if (connection !== socket) socket.destroy();
		}
		signal?.throwIfAborted();
		if (!answer) throw new Error(`No answer from ${url.hostname} through the SOCKS proxy ${proxy.host}:${proxy.port}.`);
		return new Response(answer.body.byteLength ? new Uint8Array(answer.body) : null, { status: answer.status, headers: answer.headers });
	};
}
