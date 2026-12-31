import { describe, expect, test } from "bun:test";
import { serviceUserAgent } from "../../network/service_identity";

import {
	lookupVirusTotal,
	lookupVirusTotalUrl,
	rescanVirusTotal,
	submitVirusTotalUrl,
	virusTotalUrlId,
} from "./virustotal";

const sha256 = "a".repeat(64);
const report = (attributes: Record<string, unknown>) => Response.json({ data: { id: sha256, attributes: { sha256, ...attributes } } });

describe("VirusTotal hash lookup", () => {
	test("sends the hash in the path and the key in the x-apikey header", async () => {
		let url = "";
		let headers: Record<string, string> = {};
		await lookupVirusTotal({
			sha256,
			apiKey: " vt-key ",
			fetch: async (input, init) => {
				url = String(input);
				headers = init?.headers as Record<string, string>;
				return new Response("{}", { status: 404 });
			},
		});
		expect(url).toBe(`https://www.virustotal.com/api/v3/files/${sha256}`);
		expect(headers["x-apikey"]).toBe("vt-key");
		expect(headers["user-agent"]).toBe(serviceUserAgent);
	});

	test("a missing key makes no request and is not_configured", async () => {
		let calls = 0;
		expect(await lookupVirusTotal({ sha256, apiKey: undefined, fetch: async () => { calls++; return new Response("{}"); } }))
			.toEqual({ provider: "virustotal", state: "not_configured" });
		expect(calls).toBe(0);
	});

	test("the documented NotFoundError 404 is the only status that means no verdict", async () => {
		const result = await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => Response.json({ error: { code: "NotFoundError", message: "not found" } }, { status: 404 }) });
		expect(result).toEqual({ provider: "virustotal", state: "not_found" });
	});

	test("a 404 that is not NotFoundError is unavailable, never a clean verdict", async () => {
		const result = await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => new Response("gateway", { status: 404 }) });
		expect(result.state).toBe("unavailable");
	});

	test("quota, credential, and server failures are unavailable, never not_found", async () => {
		for (const status of [401, 429, 500, 503]) {
			const result = await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => new Response("{}", { status }) });
			expect(result.state).toBe("unavailable");
		}
	});

	test("a transport failure is unavailable", async () => {
		const result = await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => { throw new TypeError("fetch failed"); } });
		expect(result).toEqual({ provider: "virustotal", state: "unavailable", reason: "transport failure" });
	});

	test("a malicious or suspicious analysis is a known verdict", async () => {
		expect(await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => report({ last_analysis_stats: { malicious: 4, suspicious: 0, harmless: 60, undetected: 20 } }) }))
			.toEqual({ provider: "virustotal", state: "known", verdict: "malicious" });
		expect(await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => report({ last_analysis_stats: { malicious: 0, suspicious: 2, harmless: 60, undetected: 20 } }) }))
			.toEqual({ provider: "virustotal", state: "known", verdict: "suspicious" });
	});

	const analysis = (malicious: Record<string, string>, stats: { malicious?: number; suspicious?: number } = {}) => report({
		last_analysis_stats: { malicious: Object.keys(malicious).length, suspicious: 0, harmless: 0, undetected: 60, ...stats },
		last_analysis_results: { Clean: { category: "undetected", result: null }, ...Object.fromEntries(Object.entries(malicious).map(([engine, result]) => [engine, { category: "malicious", result }])) },
	});
	const verdictOf = async (response: Response) => {
		const result = await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => response });
		return result.state === "known" ? result.verdict : result.state;
	};

	test("one engine alone is no proof: TotalAV's own installer had one hit out of 70 (2026-12-20)", async () => {
		expect(await verdictOf(analysis({ CrowdStrike: "win/grayware_confidence_60% (D)" }))).toBe("suspicious");
		expect(await verdictOf(analysis({ Rising: "Stealer.Agent/JS!1.14DC2 (CLASSIC)" }))).toBe("suspicious");
		expect(await verdictOf(report({ last_analysis_stats: { malicious: 1, suspicious: 3 } }))).toBe("suspicious");
		expect(await verdictOf(analysis({ Rising: "Stealer.Agent/JS", Lionic: "Trojan.Script.Agent.4!c" }))).toBe("malicious");
	});

	test.each(["win/grayware_confidence_60% (D)", "PUA:Win32/Presenoker", "PUP.Optional.TotalAV", "not-a-virus:HEUR:AdWare.Win32.Agent", "Riskware.Win32.Generic", "Program:Win32/Unwanted", "Potentially Unwanted Application"])("software an engine only finds unwanted is not malware: %s", async (name) => {
		expect(await verdictOf(analysis({ A: name, B: name, C: name }))).toBe("suspicious");
		expect(await verdictOf(analysis({ A: name, B: "Trojan.Agent" }))).toBe("suspicious");
		expect(await verdictOf(analysis({ A: name, B: "Trojan.Agent", C: "JS/Stealer.A" }))).toBe("malicious");
	});

	test("a detection without a name counts, and a name that only contains such letters is malware", async () => {
		expect(await verdictOf(analysis({ A: "", B: "Trojan.Pupa.Stealer" }))).toBe("malicious");
		expect(await verdictOf(analysis({ A: "Trojan.Puaf", B: "Backdoor.Spup" }))).toBe("malicious");
	});

	test("a clean analysis is a known benign verdict", async () => {
		expect(await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => report({ last_analysis_stats: { malicious: 0, suspicious: 0, harmless: 70, undetected: 10 } }) }))
			.toEqual({ provider: "virustotal", state: "known", verdict: "benign" });
	});

	test("a report for a different hash is never accepted as this file's verdict", async () => {
		const result = await lookupVirusTotal({
			sha256,
			apiKey: "k",
			fetch: async () => Response.json({ data: { id: "b".repeat(64), attributes: { sha256: "b".repeat(64), last_analysis_stats: { malicious: 0, suspicious: 0 } } } }),
		});
		expect(result).toEqual({ provider: "virustotal", state: "unavailable", reason: "report does not match the queried hash" });
	});

	test("a 200 without analysis statistics is unavailable, not benign", async () => {
		const result = await lookupVirusTotal({ sha256, apiKey: "k", fetch: async () => report({}) });
		expect(result).toEqual({ provider: "virustotal", state: "unavailable", reason: "report has no analysis statistics" });
	});

	test("an invalid hash is never sent", async () => {
		let calls = 0;
		expect(await lookupVirusTotal({ sha256: "not-a-hash", apiKey: "k", fetch: async () => { calls++; return new Response("{}"); } }))
			.toMatchObject({ state: "unavailable" });
		expect(calls).toBe(0);
	});
});

