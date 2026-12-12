import type { Authority } from "../authorities";
import type { Complainant } from "../complainant";
import type { Dossier, DossierIndicator, DossierSite } from "../dossier";
import type { WebsiteAccessAction } from "../../website/types";

export type MjpPdfKind = "complaint" | "sites_indicators" | "providers_preservation";

export type GeneratedMjpPdf = {
	kind: MjpPdfKind;
	fileName: string;
	mimeType: "application/pdf";
	bytes: Uint8Array;
	sha256: string;
};

export type MjpPdfParams = {
	dossier: Dossier;
	complainant: Complainant;
	authority: Authority;
	caseTag: string;
	mode: "complaint" | "supplement";
	caseReference?: string;
	/** Sites newly added since the initial complaint (used for supplement mode; defaults to all sites). */
	newSites?: readonly DossierSite[];
	complaintSentAt?: string;
	/** Optional artifact loader for embedding stored website screenshots (defaults to undefined in pure unit tests). */
	loadArtifact?: (artifactId: bigint) => Promise<Uint8Array | undefined>;
	/** Optional stored mail loader for extracting excerpts from `.eml` provider correspondence. */
	loadMail?: (reportId: bigint, artifactId: bigint) => Promise<Uint8Array | undefined>;
};

/** ERVV maximum filename length (§ 2 Abs. 2 ERVV / MJP `rC.validFileNameLength`). */
export const ERVV_MAX_FILENAME_LENGTH = 90;

/** Strict ASCII-only ERVV filename pattern: letters, digits, underscore, hyphen, `.pdf` suffix. */
export const ERVV_FILENAME_REGEX = /^[A-Za-z0-9_-]+\.pdf$/;

const RESERVED_MJP_NAMES = new Set([
	"vhn.xml",
	"vhn.xml.p7s",
	"project_coco",
	"project_coco.xml",
	"vhn_coco",
	"vhn_coco.xml",
	"xjustiz_nachricht.xml",
]);

export function validateErvvFilename(fileName: string): void {
	if (!fileName || fileName.length > ERVV_MAX_FILENAME_LENGTH) {
		throw new Error(`ERVV filename "${fileName}" exceeds ${ERVV_MAX_FILENAME_LENGTH} characters or is empty.`);
	}
	if (!ERVV_FILENAME_REGEX.test(fileName)) {
		throw new Error(`ERVV filename "${fileName}" must match ${ERVV_FILENAME_REGEX.source}.`);
	}
	if (RESERVED_MJP_NAMES.has(fileName.toLowerCase())) {
		throw new Error(`ERVV filename "${fileName}" uses a reserved MJP/OSCI name.`);
	}
}

function sanitizeCampaignToken(campaignId: string): string {
	const cleaned = campaignId.replace(/[^A-Za-z0-9_-]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
	return (cleaned || "kampagne").slice(0, 32);
}

/**
 * Generates an ERVV-compliant PDF filename (`<= 90` chars, `[A-Za-z0-9_-]+\.pdf`,
 * no spaces, no umlauts) for one of the three individual MJP filing PDFs.
 */
export function mjpPdfFilename(kind: MjpPdfKind, campaignId: string, isSupplement = false): string {
	const token = sanitizeCampaignToken(campaignId);
	const fileName =
		kind === "complaint"
			? `${isSupplement ? "01_Nachtrag" : "01_Strafanzeige"}_${token}.pdf`
			: kind === "sites_indicators"
				? `02_Anlage_Seiten_und_Indikatoren_${token}.pdf`
				: `03_Anlage_Anbieter_und_Herausgabe_${token}.pdf`;
	validateErvvFilename(fileName);
	return fileName;
}

/**
 * Windows-1252 (WinAnsi) extra code points in 0x80..0x9F that pdf-lib supports
 * natively in StandardFonts (Helvetica / Courier), alongside ISO-8859-1 (0x20..0x7E, 0xA0..0xFF).
 */
const WINANSI_EXTRA = new Set<number>([
	0x20ac, // €
	0x201a, // ‚
	0x0192, // ƒ
	0x201e, // „
	0x2026, // …
	0x2020, // †
	0x2021, // ‡
	0x02c6, // ˆ
	0x2030, // ‰
	0x0160, // Š
	0x2039, // ‹
	0x0152, // Œ
	0x017d, // Ž
	0x2018, // ‘
	0x2019, // ’
	0x201c, // “
	0x201d, // ”
	0x2022, // •
	0x2013, // –
	0x2014, // —
	0x02dc, // ˜
	0x2122, // ™
	0x0161, // š
	0x203a, // ›
	0x0153, // œ
	0x017e, // ž
	0x0178, // Ÿ
]);

const UNICODE_REPLACEMENTS: ReadonlyArray<[RegExp, string]> = [
	[/\u1E9E/g, "SS"], // Capital sharp S (ẞ) -> SS in WinAnsi
	[/[\u00A0\u2007\u202F]/g, " "],
	[/[\u200B-\u200D\uFEFF\u00AD]/g, ""],
	[/\u2192/g, "->"],
	[/\u2190/g, "<-"],
	[/\u2194/g, "<->"],
	[/\u2264/g, "<="],
	[/\u2265/g, ">="],
	[/\u2260/g, "!="],
	[/[\u2713\u2714]/g, "[x]"],
	[/[\u2717\u2718]/g, "[ ]"],
	[/\t/g, "    "],
];

/**
 * Converts arbitrary UTF-8 text (including scraped phishing quotes/URLs) into
 * clean WinAnsi-safe text while preserving all German characters (`äöüÄÖÜß§€„“–—…`).
 */
export function toWinAnsiSafe(input: string): string {
	let text = input.normalize("NFC");
	for (const [pattern, replacement] of UNICODE_REPLACEMENTS) {
		text = text.replace(pattern, replacement);
	}
	let out = "";
	for (const char of text) {
		const code = char.codePointAt(0)!;
		if (code === 0x0a || code === 0x0d) {
			out += char;
		} else if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WINANSI_EXTRA.has(code)) {
			out += char;
		} else {
			// Try NFKD ASCII strip (e.g. accented Latin characters outside WinAnsi) before falling back to '?'.
			const stripped = char.normalize("NFKD").replace(/[^\x20-\x7E]/g, "");
			out += stripped || "?";
		}
	}
	return out;
}

