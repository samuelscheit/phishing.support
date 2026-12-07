import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";

import {
	AUTHORITIES,
	EMAIL_AUTHORITIES,
	MJP_AUTHORITIES,
	authorityById,
	hasGermanInfrastructure,
	suggestGermanAuthorities,
	type GermanStateCode,
} from "./authorities";
import type { Dossier } from "./dossier";
import {
	ERVV_FILENAME_REGEX,
	ERVV_MAX_FILENAME_LENGTH,
	generateCampaignMjpPdfs,
	mjpPdfFilename,
	toWinAnsiSafe,
	validateErvvFilename,
} from "./pdf";

function sampleDossier(): Dossier {
	return {
		campaignId: "9876543210",
		generatedAt: "2026-12-06T20:00:00.000Z",
		firstSeenAt: "2026-12-05T10:00:00.000Z",
		lastSeenAt: "2026-12-06T19:30:00.000Z",
		impersonates: ["DHL", "Sparkasse"],
		dataRequested: ["E-Mail-Adresse", "Passwort", "Einmalcode (TAN/OTP)"],
		requestedFields: ["email", "password", "oneTimeCode"],
		sites: [
			{
				key: "11:101",
				submissionId: "11",
				reportId: "101",
				url: "https://dhl-paket-prüfung.example/login?token=äöü",
				pages: [],
				host: "dhl-paket-prüfung.example",
				firstSeenAt: "2026-12-05T10:00:00.000Z",
				registeredAt: "2026-12-04T08:00:00.000Z",
				registrar: "Namecheap, Inc.",
				dns: { a: ["116.202.10.20"], aaaa: [], cname: [], ns: ["ns1.example.net"] },
				dataDestinations: [{ url: "https://api.telegram.org/bot7001/sendMessage", method: "POST", fields: ["email", "password"], sameSite: false }],
				impersonates: ["DHL"],
				reports: [
					{
						provider: "Hetzner Online GmbH",
						target: "116.202.10.20",
						channel: "email",
						contact: "abuse@hetzner.com",
						status: "acknowledged",
						reportedAt: "2026-12-05T11:00:00.000Z",
						confirmationId: "HTZ-2026-999",
					},
				],
				correspondence: [],
				evidence: [
					{
						artifactId: "501",
						name: "website.mhtml",
						kind: "website_mhtml",
						sha256: "a".repeat(64),
						size: 42100,
					},
					{
						artifactId: "502",
						name: "website-stamped.png",
						kind: "website_evidence",
						sha256: "b".repeat(64),
						size: 88200,
					},
				],
				indicators: [],
			},
		],
		indicators: [
			{
				kind: "operator_server",
				value: "telegram-bot:7001",
				links: true,
				evidence: {
					backendKind: "telegram_bot",
					telegram: { username: "dhl_exfil_bot", chatId: "-100200300", token: "7001:AAEtest" },
					observedAt: "2026-12-05T10:05:00.000Z",
				},
				sites: ["https://dhl-paket-prüfung.example/login?token=äöü"],
			},
			{
				kind: "kit_fingerprint",
				value: "c".repeat(64),
				links: true,
				evidence: { fileKind: "script", size: 12345 },
				sites: ["https://dhl-paket-prüfung.example/login?token=äöü"],
			},
		],
		infrastructure: [
			{
				role: "cdn",
				name: "Cloudflare, Inc.",
				country: "US",
				resources: [],
				contacts: ["abuse@cloudflare.com"],
				sites: ["https://dhl-paket-prüfung.example/login?token=äöü"],
			},
			{
				role: "hosting",
				name: "Hostinger International Ltd",
				country: "CY",
				serverCountry: "LT",
				resources: ["185.20.30.40", "AS47583"],
				contacts: ["abuse@hostinger.com"],
				sites: ["https://dhl-paket-prüfung.example/login?token=äöü"],
			},
			{
				role: "hosting",
				name: "Hetzner Online GmbH",
				country: "DE",
				networkCountry: "DE",
				serverCountry: "DE",
				resources: ["116.202.10.20", "AS24940"],
				contacts: ["abuse@hetzner.com"],
				sites: ["https://dhl-paket-prüfung.example/login?token=äöü"],
			},
		],
	};
}

