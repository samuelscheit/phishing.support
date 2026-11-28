import { describe, expect, test } from "bun:test";

import { serviceUserAgent } from "../../network/service_identity";
import { lookupTriage, lookupTriageSample, TRIAGE_DIRECT_UPLOAD_LIMIT_BYTES, uploadToTriage } from "./triage";

const SHA = "a".repeat(64);

describe("Hatching Triage (tria.ge) hash lookup", () => {
	test("missing key is not_configured and makes no network request", async () => {
		let calls = 0;
		const result = await lookupTriage({ sha256: SHA, apiKey: undefined, fetch: async () => { calls++; return new Response("{}"); } });
		expect(result).toEqual({ provider: "triage", state: "not_configured" });
		expect(calls).toBe(0);
	});

	test("empty search results return not_found", async () => {
		let captured: { url: string; headers: Record<string, string> } | undefined;
		const result = await lookupTriage({
			sha256: SHA,
			apiKey: " triage-key ",
			fetch: async (url, init) => {
				captured = { url: String(url), headers: init?.headers as Record<string, string> };
				return Response.json({ data: [] });
			},
		});
		expect(result).toEqual({ provider: "triage", state: "not_found" });
		expect(captured?.url).toBe(`https://tria.ge/api/v0/search?query=sha256%3A${SHA}`);
		expect(captured?.headers.authorization).toBe("Bearer triage-key");
		expect(captured?.headers["user-agent"]).toBe(serviceUserAgent);
	});

	test("fetches sample overview when search result is reported without inline score", async () => {
		const calls: string[] = [];
		const result = await lookupTriage({
			sha256: SHA,
			apiKey: "k",
			fetch: async (url) => {
				const target = String(url);
				calls.push(target);
				if (target.includes("/search?")) return Response.json({ data: [{ id: "261128-abc123", status: "reported" }] });
				return Response.json({ sample: { id: "261128-abc123", sha256: SHA }, analysis: { score: 9 } });
			},
		});
		expect(result).toEqual({ provider: "triage", state: "known", verdict: "malicious" });
		expect(calls).toEqual([
			`https://tria.ge/api/v0/search?query=sha256%3A${SHA}`,
			"https://tria.ge/api/v0/samples/261128-abc123/overview.json",
		]);
	});

	test("maps scores to malicious (>=7), suspicious (4..6), and benign (<4)", async () => {
		const check = (score: number) => lookupTriageSample({
			sha256: SHA,
			sampleId: "261128-s1",
			apiKey: "k",
			fetch: async () => Response.json({ sample: { sha256: SHA }, analysis: { score } }),
		});
		expect(await check(8)).toEqual({ provider: "triage", state: "known", verdict: "malicious" });
		expect(await check(5)).toEqual({ provider: "triage", state: "known", verdict: "suspicious" });
		expect(await check(1)).toEqual({ provider: "triage", state: "known", verdict: "benign" });
	});

	test("pending analysis, hash mismatch, HTTP errors, and transport failures return unavailable", async () => {
		expect(await lookupTriage({ sha256: SHA, apiKey: "k", fetch: async () => Response.json({ data: [{ id: "261128-pending", status: "running" }] }) }))
			.toEqual({ provider: "triage", state: "unavailable", reason: "analysis pending" });
		expect(await lookupTriageSample({ sha256: SHA, sampleId: "261128-s1", apiKey: "k", fetch: async () => Response.json({ sample: { sha256: "b".repeat(64) }, analysis: { score: 10 } }) }))
			.toEqual({ provider: "triage", state: "unavailable", reason: "report does not match the queried hash" });
		expect(await lookupTriageSample({ sha256: SHA, sampleId: "261128-s1", apiKey: "k", fetch: async () => new Response("not ready", { status: 404 }) }))
			.toEqual({ provider: "triage", state: "unavailable", reason: "analysis pending" });
		expect(await lookupTriage({ sha256: SHA, apiKey: "k", fetch: async () => new Response("err", { status: 503 }) }))
			.toEqual({ provider: "triage", state: "unavailable", reason: "HTTP 503" });
		expect(await lookupTriage({ sha256: SHA, apiKey: "k", fetch: async () => { throw new TypeError("network"); } }))
			.toEqual({ provider: "triage", state: "unavailable", reason: "transport failure" });
	});
});

describe("Hatching Triage (tria.ge) file upload", () => {
	test("submits multipart file with _json metadata and returns sample id", async () => {
		let capturedForm: FormData | undefined;
		let capturedAuth: string | undefined;
		const result = await uploadToTriage({
			bytes: Buffer.from("payload-bytes"),
			apiKey: " key-9 ",
			fileName: "deadbeef.bin",
			fetch: async (_url, init) => {
				capturedForm = init?.body as FormData;
				capturedAuth = (init?.headers as Record<string, string>)?.authorization;
				return Response.json({ id: "261128-sample1" });
			},
		});
		expect(result).toEqual({ state: "submitted", analysisId: "261128-sample1" });
		expect(capturedAuth).toBe("Bearer key-9");
		expect(capturedForm?.get("_json")).toBe('{"kind":"file"}');
		expect((capturedForm?.get("file") as File | null)?.name).toBe("deadbeef.bin");
	});

	test("missing key and oversize files are not_attempted without network calls", async () => {
		let calls = 0;
		const noopFetch = async () => { calls++; return Response.json({ id: "x" }); };
		expect(await uploadToTriage({ bytes: Buffer.from("x"), apiKey: undefined, fileName: "a.bin", fetch: noopFetch }))
			.toEqual({ state: "not_attempted", reason: "not_configured" });
		const big = { byteLength: TRIAGE_DIRECT_UPLOAD_LIMIT_BYTES + 1 } as Buffer;
		expect(await uploadToTriage({ bytes: big, apiKey: "k", fileName: "a.bin", fetch: noopFetch }))
			.toEqual({ state: "not_attempted", reason: "too_large" });
		expect(calls).toBe(0);
	});
});