describe("VirusTotal rescan", () => {
	test("POSTs /files/{sha256}/analyse and returns the new analysis id", async () => {
		let url = "";
		let method = "";
		let headers: Record<string, string> = {};
		const result = await rescanVirusTotal({
			sha256,
			apiKey: " vt-key ",
			fetch: async (input, init) => {
				url = String(input);
				method = init?.method ?? "";
				headers = init?.headers as Record<string, string>;
				return Response.json({ data: { type: "analysis", id: "rescan-123" } });
			},
		});
		expect(url).toBe(`https://www.virustotal.com/api/v3/files/${sha256}/analyse`);
		expect(method).toBe("POST");
		expect(headers["x-apikey"]).toBe("vt-key");
		expect(headers["user-agent"]).toBe(serviceUserAgent);
		expect(result).toEqual({ state: "submitted", analysisId: "rescan-123" });
	});

	test("handles missing key, invalid hash, HTTP errors, malformed bodies, and transport errors", async () => {
		let calls = 0;
		expect(await rescanVirusTotal({ sha256, apiKey: undefined, fetch: async () => { calls++; return new Response("{}"); } }))
			.toEqual({ state: "not_configured" });
		expect(await rescanVirusTotal({ sha256: "bad", apiKey: "k", fetch: async () => { calls++; return new Response("{}"); } }))
			.toEqual({ state: "failed", reason: "invalid SHA-256" });
		expect(calls).toBe(0);
		expect(await rescanVirusTotal({ sha256, apiKey: "k", fetch: async () => new Response("{}", { status: 429 }) }))
			.toEqual({ state: "failed", reason: "HTTP 429" });
		expect(await rescanVirusTotal({ sha256, apiKey: "k", fetch: async () => Response.json({ data: {} }) }))
			.toEqual({ state: "failed", reason: "response is not an analysis object" });
		expect(await rescanVirusTotal({ sha256, apiKey: "k", fetch: async () => { throw new TypeError("network"); } }))
			.toEqual({ state: "failed", reason: "transport failure" });
	});
});

