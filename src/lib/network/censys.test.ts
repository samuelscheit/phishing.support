import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";

import { censysHost } from "./censys";
import { socksFetch, socksProxy } from "./socks_fetch";

/** A real Censys v3 host record, cut to what is read (95.217.163.246, 2026-12-06). */
const HETZNER = {
	result: {
		resource: {
			ip: "95.217.163.246",
			location: { continent: "Europe", country: "Finland", country_code: "FI", city: "Helsinki", province: "Uusimaa" },
			autonomous_system: { asn: 24940, name: "HETZNER-AS - Hetzner Online GmbH", bgp_prefix: "95.217.0.0/16", country_code: "DE" },
			services: [
				{ port: 22, protocol: "SSH", transport_protocol: "tcp", software: [{ product: "openssh", version: "9.6" }] },
				{ port: 443, protocol: "HTTP", transport_protocol: "tcp", software: [{ product: "nginx" }, { product: "nginx" }] },
			],
			dns: { names: ["aimgz.kr", "WWW.aimgz.kr"] },
		},
	},
};

const recording = (answer: () => Response) => {
	const requests: Array<{ url: string; headers: Headers }> = [];
	const fetch = async (input: string | URL, init?: RequestInit) => {
		requests.push({ url: String(input), headers: new Headers(init?.headers) });
		return answer();
	};
	return { requests, fetch };
};
const TOKEN = { CENSYS_API_TOKEN: "censys-token" };
const now = async () => {};

describe("Censys host lookup", () => {
	test("reads location, network, services and the other names on the address with the token and v3 media type", async () => {
		const api = recording(() => Response.json(HETZNER));
		const lookup = await censysHost("95.217.163.246", { turn: now, environment: TOKEN, fetch: api.fetch });
		expect(api.requests[0]!.url).toBe("https://api.platform.censys.io/v3/global/asset/host/95.217.163.246");
		expect(api.requests[0]!.headers.get("authorization")).toBe("Bearer censys-token");
		expect(api.requests[0]!.headers.get("accept")).toBe("application/vnd.censys.api.v3.host.v1+json");
		expect(lookup).toEqual({
			status: "found",
			host: {
				ip: "95.217.163.246",
				location: { countryCode: "FI", country: "Finland", city: "Helsinki", province: "Uusimaa" },
				asn: 24940,
				asName: "HETZNER-AS - Hetzner Online GmbH",
				asCountryCode: "DE",
				services: [
					{ port: 22, protocol: "SSH", transport: "tcp", software: ["openssh 9.6"] },
					{ port: 443, protocol: "HTTP", transport: "tcp", software: ["nginx"] },
				],
				names: ["aimgz.kr", "www.aimgz.kr"],
				observedAt: expect.any(String),
			},
		});
	});

	test("an unset token, a refusal, the quota, an unknown address, a bad record and an outage are reasons, never throws", async () => {
		const unset = recording(() => Response.json(HETZNER));
		expect(await censysHost("1.2.3.4", { turn: now, environment: { CENSYS_API_TOKEN: " " }, fetch: unset.fetch })).toEqual({ status: "unavailable", reason: "CENSYS_API_TOKEN is not set" });
		expect(unset.requests).toEqual([]);
		const cases: Array<[Response, string]> = [
			// What Censys' edge answers the production server's own addresses, token or not.
			[new Response("Forbidden", { status: 403 }), "Censys refused the lookup (HTTP 403)"],
			[new Response("{}", { status: 401 }), "Censys refused the lookup (HTTP 401)"],
			[new Response("{}", { status: 429 }), "Censys quota exhausted (HTTP 429)"],
			[new Response("{}", { status: 404 }), "Censys has no record of the address"],
			[Response.json({ result: { resource: { location: {} } } }), "Censys returned an invalid host record"],
			[new Response("", { status: 503 }), "Censys lookup failed: "],
		];
		for (const [answer, reason] of cases) {
			const lookup = await censysHost("1.2.3.4", { turn: now, environment: TOKEN, fetch: async () => answer.clone() });
			expect(lookup.status).toBe("unavailable");
			expect(lookup.status === "unavailable" && lookup.reason).toStartWith(reason);
		}
	});

	test("a proxy that is down is a reason too, so the caller falls back", async () => {
		const lookup = await censysHost("1.2.3.4", { turn: now, environment: { ...TOKEN, CENSYS_PROXY_URL: "socks5://127.0.0.1:1" } });
		expect(lookup.status).toBe("unavailable");
		expect(lookup.status === "unavailable" && lookup.reason).toStartWith("Censys lookup failed: ");
	});
});