export const GERMAN_FIELD_LABELS: Readonly<Record<string, string>> = {
	email: "E-Mail-Adresse",
	password: "Passwort",
	phone: "Telefonnummer",
	cardNumber: "Kartennummer",
	oneTimeCode: "Einmalcode (TAN/OTP)",
};

export function germanFieldLabel(field: string): string {
	return GERMAN_FIELD_LABELS[field] ?? field;
}

export const REPORT_STATUS_META: Readonly<Record<string, { label: string; bucket: "confirmed" | "submitted" | "pending" | "failed" }>> = {
	acknowledged: { label: "Bestätigt", bucket: "confirmed" },
	resolved: { label: "Gesperrt", bucket: "confirmed" },
	takedown_confirmed: { label: "Gesperrt", bucket: "confirmed" },
	submitted: { label: "Übermittelt", bucket: "submitted" },
	sent: { label: "Übermittelt", bucket: "submitted" },
	unknown_external_state: { label: "Übermittelt", bucket: "submitted" },
	awaiting_provider_reply: { label: "Antwort offen", bucket: "pending" },
	pending: { label: "Ausstehend", bucket: "pending" },
	queued: { label: "In Bearbeitung", bucket: "pending" },
	running: { label: "In Bearbeitung", bucket: "pending" },
	verified: { label: "Ausstehend", bucket: "pending" },
	needs_human: { label: "Ausstehend", bucket: "pending" },
	provider_rejected: { label: "Abgelehnt", bucket: "failed" },
	delivery_failed: { label: "Zustellfehler", bucket: "failed" },
	failed: { label: "Fehlgeschlagen", bucket: "failed" },
	no_route: { label: "Kein automatischer Meldeweg", bucket: "failed" },
};

export function reportStatusLabel(status: string): string {
	return REPORT_STATUS_META[status]?.label ?? status.replaceAll("_", " ");
}

export function reportStatusBucket(status: string): "confirmed" | "submitted" | "pending" | "failed" {
	return REPORT_STATUS_META[status]?.bucket ?? "pending";
}

export function channelLabel(channel: "email" | "form" | "none"): string {
	switch (channel) {
		case "email":
			return "E-Mail";
		case "form":
			return "Webformular";
		default:
			return "Kein automatischer Meldeweg";
	}
}

