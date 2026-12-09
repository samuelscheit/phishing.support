import { describe, expect, test } from "bun:test";
import { serviceUserAgent } from "../../network/service_identity";

import { decideDownloadAction, type LookupResult } from "./policy";
import { lookupMalwareBazaar, MALWAREBAZAAR_DIRECT_UPLOAD_LIMIT_BYTES, sanitizeAbuseChTags, uploadToMalwareBazaar } from "./malwarebazaar";

const notFound: LookupResult = { provider: "malwarebazaar", state: "not_found" };
const unconfigured: LookupResult = { provider: "virustotal", state: "not_configured" };
const permitted = new Set(["malwarebazaar" as const]);

describe("download policy: known verdicts short-circuit", () => {
	test("a known malicious verdict is recorded and nothing is uploaded", () => {
		const action = decideDownloadAction({
			lookups: [{ provider: "malwarebazaar", state: "known", verdict: "malicious" }],
			uploadPermitted: permitted,
		});
		expect(action).toEqual({ action: "record_known_verdict", verdict: "malicious", provider: "malwarebazaar" });
	});

	test("a known verdict wins even when another provider is unavailable", () => {
		const action = decideDownloadAction({
			lookups: [
				{ provider: "virustotal", state: "unavailable", reason: "HTTP 503" },
				{ provider: "malwarebazaar", state: "known", verdict: "suspicious" },
			],
			uploadPermitted: permitted,
		});
		expect(action).toMatchObject({ action: "record_known_verdict", verdict: "suspicious" });
	});

	test("a benign 0-detection verdict on VirusTotal does not block uploading an unsigned file to another permitted provider like triage", () => {
		const action = decideDownloadAction({
			lookups: [
				{ provider: "virustotal", state: "known", verdict: "benign" },
				{ provider: "triage", state: "not_found" },
			],
			uploadPermitted: new Set(["virustotal" as const, "triage" as const]),
			signature: "not_signed",
		});
		expect(action).toEqual({ action: "upload", providers: ["triage"] });
	});

	test("a benign verdict falls back to record_known_verdict when no other permitted provider can receive an upload", () => {
		const signed = decideDownloadAction({
			lookups: [
				{ provider: "virustotal", state: "known", verdict: "benign" },
				{ provider: "triage", state: "not_found" },
			],
			uploadPermitted: new Set(["triage" as const]),
			signature: "signed_binary",
		});
		expect(signed).toEqual({ action: "record_known_verdict", verdict: "benign", provider: "virustotal" });

		const otherUnavailable = decideDownloadAction({
			lookups: [
				{ provider: "virustotal", state: "known", verdict: "benign" },
				{ provider: "triage", state: "unavailable", reason: "HTTP 503" },
			],
			uploadPermitted: new Set(["triage" as const]),
			signature: "not_signed",
		});
		expect(otherUnavailable).toEqual({ action: "record_known_verdict", verdict: "benign", provider: "virustotal" });
	});
});