describe("VirusTotal URL lookup and submission", () => {
	const targetUrl = "https://multitools.to/downloads/Shaders.zip";
	const urlId = virusTotalUrlId(targetUrl);

	test("encodes URLs as unpadded base64url", () => {
		expect(urlId).not.toContain("=");
		expect(Buffer.from(urlId, "base64url").toString("utf8")).toBe(targetUrl);
	});

	test("requires at least 2 malicious engines for a malicious URL verdict; 1 engine is suspicious", async () => {
		let requestedUrl = "";
		const malicious = await lookupVirusTotalUrl({
			url: targetUrl,
			apiKey: "k",
			fetch: async (input) => {
				requestedUrl = String(input);
				return Response.json({ data: { id: urlId, attributes: { last_analysis_stats: { malicious: 2, suspicious: 0, harmless: 70 } } } });
			},
		});
		expect(requestedUrl).toBe(`https://www.virustotal.com/api/v3/urls/${urlId}`);
		expect(malicious).toEqual({
			provider: "virustotal_url",
			state: "known",
			verdict: "malicious",
			analysisId: urlId,
			maliciousCount: 2,
			suspiciousCount: 0,
		});

		const singleHit = await lookupVirusTotalUrl({
			url: targetUrl,
			apiKey: "k",
			fetch: async () => Response.json({ data: { id: urlId, attributes: { last_analysis_stats: { malicious: 1, suspicious: 0 } } } }),
		});
		expect(singleHit).toMatchObject({ provider: "virustotal_url", state: "known", verdict: "suspicious", maliciousCount: 1 });

		const suspiciousOnly = await lookupVirusTotalUrl({
			url: targetUrl,
			apiKey: "k",
			fetch: async () => Response.json({ data: { id: urlId, attributes: { last_analysis_stats: { malicious: 0, suspicious: 1 } } } }),
		});
		expect(suspiciousOnly).toMatchObject({ provider: "virustotal_url", state: "known", verdict: "suspicious", suspiciousCount: 1 });

		const clean = await lookupVirusTotalUrl({
			url: targetUrl,
			apiKey: "k",
			fetch: async () => Response.json({ data: { id: urlId, attributes: { last_analysis_stats: { malicious: 0, suspicious: 0 } } } }),
		});
		expect(clean).toMatchObject({ provider: "virustotal_url", state: "known", verdict: "benign" });
	});

	test("distinguishes NotFoundError 404 from generic errors and invalid URLs", async () => {
		expect(await lookupVirusTotalUrl({
			url: targetUrl,
			apiKey: "k",
			fetch: async () => Response.json({ error: { code: "NotFoundError" } }, { status: 404 }),
		})).toEqual({ provider: "virustotal_url", state: "not_found" });
		expect(await lookupVirusTotalUrl({
			url: targetUrl,
			apiKey: "k",
			fetch: async () => new Response("gateway", { status: 404 }),
		})).toEqual({ provider: "virustotal_url", state: "unavailable", reason: "unexpected 404" });
		expect(await lookupVirusTotalUrl({ url: "ftp://example.com/a.zip", apiKey: "k" }))
			.toEqual({ provider: "virustotal_url", state: "unavailable", reason: "invalid URL" });
		expect(await lookupVirusTotalUrl({ url: targetUrl, apiKey: undefined }))
			.toEqual({ provider: "virustotal_url", state: "not_configured" });
	});

	test("submitVirusTotalUrl POSTs form-encoded URL and returns analysisId and urlId", async () => {
		let method = "";
		let contentType = "";
		let bodyText = "";
		const result = await submitVirusTotalUrl({
			url: targetUrl,
			apiKey: "vt-key",
			fetch: async (_input, init) => {
				method = init?.method ?? "";
				contentType = (init?.headers as Record<string, string>)["content-type"] ?? "";
				bodyText = String(init?.body ?? "");
				return Response.json({ data: { type: "analysis", id: "u-analysis-1" } });
			},
		});
		expect(method).toBe("POST");
		expect(contentType).toBe("application/x-www-form-urlencoded");
		expect(bodyText).toBe(new URLSearchParams({ url: targetUrl }).toString());
		expect(result).toEqual({ state: "submitted", analysisId: "u-analysis-1", urlId });
		expect(await submitVirusTotalUrl({ url: targetUrl, apiKey: undefined })).toEqual({ state: "not_configured" });
	});
});
