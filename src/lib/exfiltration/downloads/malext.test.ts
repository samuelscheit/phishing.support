import { afterEach, describe, expect, test } from "bun:test";

import {
	loadMalExtIndex,
	lookupMalExt,
	malExtLookupUrl,
	malExtVerdictForReason,
	parseMalExtCsv,
	resetMalExtIndex,
	toMalExtMatch,
} from "./malext";

const SAMPLE_CSV = [
	"\uFEFFextension_id,name,reason,source,insert_date_fmt,blocklist,store,version,sha256",
	"hipkdjjjghdehndcaogbgfghkilnjcpm,\"Roblox Cursors - Change Mouse Cursor, Compatible with BTRoblox\",Malware,Store Monitoring,2026-11-28,false,Google Chrome,1.0.12,9b34043da2322862441690191289f5423feac6836d9a7b8bee8df52021663a19",
	"mckdhkmfoljjhglpeohgdfkmcmgmjpei,RoVision,Bundling Unwanted Software,Store Monitoring,2026-12-08,false,Google Chrome,2.1.9,7a4f39fbdebd739fee4482fc26f23db91658b6de1a2cc2690e489eab4f2d24b5",
	"hbkabpokafbfdcfonbnbhmkdnfamgppj,Rosync Roblox Improved,Policy Violation,Store Monitoring,2026-08-08,false,Google Chrome,,ef779116a787989f763001a8607db1d83df0324611ac56adc06f791d748d25ef",
	"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,Spy Ext,Spyware,https://malext.io/reports/Spy/,2026-12-01,true,Microsoft Edge,3.0.0,1111111111111111111111111111111111111111111111111111111111111111",
	"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb,Dual Entry,Policy Violation,Store Monitoring,2026-10-01,false,Google Chrome,1.0.0,2222222222222222222222222222222222222222222222222222222222222222",
	"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb,Dual Entry,Malware,MalExt Analysis,2026-12-01,true,Google Chrome,1.0.1,3333333333333333333333333333333333333333333333333333333333333333",
].join("\r\n");

afterEach(() => {
	resetMalExtIndex();
});

describe("MalExt Sentry tiered verdict mapping", () => {
	test("maps Malware and Spyware to malicious, Adware/PUP/Search Hijacking/Bundling/Suspicious to suspicious, and Policy Violation/Unknown to informational only", () => {
		expect(malExtVerdictForReason("Malware")).toBe("malicious");
		expect(malExtVerdictForReason("Spyware")).toBe("malicious");
		expect(malExtVerdictForReason("Adware")).toBe("suspicious");
		expect(malExtVerdictForReason("Search Hijacking")).toBe("suspicious");
		expect(malExtVerdictForReason("Bundling Unwanted Software")).toBe("suspicious");
		expect(malExtVerdictForReason("Potentially Unwanted Software")).toBe("suspicious");
		expect(malExtVerdictForReason("In store but Suspicious")).toBe("suspicious");
		expect(malExtVerdictForReason("Policy Violation")).toBeUndefined();
		expect(malExtVerdictForReason("Removal reason Unknown")).toBeUndefined();
		expect(malExtVerdictForReason("In store but not whitelisted")).toBeUndefined();
		expect(malExtVerdictForReason("Critical Vulnerability")).toBeUndefined();
	});
});

describe("MalExt CSV parsing and lookups", () => {
	test("parses BOM, quoted commas, and indexes by both extension ID and SHA-256", async () => {
		const index = parseMalExtCsv(SAMPLE_CSV);
		expect(index.totalIndicators).toBe(6);

		const byId = await lookupMalExt({ extensionId: "hipkdjjjghdehndcaogbgfghkilnjcpm", loadIndex: async () => index });
		expect(byId).toMatchObject({
			provider: "malext",
			state: "known",
			verdict: "malicious",
			referenceUrl: malExtLookupUrl("hipkdjjjghdehndcaogbgfghkilnjcpm"),
			indicator: {
				name: "Roblox Cursors - Change Mouse Cursor, Compatible with BTRoblox",
				reason: "Malware",
				store: "Google Chrome",
			},
		});

		const bySha = await lookupMalExt({ sha256: "7a4f39fbdebd739fee4482fc26f23db91658b6de1a2cc2690e489eab4f2d24b5", loadIndex: async () => index });
		expect(bySha).toMatchObject({
			provider: "malext",
			state: "known",
			verdict: "suspicious",
			indicator: {
				extensionId: "mckdhkmfoljjhglpeohgdfkmcmgmjpei",
				name: "RoVision",
				reason: "Bundling Unwanted Software",
			},
		});
	});

	test("returns informationalIndicator (not a known verdict) for Policy Violation entries", async () => {
		const index = parseMalExtCsv(SAMPLE_CSV);
		const result = await lookupMalExt({ extensionId: "hbkabpokafbfdcfonbnbhmkdnfamgppj", loadIndex: async () => index });
		expect(result.state).toBe("not_found");
		if (result.state === "not_found") {
			expect(result.informationalIndicator?.name).toBe("Rosync Roblox Improved");
			expect(result.informationalIndicator?.reason).toBe("Policy Violation");
			expect(toMalExtMatch(result.informationalIndicator!).verdict).toBeUndefined();
		}
	});

	test("prefers higher severity when an extension has multiple entries", async () => {
		const index = parseMalExtCsv(SAMPLE_CSV);
		const result = await lookupMalExt({ extensionId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", loadIndex: async () => index });
		expect(result).toMatchObject({
			provider: "malext",
			state: "known",
			verdict: "malicious",
			indicator: { reason: "Malware", blocklist: true },
		});
	});

	test("caches the downloaded CSV for TTL and falls back to last known good index if refresh fails", async () => {
		let calls = 0;
		let now = 1_000;
		const mockFetch = (async () => {
			calls++;
			if (calls === 1) return new Response(SAMPLE_CSV, { status: 200, headers: { "content-type": "text/csv" } });
			return new Response("upstream down", { status: 503 });
		}) as unknown as typeof fetch;

		const first = await loadMalExtIndex({ fetch: mockFetch, now: () => now });
		expect(first.totalIndicators).toBe(6);
		expect(calls).toBe(1);

		// Within 6h TTL: cached, no new fetch.
		now += 60_000;
		const second = await loadMalExtIndex({ fetch: mockFetch, now: () => now });
		expect(second).toBe(first);
		expect(calls).toBe(1);

		// Past 6h TTL and refresh fails: returns stale last-known-good index instead of failing lookups.
		now += 7 * 60 * 60 * 1000;
		const stale = await loadMalExtIndex({ fetch: mockFetch, now: () => now });
		expect(stale).toBe(first);
		expect(calls).toBeGreaterThan(1);
	});

	test("returns unavailable when initial feed download fails and no cached index exists", async () => {
		const failFetch = (async () => new Response("error", { status: 500 })) as unknown as typeof fetch;
		const result = await lookupMalExt({ extensionId: "hipkdjjjghdehndcaogbgfghkilnjcpm", fetch: failFetch });
		expect(result.state).toBe("unavailable");
	});
});