describe("download policy: uploads are gated", () => {
	test("uploads only when a malware basis and every configured provider reported not_found", () => {
		expect(decideDownloadAction({ lookups: [notFound, unconfigured], uploadPermitted: permitted, signature: "not_signed", corpusUploadAllowed: true }))
			.toEqual({ action: "upload", providers: ["malwarebazaar"] });
	});

	test("blocks MalwareBazaar corpus upload unless corpusUploadAllowed is true, while still uploading to neutral scanners", () => {
		const action = decideDownloadAction({
			lookups: [
				{ provider: "virustotal", state: "known", verdict: "benign" },
				{ provider: "triage", state: "not_found" },
				{ provider: "malwarebazaar", state: "not_found" },
			],
			uploadPermitted: new Set(["virustotal" as const, "triage" as const, "malwarebazaar" as const]),
			signature: "not_signed",
			corpusUploadAllowed: false,
		});
		expect(action).toEqual({ action: "upload", providers: ["triage"] });
	});

	test("a permitted provider that returned not_configured does not block uploads to other configured providers", () => {
		const action = decideDownloadAction({
			lookups: [
				{ provider: "virustotal", state: "known", verdict: "benign" },
				{ provider: "triage", state: "not_configured" },
				{ provider: "malwarebazaar", state: "not_found" },
			],
			uploadPermitted: new Set(["virustotal" as const, "triage" as const, "malwarebazaar" as const]),
			signature: "not_signed",
			corpusUploadAllowed: true,
		});
		expect(action).toEqual({ action: "upload", providers: ["malwarebazaar"] });
	});

	test("an unavailable lookup means unknown, and unknown never uploads", () => {
		const action = decideDownloadAction({
			lookups: [{ provider: "virustotal", state: "unavailable", reason: "timeout" }, notFound],
			uploadPermitted: permitted,
			corpusUploadAllowed: true,
		});
		expect(action).toEqual({ action: "skip", reason: "lookup_unavailable" });
	});

	test("a configured provider that has not answered not_found blocks the upload", () => {
		const action = decideDownloadAction({
			lookups: [{ provider: "virustotal", state: "not_configured" }, { provider: "malwarebazaar", state: "unavailable", reason: "x" }],
			uploadPermitted: permitted,
			corpusUploadAllowed: true,
		});
		expect(action).toEqual({ action: "skip", reason: "lookup_unavailable" });
	});

	test("no upload happens without an explicit operator permission", () => {
		expect(decideDownloadAction({ lookups: [notFound], uploadPermitted: new Set(), corpusUploadAllowed: true }))
			.toEqual({ action: "skip", reason: "no_upload_permitted" });
	});

	test("with no provider configured at all, the file is skipped cleanly and no key is required", () => {
		expect(decideDownloadAction({ lookups: [unconfigured], uploadPermitted: permitted, corpusUploadAllowed: true }))
			.toEqual({ action: "skip", reason: "no_provider_configured" });
	});

	test("the upload order is deterministic", () => {
		const action = decideDownloadAction({
			lookups: [notFound, { provider: "virustotal", state: "not_found" }],
			uploadPermitted: new Set(["virustotal" as const, "malwarebazaar" as const]),
			signature: "not_signed",
			corpusUploadAllowed: true,
		});
		expect(action).toEqual({ action: "upload", providers: ["malwarebazaar", "virustotal"] });
	});
});

describe("MalwareBazaar hash lookup", () => {
	const sha256 = "a".repeat(64);

	test("sends the documented get_info query with the Auth-Key header", async () => {
		let captured: { body: string; headers: Record<string, string> } | undefined;
		const result = await lookupMalwareBazaar({
			sha256,
			authKey: " key-123 ",
			fetch: async (_url, init) => {
				captured = { body: String(init?.body), headers: init?.headers as Record<string, string> };
				return Response.json({ query_status: "hash_not_found" });
			},
		});
		expect(result).toEqual({ provider: "malwarebazaar", state: "not_found" });
		expect(captured?.body).toBe(`query=get_info&hash=${sha256}`);
		expect(captured?.headers["Auth-Key"]).toBe("key-123");
		expect(captured?.headers["user-agent"]).toBe(serviceUserAgent);
	});

	test("a missing key is not_configured and makes no network request", async () => {
		let calls = 0;
		const result = await lookupMalwareBazaar({ sha256, authKey: undefined, fetch: async () => { calls++; return new Response("{}"); } });
		expect(result).toEqual({ provider: "malwarebazaar", state: "not_configured" });
		expect(calls).toBe(0);
	});

	test("an invalid hash is never sent to the provider", async () => {
		let calls = 0;
		const result = await lookupMalwareBazaar({ sha256: "not-a-hash", authKey: "k", fetch: async () => { calls++; return new Response("{}"); } });
		expect(result).toMatchObject({ state: "unavailable" });
		expect(calls).toBe(0);
	});

	test("a live get_info data array hit is a known malicious verdict only when it echoes the queried hash", async () => {
		const hit = await lookupMalwareBazaar({
			sha256,
			authKey: "k",
			fetch: async () => Response.json({ query_status: "ok", data: [{ sha256_hash: sha256.toUpperCase() }] }),
		});
		expect(hit).toEqual({ provider: "malwarebazaar", state: "known", verdict: "malicious" });
		const other = await lookupMalwareBazaar({
			sha256,
			authKey: "k",
			fetch: async () => Response.json({ query_status: "ok", data: [{ sha256_hash: "b".repeat(64) }] }),
		});
		expect(other.state).toBe("unavailable");
		const empty = await lookupMalwareBazaar({
			sha256,
			authKey: "k",
			fetch: async () => Response.json({ query_status: "ok", data: [] }),
		});
		expect(empty.state).toBe("unavailable");
	});

	test("every non-documented outcome is unavailable, never not_found", async () => {
		for (const response of [
			new Response("server error", { status: 500 }),
			Response.json({ query_status: "illegal_hash" }),
			Response.json({ query_status: "no_hash_provided" }),
			new Response("not json", { status: 200 }),
		]) {
			const result = await lookupMalwareBazaar({ sha256, authKey: "k", fetch: async () => response });
			expect(result.state).toBe("unavailable");
		}
	});

	test("a transport failure is unavailable, never a clean verdict", async () => {
		const result = await lookupMalwareBazaar({ sha256, authKey: "k", fetch: async () => { throw new TypeError("fetch failed"); } });
		expect(result).toEqual({ provider: "malwarebazaar", state: "unavailable", reason: "transport failure" });
	});
});

