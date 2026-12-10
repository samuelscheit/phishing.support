import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, test } from "bun:test";

import {
	createCgaRegistryVerifier,
	createDiskRegistryCache,
	createMemoryRegistryCache,
	createUkgcRegistryVerifier,
	extractPdfText,
	parseCgaRegistryText,
	parseCsv,
	parseCsvRecords,
	UKGC_BUSINESSES_CSV_URL,
	UKGC_DOMAINS_CSV_URL,
	verifyLicenseClaims,
} from "./index";

const UKGC_DOMAINS_SAMPLE = [
	"\uFEFFAccount Number,Domain Name,Status",
	'55148,"www.bet365.com",Active',
	'39576,"williamhill.com",Active',
	'39576,"vegas.williamhill.com",Active',
].join("\r\n");

const UKGC_BUSINESSES_SAMPLE = [
	"Account Number,Account Name,Status",
	'55148,"Hillside (UK Gaming) ENC, Limited",Active',
	'39576,"WHG (International) Limited",Active',
	'41115,"Acme ""Prime"" Gaming Ltd",Active',
].join("\r\n");

function buildMinimalFlatePdf(lines: readonly string[]): Uint8Array<ArrayBuffer> {
	const contentStream = [
		"BT",
		...lines.map((line) => `(${line.replace(/[()\\]/g, "\\$&")}) Tj`),
		"ET",
	].join("\n");
	const compressed = zlib.deflateSync(Buffer.from(contentStream, "latin1"));
	const combined = Buffer.concat([
		Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length " + compressed.length + " /Filter /FlateDecode >>\nstream\n", "latin1"),
		compressed,
		Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
	]);
	const copy = new Uint8Array(new ArrayBuffer(combined.byteLength));
	copy.set(combined);
	return copy;
}

describe("parseCsv / parseCsvRecords", () => {
	test("handles BOM, quoted commas, escaped quotes, and embedded newlines", () => {
		const raw = '\uFEFFName,Note\r\n"Bet365, Ltd","Line 1\n""Quoted"" Line 2"\r\nPlain,Simple\r\n';
		expect(parseCsv(raw)).toEqual([
			["Name", "Note"],
			["Bet365, Ltd", 'Line 1\n"Quoted" Line 2'],
			["Plain", "Simple"],
		]);
		expect(parseCsvRecords(raw)).toEqual([
			{ Name: "Bet365, Ltd", Note: 'Line 1\n"Quoted" Line 2' },
			{ Name: "Plain", Note: "Simple" },
		]);
	});
});

