import { describe, expect, test } from "bun:test";

import { serviceUserAgent } from "../../network/service_identity";
import { downloadPipelineConfigFromEnvironment } from "./pipeline";
import { lookupUrlhaus, submitToUrlhaus, URLHAUS_LOOKUP_API, URLHAUS_SUBMIT_API, urlhausAuthKey } from "./urlhaus";

const PAYLOAD_URL = "https://5ztzs.angelinnhotels.com/ConvertImagesToWebP.sh";

describe("URLhaus auth key and environment configuration", () => {
	test("prefers URLHAUS_AUTH_KEY and falls back to MALWAREBAZAAR_AUTH_KEY", () => {
		expect(urlhausAuthKey({ URLHAUS_AUTH_KEY: " uh-key ", MALWAREBAZAAR_AUTH_KEY: "mb-key" })).toBe("uh-key");
		expect(urlhausAuthKey({ MALWAREBAZAAR_AUTH_KEY: " mb-key " })).toBe("mb-key");
		expect(urlhausAuthKey({})).toBeUndefined();
	});

	test("downloadPipelineConfigFromEnvironment parses urlhaus alongside hash upload providers", () => {
		const config = downloadPipelineConfigFromEnvironment({
			MALWAREBAZAAR_AUTH_KEY: "abuse-key",
			VIRUSTOTAL_API_KEY: "vt-key",
			TRIAGE_API_KEY: "triage-key",
			EXFILTRATION_PUBLIC_UPLOAD_PROVIDERS: "virustotal, triage, malwarebazaar, urlhaus",
		});
		expect([...config.uploadPermitted].sort()).toEqual(["malwarebazaar", "triage", "virustotal"]);
		expect(config.urlhausUploadPermitted).toBeTrue();
		expect(config.urlhausAuthKey).toBe("abuse-key");
	});
});

describe("URLhaus URL lookup", () => {
	test("missing key returns not_configured without network calls", async () => {
		let calls = 0;
		const res = await lookupUrlhaus({ url: PAYLOAD_URL, authKey: undefined, fetch: async () => { calls++; return new Response("{}"); } });
		expect(res).toEqual({ provider: "urlhaus", state: "not_configured" });
		expect(calls).toBe(0);
	});

	test("queries v1/url with Auth-Key and parses no_results and ok hits", async () => {
		let captured: { url: string; body: string; headers: Record<string, string> } | undefined;
		const miss = await lookupUrlhaus({
			url: PAYLOAD_URL,
			authKey: " key-1 ",
			fetch: async (url, init) => {
				captured = { url: String(url), body: String(init?.body), headers: init?.headers as Record<string, string> };
				return Response.json({ query_status: "no_results" });
			},
		});
		expect(miss).toEqual({ provider: "urlhaus", state: "not_found" });
		expect(captured?.url).toBe(URLHAUS_LOOKUP_API);
		expect(captured?.body).toBe(`url=${encodeURIComponent(PAYLOAD_URL)}`);
		expect(captured?.headers["Auth-Key"]).toBe("key-1");
		expect(captured?.headers["user-agent"]).toBe(serviceUserAgent);

		const hit = await lookupUrlhaus({
			url: PAYLOAD_URL,
			authKey: "key-1",
			fetch: async () => Response.json({
				query_status: "ok",
				id: "3456789",
				url: PAYLOAD_URL,
				urlhaus_reference: "https://urlhaus.abuse.ch/url/3456789/",
			}),
		});
		expect(hit).toEqual({
			provider: "urlhaus",
			state: "known",
			verdict: "malicious",
			id: "3456789",
			referenceUrl: "https://urlhaus.abuse.ch/url/3456789/",
		});
	});

	test("rejects non-HTTP URLs, HTTP errors, and transport failures as unavailable", async () => {
		expect(await lookupUrlhaus({ url: "ftp://example.com/a", authKey: "k" })).toMatchObject({ state: "unavailable" });
		expect(await lookupUrlhaus({ url: PAYLOAD_URL, authKey: "k", fetch: async () => new Response("err", { status: 503 }) })).toMatchObject({ state: "unavailable" });
		expect(await lookupUrlhaus({ url: PAYLOAD_URL, authKey: "k", fetch: async () => { throw new TypeError("net"); } })).toEqual({
			provider: "urlhaus",
			state: "unavailable",
			reason: "transport failure",
		});
	});
});

describe("URLhaus malware URL submission", () => {
	test("submits documented JSON payload and handles plain-text and JSON inserted responses", async () => {
		let captured: { url: string; body: string; headers: Record<string, string> } | undefined;
		const plain = await submitToUrlhaus({
			url: PAYLOAD_URL,
			authKey: " key-2 ",
			tags: ["ClickFix", "sh", "bad!tag"],
			fetch: async (url, init) => {
				captured = { url: String(url), body: String(init?.body), headers: init?.headers as Record<string, string> };
				return new Response("inserted", { status: 200 });
			},
		});
		expect(plain).toEqual({ state: "submitted" });
		expect(captured?.url).toBe(URLHAUS_SUBMIT_API);
		expect(captured?.headers["Auth-Key"]).toBe("key-2");
		expect(JSON.parse(captured!.body)).toEqual({
			anonymous: "0",
			submission: [{ url: PAYLOAD_URL, threat: "malware_download", tags: ["ClickFix", "sh", "badtag"] }],
		});

		const jsonResp = await submitToUrlhaus({
			url: PAYLOAD_URL,
			authKey: "key-2",
			tags: ["ClickFix"],
			anonymous: true,
			fetch: async () => Response.json({ query_status: "ok", id: "998877" }),
		});
		expect(jsonResp).toEqual({ state: "submitted", id: "998877", referenceUrl: "https://urlhaus.abuse.ch/url/998877/" });
	});

	test("fails closed for missing key, invalid URL, rejected status, and transport errors", async () => {
		expect(await submitToUrlhaus({ url: PAYLOAD_URL, authKey: undefined })).toEqual({ state: "not_attempted", reason: "not_configured" });
		expect(await submitToUrlhaus({ url: "javascript:alert(1)", authKey: "k" })).toEqual({ state: "not_attempted", reason: "invalid_url" });
		expect(await submitToUrlhaus({ url: PAYLOAD_URL, authKey: "k", fetch: async () => new Response("invalid_auth_key", { status: 200 }) }))
			.toEqual({ state: "failed", reason: "invalid_auth_key" });
		expect(await submitToUrlhaus({ url: PAYLOAD_URL, authKey: "k", fetch: async () => new Response("forbidden", { status: 403 }) }))
			.toEqual({ state: "failed", reason: "HTTP 403: forbidden" });
		expect(await submitToUrlhaus({ url: PAYLOAD_URL, authKey: "k", fetch: async () => { throw new TypeError("boom"); } }))
			.toEqual({ state: "failed", reason: "transport failure" });
	});
});