const WINANSI_DECODE_80_9F: Record<number, string> = {
	0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ",
	0x89: "‰", 0x8a: "Š", 0x8b: "‹", 0x8c: "Œ", 0x8e: "Ž", 0x91: "‘", 0x92: "’", 0x93: "“",
	0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—", 0x98: "˜", 0x99: "™", 0x9a: "š", 0x9b: "›",
	0x9c: "œ", 0x9e: "ž", 0x9f: "Ÿ",
};

function decodeWinAnsiBytes(bytes: Uint8Array): string {
	let out = "";
	for (const b of bytes) {
		if (b >= 0x80 && b <= 0x9f && WINANSI_DECODE_80_9F[b]) out += WINANSI_DECODE_80_9F[b];
		else out += String.fromCharCode(b);
	}
	return out;
}

/** Inflates FlateDecode PDF content streams and extracts searchable text tokens (WinAnsi hex & literal strings). */
function extractPdfTextTokens(pdfBytes: Uint8Array): string {
	const buf = Buffer.from(pdfBytes);
	const raw = buf.toString("latin1");
	const texts: string[] = [];

	let pos = 0;
	while (true) {
		const streamIdx = raw.indexOf("stream", pos);
		if (streamIdx === -1) break;
		let dataStart = streamIdx + 6;
		if (raw[dataStart] === "\r" && raw[dataStart + 1] === "\n") dataStart += 2;
		else if (raw[dataStart] === "\n") dataStart += 1;
		const endIdx = raw.indexOf("endstream", dataStart);
		if (endIdx === -1) break;
		pos = endIdx + 9;

		const slice = buf.subarray(dataStart, endIdx);
		let content: string;
		try {
			content = inflateSync(slice).toString("latin1");
		} catch {
			content = slice.toString("latin1");
		}

		// pdf-lib draws text with `<HEX> Tj` or `(LITERAL) Tj`
		for (const hexMatch of content.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
			const hex = hexMatch[1]!;
			const bytes = new Uint8Array(Buffer.from(hex, "hex"));
			texts.push(decodeWinAnsiBytes(bytes));
		}
		for (const litMatch of content.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g)) {
			const unescaped = litMatch[1]!
				.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)))
				.replace(/\\([()\\])/g, "$1");
			texts.push(unescaped);
		}
	}
	return texts.join(" ");
}

describe("nationwide German authorities & DE-server suggestions", () => {
	test("covers all 16 Länder plus local StA München I and keeps Bavarian email authorities", () => {
		const allStates: GermanStateCode[] = ["BW", "BY", "BE", "BB", "HB", "HH", "HE", "MV", "NI", "NW", "RP", "SL", "SN", "ST", "SH", "TH"];
		const covered = new Set(AUTHORITIES.map((a) => a.land));
		for (const state of allStates) expect(covered.has(state)).toBe(true);
		expect(authorityById("by-sta-muenchen-1")).toBeDefined();
		expect(authorityById("he-zit")).toBeDefined();
		expect(authorityById("nw-zac")).toBeDefined();
		expect(EMAIL_AUTHORITIES.map((a) => a.id).sort()).toEqual(["by-sta-muenchen-1", "by-zac", "by-zcb"]);
		expect(MJP_AUTHORITIES.length).toBeGreaterThanOrEqual(17);
	});

	test("detects German infrastructure and suggests matching state Zentralstelle + ZIT", () => {
		const dossier = sampleDossier();
		expect(hasGermanInfrastructure(dossier.infrastructure)).toBe(true);
		const hetznerSuggestions = suggestGermanAuthorities(dossier.infrastructure);
		expect(hetznerSuggestions[0]?.authorityId).toBe("by-zcb");
		expect(hetznerSuggestions.some((s) => s.authorityId === "he-zit")).toBe(true);

		const stratoSuggestions = suggestGermanAuthorities([
			{ role: "hosting", name: "STRATO AG", country: "DE", resources: ["81.169.145.1"], contacts: ["abuse@strato.de"], sites: ["https://x.test"] },
		]);
		expect(stratoSuggestions[0]?.authorityId).toBe("be-sta-257");

		const ionosSuggestions = suggestGermanAuthorities([
			{ role: "hosting", name: "IONOS SE", country: "DE", resources: ["217.160.0.1"], contacts: ["abuse@ionos.de"], sites: ["https://x.test"] },
		]);
		expect(ionosSuggestions[0]?.authorityId).toBe("bw-ccz");
	});
});