describe("MalwareBazaar sample upload", () => {
	const sha256 = "c".repeat(64);

	test("uploads multipart file and json_data metadata with Auth-Key and handles inserted and file_already_known", async () => {
		let capturedForm: FormData | undefined;
		let capturedHeaders: Record<string, string> | undefined;
		const inserted = await uploadToMalwareBazaar({
			bytes: Buffer.from("#!/bin/bash\ncurl bad"),
			sha256,
			authKey: " mb-key ",
			fileName: "cccccccccccccccc.sh",
			deliveryMethod: "web_download",
			tags: ["ClickFix", "sh", "clickfix", "bad/tag!"],
			comment: "ClickFix payload from https://macorax.com/",
			fetch: async (_url, init) => {
				capturedForm = init?.body as FormData;
				capturedHeaders = init?.headers as Record<string, string>;
				return Response.json({ query_status: "inserted" });
			},
		});
		expect(inserted).toEqual({ state: "submitted", analysisId: sha256, alreadyKnown: false });
		expect(capturedHeaders?.["Auth-Key"]).toBe("mb-key");
		expect((capturedForm?.get("file") as File | null)?.name).toBe("cccccccccccccccc.sh");
		expect(JSON.parse(String(capturedForm?.get("json_data")))).toEqual({
			anonymous: 0,
			delivery_method: "web_download",
			tags: ["ClickFix", "sh", "badtag"],
			context: { comment: "ClickFix payload from https://macorax.com/" },
		});

		const known = await uploadToMalwareBazaar({
			bytes: Buffer.from("x"),
			sha256,
			authKey: "mb-key",
			fileName: "cccccccccccccccc.sh",
			fetch: async () => Response.json({ query_status: "file_already_known" }),
		});
		expect(known).toEqual({ state: "submitted", analysisId: sha256, alreadyKnown: true });
	});

	test("fails closed on missing key, oversize file, API error, and transport failure", async () => {
		let calls = 0;
		const noop = async () => { calls++; return Response.json({ query_status: "inserted" }); };
		expect(await uploadToMalwareBazaar({ bytes: Buffer.from("x"), sha256, authKey: undefined, fileName: "a.sh", fetch: noop }))
			.toEqual({ state: "not_attempted", reason: "not_configured" });
		const big = { byteLength: MALWAREBAZAAR_DIRECT_UPLOAD_LIMIT_BYTES + 1 } as Buffer;
		expect(await uploadToMalwareBazaar({ bytes: big, sha256, authKey: "k", fileName: "a.sh", fetch: noop }))
			.toEqual({ state: "not_attempted", reason: "too_large" });
		expect(calls).toBe(0);

		expect(await uploadToMalwareBazaar({ bytes: Buffer.from("x"), sha256, authKey: "k", fileName: "a.sh", fetch: async () => Response.json({ query_status: "user_blacklisted" }) }))
			.toEqual({ state: "failed", reason: "user_blacklisted" });
		expect(await uploadToMalwareBazaar({ bytes: Buffer.from("x"), sha256, authKey: "k", fileName: "a.sh", fetch: async () => { throw new TypeError("net"); } }))
			.toEqual({ state: "failed", reason: "transport failure" });
		expect(sanitizeAbuseChTags(["ClickFix", "sh", "a/b$c", "   "])).toEqual(["ClickFix", "sh", "abc"]);
	});
});