describe("UkgcRegistryVerifier", () => {
	test("emits high-confidence findings when site explicitly claims UKGC license and is unlisted", async () => {
		let fetchCount = 0;
		const mockFetch = async (url: string | URL): Promise<Response> => {
			fetchCount += 1;
			const href = String(url);
			if (href === UKGC_DOMAINS_CSV_URL) return new Response(UKGC_DOMAINS_SAMPLE, { status: 200 });
			if (href === UKGC_BUSINESSES_CSV_URL) return new Response(UKGC_BUSINESSES_SAMPLE, { status: 200 });
			return new Response("Not Found", { status: 404 });
		};

		const verifier = createUkgcRegistryVerifier({
			cache: createMemoryRegistryCache(),
			fetch: mockFetch,
		});

		const result = await verifyLicenseClaims(
			{
				targetDomain: "whalewins.site",
				claimedEntities: [{ name: "Better World N.V.", registrationNumber: "132488" }],
				claimedRegulators: [
					{
						regulator: "UK Gambling Commission",
						licenseNumber: "99999",
						claimKind: "licensed",
						sourceUrl: "https://whalewins.site/terms",
					},
				],
			},
			{ verifiers: [verifier], now: () => new Date("2026-04-10T12:00:00.000Z") },
		);

		expect(fetchCount).toBe(2);
		expect(result.impersonationConfirmed).toBe(true);
		expect(result.findings.map((f) => [f.kind, f.confidence])).toEqual([
			["registry_domain_not_listed", "high"],
			["registry_entity_not_listed", "high"],
		]);
	});

	test("emits only medium-confidence findings for vague UKGC standards claims (does not confirm impersonation)", async () => {
		const mockFetch = async (url: string | URL): Promise<Response> => {
			const href = String(url);
			if (href === UKGC_DOMAINS_CSV_URL) return new Response(UKGC_DOMAINS_SAMPLE, { status: 200 });
			if (href === UKGC_BUSINESSES_CSV_URL) return new Response(UKGC_BUSINESSES_SAMPLE, { status: 200 });
			return new Response("Not Found", { status: 404 });
		};

		const verifier = createUkgcRegistryVerifier({
			cache: createMemoryRegistryCache(),
			fetch: mockFetch,
		});

		const result = await verifyLicenseClaims(
			{
				targetDomain: "whalewins.site",
				claimedEntities: [{ name: "Better World N.V." }],
				claimedRegulators: [
					{
						regulator: "UKGC Standards",
						claimKind: "standards",
						sourceUrl: "https://whalewins.site/terms",
					},
				],
			},
			{ verifiers: [verifier], now: () => new Date("2026-04-10T12:00:00.000Z") },
		);

		expect(result.impersonationConfirmed).toBe(false);
		expect(result.findings).toHaveLength(2);
		expect(result.findings.every((f) => f.confidence === "medium")).toBe(true);
	});

	test("accepts listed UKGC domain (including subdomains of registrable domain) with zero findings", async () => {
		const mockFetch = async (url: string | URL): Promise<Response> => {
			const href = String(url);
			if (href === UKGC_DOMAINS_CSV_URL) return new Response(UKGC_DOMAINS_SAMPLE, { status: 200 });
			if (href === UKGC_BUSINESSES_CSV_URL) return new Response(UKGC_BUSINESSES_SAMPLE, { status: 200 });
			return new Response("Not Found", { status: 404 });
		};

		const verifier = createUkgcRegistryVerifier({
			cache: createMemoryRegistryCache(),
			fetch: mockFetch,
		});

		const result = await verifyLicenseClaims(
			{
				targetDomain: "casino.bet365.com",
				claimedEntities: [{ name: "Hillside (UK Gaming) ENC, Limited" }],
				claimedRegulators: [{ regulator: "UKGC", claimKind: "licensed" }],
			},
			{ verifiers: [verifier], now: () => new Date("2026-04-10T12:00:00.000Z") },
		);

		expect(result.impersonationConfirmed).toBe(false);
		expect(result.findings).toEqual([]);
	});

	test("honors disk cache TTL and re-fetches only after expiration", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nv-ukgc-cache-"));
		try {
			let fetchCalls = 0;
			const mockFetch = async (url: string | URL): Promise<Response> => {
				fetchCalls += 1;
				const href = String(url);
				if (href === UKGC_DOMAINS_CSV_URL) return new Response(UKGC_DOMAINS_SAMPLE, { status: 200 });
				if (href === UKGC_BUSINESSES_CSV_URL) return new Response(UKGC_BUSINESSES_SAMPLE, { status: 200 });
				return new Response("Not Found", { status: 404 });
			};

			const verifier = createUkgcRegistryVerifier({
				cache: createDiskRegistryCache(tmpDir),
				cacheTtlMs: 60_000,
				fetch: mockFetch,
			});

			const input = {
				targetDomain: "whalewins.site",
				claimedEntities: [],
				claimedRegulators: [{ regulator: "UKGC", claimKind: "licensed" as const }],
			};

			const t0 = 1_700_000_000_000;
			await verifyLicenseClaims(input, { verifiers: [verifier], now: () => new Date(t0) });
			expect(fetchCalls).toBe(2);

			// Within TTL: served from disk cache.
			await verifyLicenseClaims(input, { verifiers: [verifier], now: () => new Date(t0 + 30_000) });
			expect(fetchCalls).toBe(2);

			// Past TTL: re-fetched.
			await verifyLicenseClaims(input, { verifiers: [verifier], now: () => new Date(t0 + 61_000) });
			expect(fetchCalls).toBe(4);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("degrades gracefully on network errors or non-200 responses", async () => {
		const failingFetch = async (): Promise<Response> => {
			throw new Error("ECONNRESET");
		};

		const verifier = createUkgcRegistryVerifier({
			cache: createMemoryRegistryCache(),
			fetch: failingFetch,
		});

		const result = await verifyLicenseClaims(
			{
				targetDomain: "whalewins.site",
				claimedEntities: [{ name: "Better World N.V." }],
				claimedRegulators: [{ regulator: "UKGC", claimKind: "licensed" }],
			},
			{ verifiers: [verifier], now: () => new Date("2026-04-10T12:00:00.000Z") },
		);

		expect(result.impersonationConfirmed).toBe(false);
		expect(result.findings).toEqual([]);
	});
});

describe("CgaRegistryVerifier & PDF extraction", () => {
	test("extracts text from a FlateDecode PDF and parses CGA OGL entries", () => {
		const pdfBytes = buildMinimalFlatePdf([
			"Better World N.V. 132488 OGL/2024/836/0401",
			"Another Gaming B.V. 155001 OGL/2024/100/0002 legitsite.com",
		]);
		const extracted = extractPdfText(pdfBytes);
		const entries = parseCgaRegistryText(extracted);

		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			licenseNumber: "OGL/2024/836/0401",
			companyName: "Better World N.V.",
			registrationNumber: "132488",
		});
		expect(entries[1]).toMatchObject({
			licenseNumber: "OGL/2024/100/0002",
			companyName: "Another Gaming B.V.",
			registrationNumber: "155001",
			domains: ["legitsite.com"],
		});
	});

	test("discovers PDF URL from registry page, confirms Better World N.V., and flags fabricated OGL numbers", async () => {
		const pdfUrl = "https://gamingcontrol.spin-cdn.com/media/license_registry/2026_04_01_ogl_registry.pdf";
		const pdfBytes = buildMinimalFlatePdf(["Better World N.V. 132488 OGL/2024/836/0401"]);

		const mockFetch = async (url: string | URL): Promise<Response> => {
			const href = String(url);
			if (href.includes("license-registry")) {
				return new Response(`<a href="${pdfUrl}">Download Registry PDF</a>`, { status: 200 });
			}
			if (href === pdfUrl) {
				return new Response(pdfBytes, { status: 200, headers: { "content-type": "application/pdf" } });
			}
			return new Response("Not Found", { status: 404 });
		};

		const verifier = createCgaRegistryVerifier({
			cache: createMemoryRegistryCache(),
			fetch: mockFetch,
		});

		// Valid licensee & license number -> no false positive from CGA verifier.
		const validRes = await verifyLicenseClaims(
			{
				targetDomain: "whalewins.site",
				claimedEntities: [{ name: "Better World N.V.", registrationNumber: "132488" }],
				claimedRegulators: [
					{
						regulator: "Curaçao Gaming Authority",
						licenseNumber: "OGL/2024/836/0401",
						claimKind: "licensed",
					},
				],
			},
			{ verifiers: [verifier], now: () => new Date("2026-04-10T12:00:00.000Z") },
		);
		expect(validRes.impersonationConfirmed).toBe(false);
		expect(validRes.findings).toEqual([]);

		// Fabricated license number -> high-confidence registry_entity_not_listed.
		const fakeLicenseRes = await verifyLicenseClaims(
			{
				targetDomain: "scamcasino.top",
				claimedEntities: [{ name: "Fake Corp N.V." }],
				claimedRegulators: [
					{
						regulator: "Curaçao Gaming Authority",
						licenseNumber: "OGL/2024/999/9999",
						claimKind: "licensed",
					},
				],
			},
			{ verifiers: [verifier], now: () => new Date("2026-04-10T12:00:00.000Z") },
		);
		expect(fakeLicenseRes.impersonationConfirmed).toBe(true);
		expect(fakeLicenseRes.findings[0]!.kind).toBe("registry_entity_not_listed");
		expect(fakeLicenseRes.findings[0]!.confidence).toBe("high");

		// Real license number claimed by wrong company -> high-confidence certificate_domain_mismatch.
		const wrongHolderRes = await verifyLicenseClaims(
			{
				targetDomain: "stolenlicense.top",
				claimedEntities: [{ name: "Totally Different N.V." }],
				claimedRegulators: [
					{
						regulator: "Curaçao Gaming Authority",
						licenseNumber: "OGL/2024/836/0401",
						claimKind: "licensed",
					},
				],
			},
			{ verifiers: [verifier], now: () => new Date("2026-04-10T12:00:00.000Z") },
		);
		expect(wrongHolderRes.impersonationConfirmed).toBe(true);
		expect(wrongHolderRes.findings[0]!.kind).toBe("certificate_domain_mismatch");
		expect(wrongHolderRes.findings[0]!.confidence).toBe("high");
	});
});