export function evidenceKindLabel(kind: string, fileName?: string): string {
	const lower = fileName?.toLowerCase() ?? "";
	if (lower.endsWith("-stamped.png")) return "Bildschirmfoto mit Zeitstempel (PNG)";
	if (lower.endsWith(".tsr")) return "Digitaler Zeitstempel (RFC 3161)";
	if (lower.endsWith("-manifest.json")) return "Prüfsummen-Verzeichnis (JSON)";
	switch (kind) {
		case "website_png":
			return "Bildschirmfoto (PNG)";
		case "website_mhtml":
			return "Seitenmitschnitt (MHTML)";
		case "website_hop_body":
			return "Weiterleitungs-Quelltext (HTML)";
		case "website_evidence":
			return "Beweisdatei / Zeitstempel";
		default:
			return "Beweisdatei";
	}
}

const OPAQUE_TRACKING_PARAM = /(?:^|[?&])(btd|cid|exptoken|pd2q|ltd|lvc|lid|utm_|fbclid|gclid)=/i;

/**
 * Strips huge opaque tracking query strings (e.g. base64 affiliate tokens)
 * for human-readable labels while preserving host, path, and indicating omitted parameters.
 */
export function formatUrlForReader(rawUrl: string, maxLen = 78): string {
	try {
		const u = new URL(rawUrl);
		const base = `${u.origin}${u.pathname}`;
		if (!u.search) return truncateText(base, maxLen);
		if (OPAQUE_TRACKING_PARAM.test(u.search) || u.search.length > 24) {
			const suffix = " (+ Parameter)";
			return base.length + suffix.length <= maxLen
				? `${base}${suffix}`
				: truncateText(base, maxLen);
		}
		return truncateText(rawUrl, maxLen);
	} catch {
		return truncateText(rawUrl, maxLen);
	}
}

export function accessActionLabel(action: WebsiteAccessAction, synthetic?: string): string {
	switch (action) {
		case "open":
			return "Aufruf";
		case "type":
			return synthetic ? "Eingabe (synthetisch)" : "Eingabe";
		case "select":
			return "Auswahl";
		case "click":
			return "Klick";
		case "press":
			return "Tastendruck";
		case "drag":
			return "Ziehen";
		case "upload":
			return "Datei-Upload";
		case "back":
			return "Zurück";
		case "forward":
			return "Vorwärts";
		case "reload":
			return "Neu laden";
		case "tab":
			return "Tab-Wechsel";
	}
}

export function visitActionKindLabel(kind: string): string {
	switch (kind.toLowerCase()) {
		case "open":
		case "navigate":
			return "Navigation";
		case "revisit":
			return "Erneuter Aufruf";
		case "type":
		case "input":
			return "Eingabe";
		case "click":
			return "Klick";
		case "submit":
			return "Absenden";
		case "select":
			return "Auswahl";
		case "wait":
			return "Warten";
		case "note":
		case "summary":
			return "Hinweis";
		default:
			return kind;
	}
}

export function roleBadgeLabel(role: string): string {
	switch (role) {
		case "hosting":
			return "Serverbetreiber (Hoster)";
		case "cdn":
			return "Schutzdienst (CDN/Proxy)";
		case "registrar":
			return "Domain-Registrar";
		case "operator_server":
			return "Täter-Server / Empfänger";
		case "payment":
			return "Zahlungsempfänger";
		default:
			return "Anbieter";
	}
}

export function indicatorCategoryLabel(kind: DossierIndicator["kind"]): string {
	switch (kind) {
		case "operator_server":
			return "Datenempfänger der Täter";
		case "payment_receiver":
			return "Zahlungskonto der Täter";
		case "delivery_command":
			return "Schadsoftware-Befehl";
		case "kit_fingerprint":
			return "Identische Seitenvorlage / Code";
		case "ad_pixel":
			return "Gemeinsames Werbe-Tracking-Pixel";
		case "ad_account":
			return "Gemeinsames Werbekonto (X)";
		case "origin_ip":
			return "Gemeinsamer Server (IP-Adresse)";
		default:
			return "Technisches Merkmal";
	}
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(".", ",")} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2).replace(".", ",")} MB`;
}

export function truncateText(text: string, maxLen: number): string {
	const cleaned = text.replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxLen) return cleaned;
	return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

const BERLIN_SHORT = new Intl.DateTimeFormat("de-DE", {
	timeZone: "Europe/Berlin",
	day: "2-digit",
	month: "2-digit",
	year: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
});

const BERLIN_TIME_SEC = new Intl.DateTimeFormat("de-DE", {
	timeZone: "Europe/Berlin",
	day: "2-digit",
	month: "2-digit",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
});

export function germanDateTimeShort(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : BERLIN_SHORT.format(date);
}

export function germanDateTimePrecise(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : `${BERLIN_TIME_SEC.format(date)} Uhr`;
}

export function utcCompact(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}