describe("download policy: a permitted provider must be queried first", () => {
	test("never uploads to a permitted provider that was not part of the lookups", () => {
		// VirusTotal is permitted for upload, but no lookup for it ran: no verdict was sought.
		const action = decideDownloadAction({
			lookups: [notFound],
			uploadPermitted: new Set(["malwarebazaar" as const, "virustotal" as const]),
			corpusUploadAllowed: true,
		});
		expect(action).toEqual({ action: "skip", reason: "lookup_unavailable" });
	});

	test("uploads only to permitted providers that were themselves queried and returned not_found", () => {
		const action = decideDownloadAction({
			lookups: [{ provider: "virustotal", state: "not_found" }, notFound],
			uploadPermitted: new Set(["malwarebazaar" as const, "virustotal" as const]),
			signature: "not_signed",
			corpusUploadAllowed: true,
		});
		expect(action).toEqual({ action: "upload", providers: ["malwarebazaar", "virustotal"] });
	});
});

describe("download policy: the publisher-signature gate", () => {
	const clean = { lookups: [notFound], uploadPermitted: permitted, corpusUploadAllowed: true };

	test("an unsigned or unexpectedly signed file is eligible for upload", () => {
		for (const signature of ["not_signed"] as const) {
			expect(decideDownloadAction({ ...clean, signature })).toEqual({ action: "upload", providers: ["malwarebazaar"] });
		}
	});

	test("a file from a trusted signer is never uploaded", () => {
		expect(decideDownloadAction({ ...clean, signature: "signed_binary" })).toEqual({ action: "skip", reason: "signed_binary" });
	});

	test("an unverified signature state fails closed and never uploads", () => {
		expect(decideDownloadAction({ ...clean, signature: "unknown" })).toEqual({ action: "skip", reason: "signature_unverified" });
	});

	test("a missing signature state fails closed as well", () => {
		expect(decideDownloadAction({ ...clean })).toEqual({ action: "skip", reason: "signature_unverified" });
	});
});

describe("download policy: probe downloads may be uploaded", () => {
	const probe = { lookups: [notFound], uploadPermitted: permitted, corpusUploadAllowed: true };

	test("a probe download with no verdict from any queried provider is uploaded", () => {
		expect(decideDownloadAction({ ...probe, signature: "not_signed" })).toEqual({ action: "upload", providers: ["malwarebazaar"] });
	});

	test("a probe download that already has a known verdict is recorded, never uploaded", () => {
		expect(decideDownloadAction({ ...probe, lookups: [{ provider: "malwarebazaar", state: "known", verdict: "malicious" }], signature: "not_signed" }))
			.toMatchObject({ action: "record_known_verdict" });
	});

	test("a probe download whose provider lookup failed is never uploaded", () => {
		expect(decideDownloadAction({ ...probe, lookups: [{ provider: "malwarebazaar", state: "unavailable", reason: "HTTP 500" }], signature: "not_signed" }))
			.toEqual({ action: "skip", reason: "lookup_unavailable" });
	});

	test("a probe download that is a signed installer is not uploaded", () => {
		expect(decideDownloadAction({ ...probe, signature: "signed_binary" })).toEqual({ action: "skip", reason: "signed_binary" });
	});

	test("a MalExt Sentry malicious or suspicious verdict short-circuits uploads", () => {
		expect(decideDownloadAction({
			lookups: [
				{ provider: "virustotal", state: "not_found" },
				{ provider: "malext", state: "known", verdict: "malicious", analysisId: "hipkdjjjghdehndcaogbgfghkilnjcpm" },
			],
			uploadPermitted: new Set(["virustotal" as const]),
			signature: "not_signed",
		})).toEqual({ action: "record_known_verdict", verdict: "malicious", provider: "malext" });
	});

	test("a transient MalExt feed outage does not block uploading an unknown sample to configured scanners", () => {
		expect(decideDownloadAction({
			lookups: [
				{ provider: "virustotal", state: "not_found" },
				{ provider: "malext", state: "unavailable", reason: "HTTP 503" },
			],
			uploadPermitted: new Set(["virustotal" as const]),
			signature: "not_signed",
		})).toEqual({ action: "upload", providers: ["virustotal"] });
	});
});