/** A minimal SOCKS5 server (no authentication, CONNECT by name): what the residential exit speaks. */
function socksServer() {
	const destinations: string[] = [];
	const server = net.createServer((client) => {
		client.once("data", () => {
			client.write(Buffer.from([5, 0]));
			client.once("data", (request) => {
				const type = request[3];
				let host: string;
				let offset: number;
				if (type === 3) {
					host = request.subarray(5, 5 + request[4]!).toString();
					offset = 5 + request[4]!;
				} else {
					host = [...request.subarray(4, 8)].join(".");
					offset = 8;
				}
				const port = request.readUInt16BE(offset);
				destinations.push(`${host}:${port}`);
				const upstream = net.connect(port, "127.0.0.1", () => {
					client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
					client.pipe(upstream).pipe(client);
				});
				upstream.on("error", () => client.destroy());
			});
		});
		client.on("error", () => undefined);
	});
	return { server, destinations };
}

describe("SOCKS5 fetch", () => {
	const socks = socksServer();
	let api: ReturnType<typeof Bun.serve>;
	let proxyUrl: string;
	beforeAll(async () => {
		await new Promise<void>((resolve) => socks.server.listen(0, "127.0.0.1", resolve));
		proxyUrl = `socks5://127.0.0.1:${(socks.server.address() as net.AddressInfo).port}`;
		api = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (request) => request.headers.get("authorization") === "Bearer censys-token"
				? Response.json(HETZNER, { headers: { "x-seen-host": request.headers.get("host") ?? "" } })
				: new Response("Forbidden", { status: 403 }),
		});
	});
	afterAll(() => {
		socks.server.close();
		api.stop(true);
	});

	test("requests leave through the proxy, which resolves the name, with their headers and the whole answer", async () => {
		const fetch = socksFetch(proxyUrl);
		const response = await fetch(`http://localhost:${api.port}/v3/global/asset/host/95.217.163.246`, { headers: { authorization: "Bearer censys-token" } });
		expect(socks.destinations.at(-1)).toBe(`localhost:${api.port}`);
		expect(response.status).toBe(200);
		expect(response.headers.get("x-seen-host")).toBe(`localhost:${api.port}`);
		expect(await response.json()).toEqual(HETZNER);
		const refused = await fetch(`http://localhost:${api.port}/`, {});
		expect(refused.status).toBe(403);
		expect(await refused.text()).toBe("Forbidden");
	});

	test("Censys through the proxy, as production asks it", async () => {
		// The lookup's own URL is https; a fetch that rewrites it to the local server stands in for TLS.
		const viaProxy = socksFetch(proxyUrl);
		const lookup = await censysHost("95.217.163.246", { turn: now, environment: TOKEN, fetch: (input, init) => viaProxy(String(input).replace("https://api.platform.censys.io", `http://localhost:${api.port}`), init) });
		expect(lookup.status === "found" && lookup.host.location?.countryCode).toBe("FI");
	});

	test("only socks5 URLs name a proxy", () => {
		expect(socksProxy("socks5://fabric-residential-exit:1055")).toEqual({ host: "fabric-residential-exit", port: 1055 });
		expect(socksProxy("socks5h://exit")).toEqual({ host: "exit", port: 1080 });
		expect(() => socksProxy("http://proxy:3128")).toThrow("Not a SOCKS5 proxy URL");
	});
});