describe("ERVV-compliant PDF generator", () => {
	test("enforces strict ERVV filename rules (<= 90 chars, ASCII-only, no spaces or umlauts)", () => {
		const names = [
			mjpPdfFilename("complaint", "9876543210", false),
			mjpPdfFilename("complaint", "9876543210", true),
			mjpPdfFilename("sites_indicators", "9876543210"),
			mjpPdfFilename("providers_preservation", "9876543210"),
		];
		expect(names).toEqual([
			"01_Strafanzeige_9876543210.pdf",
			"01_Nachtrag_9876543210.pdf",
			"02_Anlage_Seiten_und_Indikatoren_9876543210.pdf",
			"03_Anlage_Anbieter_und_Herausgabe_9876543210.pdf",
		]);
		for (const name of names) {
			expect(name.length).toBeLessThanOrEqual(ERVV_MAX_FILENAME_LENGTH);
			expect(ERVV_FILENAME_REGEX.test(name)).toBe(true);
		}
		// Weird characters & overlong campaign IDs are safely normalized.
		const sanitized = mjpPdfFilename("providers_preservation", "äöü ß/very-long-id-" + "x".repeat(120));
		expect(sanitized.length).toBeLessThanOrEqual(ERVV_MAX_FILENAME_LENGTH);
		expect(ERVV_FILENAME_REGEX.test(sanitized)).toBe(true);

		expect(() => validateErvvFilename("01_Strafanzeige mit Leerzeichen.pdf")).toThrow();
		expect(() => validateErvvFilename("01_Prüfung.pdf")).toThrow();
		expect(() => validateErvvFilename(`${"a".repeat(87)}.pdf`)).toThrow();
		expect(() => validateErvvFilename("vhn.xml")).toThrow();
	});

	test("preserves German umlauts and sanitizes non-WinAnsi Unicode cleanly", () => {
		const german = "Strafanzeige § 263a StGB: äöü ÄÖÜ ß – € „Anführungszeichen“ …";
		expect(toWinAnsiSafe(german)).toBe(german);
		expect(toWinAnsiSafe("Weiter → Ziel ✓ 🚀 \u200B")).toBe("Weiter -> Ziel [x] ? ");
	});

	test("generates 3 valid, unencrypted, JS-free searchable PDFs with umlauts, DE-server focus, and DE first in Anlage 03", async () => {
		const dossier = sampleDossier();
		const authority = authorityById("he-zit")!;
		const pdfs = await generateCampaignMjpPdfs({
			dossier,
			complainant: { name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"], phone: "+49 89 12345" },
			authority,
			caseTag: "PS-1234abcd",
			mode: "complaint",
		});

		expect(pdfs).toHaveLength(3);
		expect(pdfs.map((p) => p.fileName)).toEqual([
			"01_Strafanzeige_9876543210.pdf",
			"02_Anlage_Seiten_und_Indikatoren_9876543210.pdf",
			"03_Anlage_Anbieter_und_Herausgabe_9876543210.pdf",
		]);

		for (const pdf of pdfs) {
			const header = Buffer.from(pdf.bytes.subarray(0, 8)).toString("ascii");
			expect(header.startsWith("%PDF-1.")).toBe(true);
			const loaded = await PDFDocument.load(pdf.bytes);
			expect(loaded.isEncrypted).toBe(false);
			expect(loaded.getPageCount()).toBeGreaterThanOrEqual(1);
			const rawAscii = Buffer.from(pdf.bytes).toString("latin1");
			expect(rawAscii).not.toContain("/Encrypt");
			expect(rawAscii).not.toContain("/JavaScript");
			expect(rawAscii).not.toContain("/JS ");
		}

		// Verify PDF 01 content (umlauts, DE server highlight, typed § 32a StPO signature, evidence link)
		const text01 = extractPdfTextTokens(pdfs[0]!.bytes);
		expect(text01).toContain("Strafanzeige gegen Unbekannt");
		expect(text01).toContain("Generalstaatsanwaltschaft Frankfurt am Main");
		expect(text01).toContain("Hetzner Online GmbH");
		expect(text01).toContain("95, 100j StPO");
		expect(text01).toContain("kompromittiert");
		expect(text01).toContain("Samuel Scheit");
		expect(text01).toContain("Musterstraße 1");
		expect(text01).toContain("32a Abs. 3, Abs. 4 Nr. 4 StPO");
		expect(text01).toContain("evidence.zip");

		// Verify PDF 02 content (sites, SHA-256 hashes, Telegram bot, kit fingerprint)
		const text02 = extractPdfTextTokens(pdfs[1]!.bytes);
		expect(text02).toContain("dhl-paket-prüfung.example");
		expect(text02).toContain("a".repeat(64));
		expect(text02).toContain("dhl_exfil_bot");
		expect(text02).toContain("c".repeat(64));
		expect(text02).toContain("HTZ-2026-999");

		// Verify PDF 03 content (Germany DE appears BEFORE Cyprus CY and United States US!)
		const text03 = extractPdfTextTokens(pdfs[2]!.bytes);
		const deIdx = text03.indexOf("Deutschland (DE)");
		const cyIdx = text03.indexOf("Zypern (CY)");
		const usIdx = text03.indexOf("Vereinigte Staaten (US)");
		expect(deIdx).toBeGreaterThan(-1);
		expect(cyIdx).toBeGreaterThan(deIdx);
		expect(usIdx).toBeGreaterThan(cyIdx);
		expect(text03).toContain("2023/1543");
		expect(text03).toContain("abuse@hetzner.com");
	});

	test("generates Nachtrag PDF with Aktenzeichen in supplement mode", async () => {
		const dossier = sampleDossier();
		const pdfs = await generateCampaignMjpPdfs({
			dossier,
			complainant: { name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] },
			authority: authorityById("by-zcb")!,
			caseTag: "PS-1234abcd",
			mode: "supplement",
			caseReference: "401 UJs 12345/26",
		});
		expect(pdfs[0]!.fileName).toBe("01_Nachtrag_9876543210.pdf");
		const text01 = extractPdfTextTokens(pdfs[0]!.bytes);
		expect(text01).toContain("Nachtrag zur Strafanzeige");
		expect(text01).toContain("401 UJs 12345/26");
	});

	test("embeds compressed screenshots via loadArtifact, renders step-by-step interaction logs, and builds unified provider correspondence timeline with .eml excerpts", async () => {
		const samplePng = new Uint8Array(
			await sharp({
				create: { width: 1280, height: 800, channels: 4, background: { r: 220, g: 38, b: 38, alpha: 1 } },
			})
				.png()
				.toBuffer(),
		);
		const rawEml = new TextEncoder().encode(
			[
				"From: abusereply@cloudflare.com",
				"To: abuse-reports@phishing.support",
				"Subject: [Ticket CF-2026-4411] Origin hosting provider disclosed",
				"Content-Type: text/plain; charset=utf-8",
				"",
				"We forwarded your report to the responsible hosting provider: Hetzner Online GmbH (116.202.10.20).",
				"> quoted previous mail line",
			].join("\r\n"),
		);

		const dossier = sampleDossier();
		const site = dossier.sites[0]!;
		site.verdict = {
			finding: "phishing",
			basis: "credential_theft",
			quote: "Bitte bestätigen Sie Ihre Paketlieferung innerhalb von 24 Stunden.",
			impersonates: { name: "DHL", officialUrl: "https://www.dhl.de" },
			fields: ["E-Mail-Adresse", "Passwort", "SMS-TAN"],
			pageUrl: site.url,
		};
		site.visit = {
			outcome: "completed",
			actions: [{ kind: "submit", text: "Formular ausgefüllt", actor: "agent" }],
			accessSteps: [
				{ actor: "agent", pageUrl: site.url, action: "open", value: site.url, at: "2026-12-05T10:01:00.000Z" },
				{ actor: "agent", pageUrl: site.url, action: "type", field: "E-Mail-Adresse", value: "test@example.invalid", synthetic: "email", at: "2026-12-05T10:01:15.000Z" },
				{ actor: "human", pageUrl: "https://dhl-paket-prüfung.example/tan", action: "type", field: "SMS-TAN", value: "654321", synthetic: "oneTimeCode", at: "2026-12-05T10:01:45.000Z" },
			],
		};
		site.evidence.unshift({
			artifactId: "500",
			name: "website.png",
			kind: "website_png",
			sha256: "e".repeat(64),
			size: samplePng.byteLength,
			archivedAt: "2026-12-05T10:01:10.000Z",
		});
		site.correspondence = [
			{
				reportId: "101",
				direction: "inbound",
				occurredAt: "2026-12-05T11:30:00.000Z",
				provider: "Cloudflare, Inc.",
				from: "abusereply@cloudflare.com",
				to: ["abuse-reports@phishing.support"],
				subject: "[Ticket CF-2026-4411] Origin hosting provider disclosed",
				raw: { artifactId: "9001", sha256: "f".repeat(64), size: rawEml.byteLength },
			},
			{
				reportId: "101",
				direction: "inbound",
				occurredAt: "2026-12-05T13:15:00.000Z",
				provider: "Hetzner Online GmbH",
				from: "abuse@hetzner.com",
				to: ["abuse-reports@phishing.support"],
				subject: "[HTZ-2026-999] Account suspended",
				text: "Der Server 116.202.10.20 wurde gesperrt und ist offline.",
			},
		];

		const pdfs = await generateCampaignMjpPdfs({
			dossier,
			complainant: { name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] },
			authority: authorityById("by-zcb")!,
			caseTag: "PS-9999test",
			mode: "complaint",
			loadArtifact: async (id) => (id === 500n ? samplePng : new Uint8Array([0, 1, 2])), // second artifact intentionally invalid to verify graceful handling
			loadMail: async (_reportId, artifactId) => (artifactId === 9001n ? rawEml : undefined),
		});

		// PDF 02 embeds the JPEG-compressed screenshot XObject and renders the interaction steps & data destinations
		const raw02 = Buffer.from(pdfs[1]!.bytes).toString("latin1");
		expect(raw02).toContain("/Subtype /Image");
		expect(raw02).toContain("/DCTDecode");
		expect(pdfs[1]!.bytes.byteLength).toBeLessThan(150_000);

		const text02 = extractPdfTextTokens(pdfs[1]!.bytes);
		expect(text02).toContain("Beweisbild 1");
		expect(text02).toContain("test@example.invalid");
		expect(text02).toContain("654321");
		expect(text02).toContain("Operator");
		expect(text02).toContain("Externer Empfänger");

		// PDF 03 contains unified chronology, extracted .eml excerpt, origin disclosure & takedown tags
		const text03 = extractPdfTextTokens(pdfs[2]!.bytes);
		expect(text03).toContain("Origin-Offenlegung");
		expect(text03).toContain("Sperrung bestätigt");
		expect(text03).toContain("CF-2026-4411");
		expect(text03).toContain("HTZ-2026-999");
		expect(text03).toContain("116.202.10.20 wurde gesperrt");
		expect(text03).toContain("abusereply@cloudflare.com");
	});

	test("handles empty infrastructure, empty reports, and empty correspondence cleanly", async () => {
		const dossier = sampleDossier();
		dossier.infrastructure = [];
		dossier.indicators = [];
		dossier.sites[0]!.reports = [];
		dossier.sites[0]!.correspondence = [];
		dossier.sites[0]!.evidence = [];
		dossier.sites[0]!.dataDestinations = [];

		const pdfs = await generateCampaignMjpPdfs({
			dossier,
			complainant: { name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] },
			authority: authorityById("he-zit")!,
			caseTag: "PS-empty",
			mode: "complaint",
		});

		expect(pdfs).toHaveLength(3);
		for (const pdf of pdfs) {
			const loaded = await PDFDocument.load(pdf.bytes);
			expect(loaded.getPageCount()).toBeGreaterThanOrEqual(1);
			expect(loaded.isEncrypted).toBe(false);
		}
	});
});
