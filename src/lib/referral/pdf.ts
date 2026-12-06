import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

import { publicCampaignUrl, publicEvidenceUrl } from "../campaign/urls";
import { serviceIdentity } from "../network/service_identity";
import { sha256Hex } from "../util/hash";
import { germanInfrastructureFromDossier, type Authority } from "./authorities";
import type { Complainant } from "./complainant";
import { countryName, countryRoutes, directComplaint, isEuMemberState } from "./countries";
import type { Dossier, DossierIndicator, DossierSite } from "./dossier";
import { complaintDraft, supplementDraft } from "./drafts";
import { nodeHolder, ROLE_LABEL, type InfrastructureNode } from "./infrastructure";
import { describeIndicator, germanDate, germanDateTime } from "./render";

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

const PAGE_WIDTH = 595.28; // A4 portrait
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 48;
const MARGIN_TOP = 54;
const MARGIN_BOTTOM = 52;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;

const COLOR_TEXT = rgb(0.11, 0.13, 0.16);
const COLOR_MUTED = rgb(0.38, 0.42, 0.47);
const COLOR_ACCENT = rgb(0.08, 0.24, 0.45);
const COLOR_RULE = rgb(0.82, 0.85, 0.89);
const COLOR_FILL_LIGHT = rgb(0.95, 0.96, 0.98);
const COLOR_FILL_DE = rgb(0.92, 0.96, 0.93);
const COLOR_BORDER_DE = rgb(0.18, 0.49, 0.28);

class ErvvPdfBuilder {
	readonly doc: PDFDocument;
	readonly regular: PDFFont;
	readonly bold: PDFFont;
	readonly mono: PDFFont;
	private page: PDFPage;
	private y: number;
	private readonly headerLabel: string;
	private readonly footerLeft: string;

	private constructor(doc: PDFDocument, regular: PDFFont, bold: PDFFont, mono: PDFFont, headerLabel: string, footerLeft: string) {
		this.doc = doc;
		this.regular = regular;
		this.bold = bold;
		this.mono = mono;
		this.headerLabel = toWinAnsiSafe(headerLabel);
		this.footerLeft = toWinAnsiSafe(footerLeft);
		this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
		this.y = PAGE_HEIGHT - MARGIN_TOP;
	}

	static async create(meta: { title: string; subject: string; author: string; headerLabel: string; footerLeft: string }): Promise<ErvvPdfBuilder> {
		const doc = await PDFDocument.create();
		// ERVV compliance: searchable text, standard metadata, no encryption, no JS, no external objects.
		doc.setTitle(toWinAnsiSafe(meta.title));
		doc.setSubject(toWinAnsiSafe(meta.subject));
		doc.setAuthor(toWinAnsiSafe(meta.author));
		doc.setCreator("phishing.support ERVV PDF Generator");
		doc.setProducer("phishing.support (pdf-lib)");
		doc.setCreationDate(new Date());
		const [regular, bold, mono] = await Promise.all([
			doc.embedFont(StandardFonts.Helvetica),
			doc.embedFont(StandardFonts.HelveticaBold),
			doc.embedFont(StandardFonts.Courier),
		]);
		return new ErvvPdfBuilder(doc, regular, bold, mono, meta.headerLabel, meta.footerLeft);
	}

	private ensureSpace(neededHeight: number): void {
		if (this.y - neededHeight >= MARGIN_BOTTOM + 16) return;
		this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
		this.y = PAGE_HEIGHT - MARGIN_TOP - 14;
	}

	private wrapLine(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
		const safe = toWinAnsiSafe(text);
		if (!safe) return [""];
		const lines: string[] = [];
		for (const rawParagraph of safe.split(/\r?\n/)) {
			if (!rawParagraph.trim()) {
				lines.push("");
				continue;
			}
			const words = rawParagraph.split(/\s+/);
			let current = "";
			for (const word of words) {
				const candidate = current ? `${current} ${word}` : word;
				if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
					current = candidate;
					continue;
				}
				if (current) lines.push(current);
				if (font.widthOfTextAtSize(word, size) <= maxWidth) {
					current = word;
				} else {
					// Hard-wrap long URLs, SHA-256 hashes, and tokens so nothing overflows the page margin.
					let chunk = "";
					for (const ch of word) {
						const next = chunk + ch;
						if (font.widthOfTextAtSize(next, size) > maxWidth && chunk) {
							lines.push(chunk);
							chunk = ch;
						} else {
							chunk = next;
						}
					}
					current = chunk;
				}
			}
			if (current) lines.push(current);
		}
		return lines;
	}

	titleBlock(title: string, subtitle: string): void {
		const titleLines = this.wrapLine(title, this.bold, 15, CONTENT_WIDTH);
		const subLines = this.wrapLine(subtitle, this.regular, 9.5, CONTENT_WIDTH);
		this.ensureSpace(titleLines.length * 20 + subLines.length * 14 + 18);
		for (const line of titleLines) {
			this.page.drawText(line, { x: MARGIN_X, y: this.y, size: 15, font: this.bold, color: COLOR_ACCENT });
			this.y -= 20;
		}
		for (const line of subLines) {
			this.page.drawText(line, { x: MARGIN_X, y: this.y, size: 9.5, font: this.regular, color: COLOR_MUTED });
			this.y -= 13;
		}
		this.y -= 4;
		this.page.drawLine({
			start: { x: MARGIN_X, y: this.y },
			end: { x: PAGE_WIDTH - MARGIN_X, y: this.y },
			thickness: 1.2,
			color: COLOR_ACCENT,
		});
		this.y -= 14;
	}

	metaTable(rows: ReadonlyArray<[string, string]>): void {
		const labelWidth = 128;
		const valueWidth = CONTENT_WIDTH - labelWidth - 12;
		const fontSize = 9;
		const lineHeight = 12.5;
		for (const [label, value] of rows) {
			const wrapped = this.wrapLine(value, this.regular, fontSize, valueWidth);
			const height = Math.max(1, wrapped.length) * lineHeight + 5;
			this.ensureSpace(height);
			this.page.drawText(toWinAnsiSafe(label), { x: MARGIN_X, y: this.y, size: fontSize, font: this.bold, color: COLOR_MUTED });
			let valueY = this.y;
			for (const line of wrapped) {
				this.page.drawText(line, { x: MARGIN_X + labelWidth + 8, y: valueY, size: fontSize, font: this.regular, color: COLOR_TEXT });
				valueY -= lineHeight;
			}
			this.y -= height;
		}
		this.y -= 6;
		this.page.drawLine({
			start: { x: MARGIN_X, y: this.y },
			end: { x: PAGE_WIDTH - MARGIN_X, y: this.y },
			thickness: 0.6,
			color: COLOR_RULE,
		});
		this.y -= 12;
	}

	calloutBox(title: string, paragraphs: readonly string[], tone: "neutral" | "de" = "neutral"): void {
		const padding = 10;
		const innerWidth = CONTENT_WIDTH - padding * 2;
		const titleLines = this.wrapLine(title, this.bold, 10, innerWidth);
		const bodyBlocks = paragraphs.map((p) => this.wrapLine(p, this.regular, 9, innerWidth));
		const totalLines = titleLines.length + bodyBlocks.reduce((sum, block) => sum + block.length, 0);
		const boxHeight = padding * 2 + titleLines.length * 14 + bodyBlocks.reduce((sum, block) => sum + block.length * 12.5 + 4, 0);
		// If a callout is very tall, degrade cleanly to heading + paragraphs across pages instead of overflowing.
		if (boxHeight > PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM - 60 || totalLines > 45) {
			this.heading(title);
			for (const p of paragraphs) this.paragraph(p);
			return;
		}
		this.ensureSpace(boxHeight + 8);
		const topY = this.y + 4;
		this.page.drawRectangle({
			x: MARGIN_X,
			y: topY - boxHeight,
			width: CONTENT_WIDTH,
			height: boxHeight,
			color: tone === "de" ? COLOR_FILL_DE : COLOR_FILL_LIGHT,
			borderColor: tone === "de" ? COLOR_BORDER_DE : COLOR_RULE,
			borderWidth: 0.8,
		});
		let cursorY = topY - padding - 10;
		for (const line of titleLines) {
			this.page.drawText(line, { x: MARGIN_X + padding, y: cursorY, size: 10, font: this.bold, color: tone === "de" ? COLOR_BORDER_DE : COLOR_ACCENT });
			cursorY -= 14;
		}
		for (const block of bodyBlocks) {
			for (const line of block) {
				this.page.drawText(line, { x: MARGIN_X + padding, y: cursorY, size: 9, font: this.regular, color: COLOR_TEXT });
				cursorY -= 12.5;
			}
			cursorY -= 4;
		}
		this.y = topY - boxHeight - 10;
	}

	heading(text: string): void {
		const lines = this.wrapLine(text, this.bold, 11.5, CONTENT_WIDTH);
		this.ensureSpace(lines.length * 16 + 24);
		this.y -= 6;
		for (const line of lines) {
			this.page.drawText(line, { x: MARGIN_X, y: this.y, size: 11.5, font: this.bold, color: COLOR_ACCENT });
			this.y -= 15.5;
		}
		this.page.drawLine({
			start: { x: MARGIN_X, y: this.y + 3 },
			end: { x: PAGE_WIDTH - MARGIN_X, y: this.y + 3 },
			thickness: 0.5,
			color: COLOR_RULE,
		});
		this.y -= 8;
	}

	subheading(text: string): void {
		const lines = this.wrapLine(text, this.bold, 10, CONTENT_WIDTH);
		this.ensureSpace(lines.length * 14 + 14);
		this.y -= 3;
		for (const line of lines) {
			this.page.drawText(line, { x: MARGIN_X, y: this.y, size: 10, font: this.bold, color: COLOR_TEXT });
			this.y -= 13.5;
		}
		this.y -= 2;
	}

	paragraph(text: string, options: { font?: "regular" | "bold" | "mono"; size?: number; indent?: number; color?: ReturnType<typeof rgb> } = {}): void {
		const font = options.font === "bold" ? this.bold : options.font === "mono" ? this.mono : this.regular;
		const size = options.size ?? 9.5;
		const indent = options.indent ?? 0;
		const lineHeight = size * 1.35;
		const color = options.color ?? COLOR_TEXT;
		const lines = this.wrapLine(text, font, size, CONTENT_WIDTH - indent);
		for (const line of lines) {
			this.ensureSpace(lineHeight + 2);
			if (line) {
				this.page.drawText(line, { x: MARGIN_X + indent, y: this.y, size, font, color });
			}
			this.y -= lineHeight;
		}
		this.y -= 4;
	}

	bullet(text: string, options: { font?: "regular" | "mono"; size?: number; indent?: number } = {}): void {
		const font = options.font === "mono" ? this.mono : this.regular;
		const size = options.size ?? 9;
		const indent = options.indent ?? 12;
		const lineHeight = size * 1.35;
		const lines = this.wrapLine(text, font, size, CONTENT_WIDTH - indent - 10);
		for (const [idx, line] of lines.entries()) {
			this.ensureSpace(lineHeight + 2);
			if (idx === 0) {
				this.page.drawText("-", { x: MARGIN_X + indent, y: this.y, size, font: this.bold, color: COLOR_ACCENT });
			}
			if (line) {
				this.page.drawText(line, { x: MARGIN_X + indent + 10, y: this.y, size, font, color: COLOR_TEXT });
			}
			this.y -= lineHeight;
		}
		this.y -= 2;
	}

	spacer(height = 8): void {
		this.y -= height;
	}

	async finish(): Promise<Uint8Array> {
		const pages = this.doc.getPages();
		const total = pages.length;
		for (const [index, page] of pages.entries()) {
			if (index > 0) {
				page.drawText(this.headerLabel, { x: MARGIN_X, y: PAGE_HEIGHT - 30, size: 8, font: this.regular, color: COLOR_MUTED });
				page.drawLine({
					start: { x: MARGIN_X, y: PAGE_HEIGHT - 36 },
					end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - 36 },
					thickness: 0.4,
					color: COLOR_RULE,
				});
			}
			page.drawLine({
				start: { x: MARGIN_X, y: MARGIN_BOTTOM - 8 },
				end: { x: PAGE_WIDTH - MARGIN_X, y: MARGIN_BOTTOM - 8 },
				thickness: 0.4,
				color: COLOR_RULE,
			});
			page.drawText(this.footerLeft, { x: MARGIN_X, y: MARGIN_BOTTOM - 22, size: 8, font: this.regular, color: COLOR_MUTED });
			const pageLabel = `Seite ${index + 1} von ${total}`;
			const labelWidth = this.regular.widthOfTextAtSize(pageLabel, 8);
			page.drawText(pageLabel, { x: PAGE_WIDTH - MARGIN_X - labelWidth, y: MARGIN_BOTTOM - 22, size: 8, font: this.regular, color: COLOR_MUTED });
		}
		return this.doc.save({ useObjectStreams: false });
	}
}

const SERVICE = new URL(serviceIdentity.url).host;

function sortInfrastructureDeFirst(nodes: readonly InfrastructureNode[]): Array<{ code: string; nodes: InfrastructureNode[] }> {
	const byCountry = new Map<string, InfrastructureNode[]>();
	for (const node of nodes) {
		const code = node.country ?? node.serverCountry ?? node.networkCountry ?? "";
		byCountry.set(code, [...(byCountry.get(code) ?? []), node]);
	}
	const rank = (code: string) => {
		if (code === "DE") return 0;
		if (!code) return 3;
		if (isEuMemberState(code)) return 1;
		return 2;
	};
	return [...byCountry.entries()]
		.sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
		.map(([code, members]) => ({ code, nodes: members }));
}

function buildComplaintPdfBody(params: MjpPdfParams): { title: string; subject: string; draftBody: string } {
	const isSupplement = params.mode === "supplement";
	const draft = isSupplement
		? supplementDraft({
				dossier: params.dossier,
				complainant: params.complainant,
				authority: params.authority,
				caseTag: params.caseTag,
				newSites: params.newSites?.length ? params.newSites : params.dossier.sites,
				...(params.caseReference ? { caseReference: params.caseReference } : {}),
				...(params.complaintSentAt ? { complaintSentAt: params.complaintSentAt } : {}),
			})
		: complaintDraft({
				dossier: params.dossier,
				complainant: params.complainant,
				authority: params.authority,
				caseTag: params.caseTag,
			});
	return {
		title: isSupplement ? "Nachtrag zur Strafanzeige gegen Unbekannt" : "Strafanzeige gegen Unbekannt",
		subject: draft.subject,
		draftBody: draft.body,
	};
}

async function generateComplaintPdf(params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	const isSupplement = params.mode === "supplement";
	const fileName = mjpPdfFilename("complaint", params.dossier.campaignId, isSupplement);
	const sitesAnnexName = mjpPdfFilename("sites_indicators", params.dossier.campaignId);
	const providersAnnexName = mjpPdfFilename("providers_preservation", params.dossier.campaignId);
	const { title, subject, draftBody } = buildComplaintPdfBody(params);
	const deNodes = germanInfrastructureFromDossier(params.dossier);

	const builder = await ErvvPdfBuilder.create({
		title,
		subject,
		author: params.complainant.name,
		headerLabel: `${title} – Kampagne ${params.dossier.campaignId} (${params.caseTag})`,
		footerLeft: `${SERVICE} · ${fileName} · ${germanDate(params.dossier.generatedAt)}`,
	});

	builder.titleBlock(title, subject);

	builder.metaTable([
		["Anzeigeerstatter", `${params.complainant.name}, ${SERVICE}, ${params.complainant.addressLines.join(", ")}${params.complainant.phone ? `, Tel. ${params.complainant.phone}` : ""}`],
		["Empfänger", [params.authority.name, ...params.authority.postalAddress].filter(Boolean).join(", ")],
		["Datum", germanDateTime(params.dossier.generatedAt)],
		["Aktenzeichen", params.caseReference?.trim() ? params.caseReference.trim() : "neu (Erstverfahren)"],
		["Unser Zeichen", `${params.caseTag} / Kampagne ${params.dossier.campaignId}`],
		["Übermittlungsweg", "Mein Justizpostfach (MJP / EGVP) – sicherer Übermittlungsweg nach § 32a Abs. 4 Nr. 4 StPO"],
	]);

	if (deNodes.length > 0) {
		const deSummaryLines = deNodes.map((node) => {
			const details = [
				ROLE_LABEL[node.role].de,
				nodeHolder(node, "de"),
				node.resources.length ? node.resources.join(", ") : undefined,
				node.contacts.length ? `Abuse: ${node.contacts.join(", ")}` : undefined,
			]
				.filter(Boolean)
				.join(" · ");
			return `- ${details}`;
		});
		builder.calloutBox(
			`Hinweis: Deutsche Server-/Anbieter-Infrastruktur (${deNodes.length} ${deNodes.length === 1 ? "Anbieter" : "Anbieter"} in DE)`,
			[
				"Diese Phishing-Kampagne nutzt Infrastruktur in Deutschland. Es wird angeregt, unverzüglich Bestands-, Vertrags-, Zahlungs- und Zugriffsdaten gemäß §§ 95, 100j StPO beim jeweiligen deutschen Anbieter zu erheben und zu prüfen, ob der Server durch die Täter angemietet oder durch unbefugte Dritte kompromittiert (Intruder) wurde:",
				...deSummaryLines,
			],
			"de",
		);
	}

	// Render the formal German Strafanzeige/Nachtrag text adapted for MJP (referencing the PDF annexes instead of CSVs).
	const adaptedBody = draftBody
		.replace(/in der Anlage sites\.csv/g, `in der Anlage ${sitesAnnexName}`)
		.replace(/stehen in der Anlage sites\.csv/g, `stehen in der Anlage ${sitesAnnexName}`)
		.replace(/Anlagen: sites\.csv.*$/m, `Anlagen (als separate PDF-Dateien gemäß ERVV beigefügt):\n- ${sitesAnnexName} (alle Websites, Zeitstempel, SHA-256-Prüfsummen und verbindende Indikatoren)\n- ${providersAnnexName} (Infrastruktur nach Staaten mit Deutschland vorangestellt, Rechtsgrundlagen und Herausgabe-/Sicherungsadressaten)`);

	const sectionHeadings = new Set([
		"Sachverhalt",
		"Verbindende Merkmale",
		"Merkmale, die die neuen Websites mit der Kampagne verbinden",
		"Websites",
		"Neue Websites",
		"Ermittlungsansätze und Datensicherung",
		"Ermittlungsansätze und Datensicherung, nach Staaten",
		"Beweismittel",
		"Weiteres Vorgehen",
	]);

	for (const block of adaptedBody.split(/\n{2,}/)) {
		const trimmed = block.trim();
		if (!trimmed) continue;
		const lines = trimmed.split("\n");
		const first = lines[0]!.trim();
		if (sectionHeadings.has(first)) {
			builder.heading(first);
			for (const restLine of lines.slice(1)) {
				const l = restLine.trim();
				if (!l) continue;
				if (l.startsWith("- ")) builder.bullet(l.slice(2));
				else if (l.startsWith("https://")) builder.paragraph(l, { font: "mono", size: 8.5 });
				else builder.paragraph(l);
			}
			continue;
		}
		if (first.startsWith("Mit freundlichen Grüßen")) {
			builder.spacer(6);
			builder.paragraph("Mit freundlichen Grüßen");
			builder.spacer(6);
			builder.paragraph(params.complainant.name, { font: "bold", size: 10.5 });
			builder.paragraph(SERVICE, { size: 9.5 });
			for (const addr of params.complainant.addressLines) builder.paragraph(addr, { size: 9.5 });
			if (params.complainant.phone) builder.paragraph(`Telefon: ${params.complainant.phone}`, { size: 9.5 });
			builder.spacer(4);
			builder.paragraph(
				"Einfach signiert (§ 32a Abs. 3, Abs. 4 Nr. 4 StPO) durch Übermittlung über Mein Justizpostfach (BundID / sicherer Übermittlungsweg).",
				{ size: 8.5, color: COLOR_MUTED },
			);
			continue;
		}
		for (const line of lines) {
			const l = line.trim();
			if (!l) continue;
			if (l.startsWith("- ")) builder.bullet(l.slice(2));
			else if (l.startsWith("https://")) builder.paragraph(l, { font: "mono", size: 8.5 });
			else builder.paragraph(l);
		}
	}

	const bytes = await builder.finish();
	return { kind: "complaint", fileName, mimeType: "application/pdf", bytes, sha256: sha256Hex(bytes) };
}

function indicatorCategoryLabel(kind: DossierIndicator["kind"]): string {
	switch (kind) {
		case "operator_server":
			return "Betreiber-Server / Exfiltrationskanal";
		case "payment_receiver":
			return "Zahlungsempfänger";
		case "delivery_command":
			return "Ausführungsbefehl (Malware)";
		case "kit_fingerprint":
			return "Phishing-Kit / Vorlage";
		case "origin_ip":
			return "Ursprungs-Server (IP)";
		default:
			return "Technischer Indikator";
	}
}

async function generateSitesIndicatorsPdf(params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	const { dossier, complainant } = params;
	const fileName = mjpPdfFilename("sites_indicators", dossier.campaignId);
	const builder = await ErvvPdfBuilder.create({
		title: `Anlage 02: Seiten und Indikatoren – Kampagne ${dossier.campaignId}`,
		subject: `Seitenliste, Beweis-Prüfsummen und Indikatoren der Phishing-Kampagne ${dossier.campaignId}`,
		author: complainant.name,
		headerLabel: `Anlage 02: Seiten und Indikatoren – Kampagne ${dossier.campaignId} (${params.caseTag})`,
		footerLeft: `${SERVICE} · ${fileName} · ${germanDate(dossier.generatedAt)}`,
	});

	builder.titleBlock(
		"Anlage 02: Gemeldete Websites, Prüfsummen und Indikatoren",
		`Kampagne ${dossier.campaignId} · ${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"} · ${dossier.indicators.length} Indikatoren · Stand ${germanDateTime(dossier.generatedAt)}`,
	);

	builder.metaTable([
		["Kampagnen-Übersicht", publicCampaignUrl(dossier.campaignId)],
		["Beweisarchiv (ZIP)", publicEvidenceUrl(dossier.campaignId)],
		["Zeitraum", `${germanDateTime(dossier.firstSeenAt)} bis ${germanDateTime(dossier.lastSeenAt)}`],
		["Nachgeahmte Marken", dossier.impersonates.length ? dossier.impersonates.join(", ") : "nicht zugeordnet"],
		["Abgefragte Daten", dossier.dataRequested.length ? dossier.dataRequested.join(", ") : "keine Eingabefelder erkannt"],
	]);

	builder.heading(`1. Gemeldete Websites (${dossier.sites.length})`);
	for (const [index, site] of dossier.sites.entries()) {
		builder.subheading(`${index + 1}. ${site.host}`);
		builder.paragraph(`URL: ${site.url}`, { font: "mono", size: 8.5, indent: 6 });
		const metaParts = [
			`Erfasst: ${germanDateTime(site.firstSeenAt)}`,
			site.registeredAt ? `Registriert: ${germanDate(site.registeredAt)}` : undefined,
			site.registrar ? `Registrar: ${site.registrar}` : undefined,
			site.impersonates.length ? `Marke: ${site.impersonates.join(", ")}` : undefined,
		].filter(Boolean);
		builder.paragraph(metaParts.join(" · "), { size: 8.5, indent: 6, color: COLOR_MUTED });

		const dnsParts = [
			site.dns.a.length ? `A: ${site.dns.a.join(", ")}` : undefined,
			site.dns.aaaa.length ? `AAAA: ${site.dns.aaaa.join(", ")}` : undefined,
			site.dns.ns.length ? `NS: ${site.dns.ns.join(", ")}` : undefined,
		].filter(Boolean);
		if (dnsParts.length) {
			builder.paragraph(`DNS: ${dnsParts.join(" | ")}`, { font: "mono", size: 8, indent: 6 });
		}

		if (site.reports.length) {
			builder.paragraph("Anbieter-Meldungen:", { font: "bold", size: 8.5, indent: 6 });
			for (const report of site.reports) {
				const parts = [
					report.provider,
					report.contact ? `<${report.contact}>` : undefined,
					`Status: ${report.status}`,
					report.reportedAt ? `gemeldet: ${germanDateTime(report.reportedAt)}` : undefined,
					report.confirmationId ? `Ticket: ${report.confirmationId}` : undefined,
				].filter(Boolean);
				builder.bullet(parts.join(" · "), { size: 8.5, indent: 12 });
			}
		}

		if (site.evidence.length) {
			builder.paragraph("Beweisdateien (SHA-256):", { font: "bold", size: 8.5, indent: 6 });
			for (const file of site.evidence) {
				builder.bullet(`${file.name} (${file.kind}, ${file.size} B) – SHA-256: ${file.sha256}`, { font: "mono", size: 7.5, indent: 12 });
			}
		}
		builder.spacer(4);
	}

	builder.heading(`2. Verbindende und technische Indikatoren (${dossier.indicators.length})`);
	if (dossier.indicators.length === 0) {
		builder.paragraph("Keine technischen Indikatoren hinterlegt.");
	} else {
		for (const indicator of dossier.indicators) {
			const tag = indicator.links ? "[Verbindend]" : "[Technisch]";
			builder.subheading(`${tag} ${indicatorCategoryLabel(indicator.kind)}`);
			builder.paragraph(describeIndicator(indicator), { size: 9, indent: 6 });
			builder.paragraph(`Wert: ${indicator.value} · Betroffene Websites (${indicator.sites.length}): ${indicator.sites.join(", ")}`, {
				font: "mono",
				size: 7.8,
				indent: 6,
				color: COLOR_MUTED,
			});
		}
	}

	const bytes = await builder.finish();
	return { kind: "sites_indicators", fileName, mimeType: "application/pdf", bytes, sha256: sha256Hex(bytes) };
}

async function generateProvidersPreservationPdf(params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	const { dossier, complainant } = params;
	const fileName = mjpPdfFilename("providers_preservation", dossier.campaignId);
	const grouped = sortInfrastructureDeFirst(dossier.infrastructure);

	const builder = await ErvvPdfBuilder.create({
		title: `Anlage 03: Anbieter und Herausgabe – Kampagne ${dossier.campaignId}`,
		subject: `Infrastruktur nach Staaten, EU e-Evidence-Adressaten und Sicherungskontakte der Kampagne ${dossier.campaignId}`,
		author: complainant.name,
		headerLabel: `Anlage 03: Anbieter und Herausgabe – Kampagne ${dossier.campaignId} (${params.caseTag})`,
		footerLeft: `${SERVICE} · ${fileName} · ${germanDate(dossier.generatedAt)}`,
	});

	builder.titleBlock(
		"Anlage 03: Anbieter-Infrastruktur, Rechtsgrundlagen und Herausgabe",
		`Kampagne ${dossier.campaignId} · ${dossier.infrastructure.length} Anbieter in ${grouped.length} ${grouped.length === 1 ? "Staat/Gruppe" : "Staaten/Gruppen"} (Deutschland vorangestellt)`,
	);

	builder.calloutBox(
		"Systematik dieser Anlage",
		[
			"Die Anbieter sind nach dem Staat geordnet, in dem die Gesellschaft sitzt, die Kunden-, Vertrags-, Zahlungs- und Zugriffsdaten hält. Deutschland (DE) steht stets an erster Stelle (§§ 95, 100j StPO), gefolgt von EU-Mitgliedstaaten (Europäische Herausgabeanordnung nach VO (EU) 2023/1543 – EU e-Evidence) und Drittstaaten (Budapest-Konvention Art. 29 / Rechtshilfe).",
			`Vollständiges Beweisarchiv mit länderspezifischen englischen Anhängen: ${publicEvidenceUrl(dossier.campaignId)}`,
		],
		grouped[0]?.code === "DE" ? "de" : "neutral",
	);

	if (grouped.length === 0) {
		builder.paragraph("Für diese Kampagne wurden noch keine Anbieter-Infrastrukturdaten ermittelt.");
	} else {
		for (const { code, nodes } of grouped) {
			const headingTitle = code ? `${countryName(code).de} (${code})` : "Staat nicht ermittelt";
			builder.heading(headingTitle);
			if (code) {
				for (const route of countryRoutes(code)) {
					builder.paragraph(route.de, { size: 9, color: COLOR_ACCENT });
				}
				const direct = directComplaint(code);
				if (direct) {
					builder.paragraph(`Hinweis direkter Weg vor Ort: ${direct.de}`, { size: 8.5, color: COLOR_MUTED });
				}
			}
			for (const node of nodes) {
				builder.subheading(`${ROLE_LABEL[node.role].de}: ${nodeHolder(node, "de")}`);
				const details = [
					node.resources.length ? `Ressourcen: ${node.resources.join(", ")}` : undefined,
					node.hosts?.length ? `Domains am Origin: ${node.hosts.join(", ")}` : undefined,
					node.serverCountry && node.serverCountry !== node.country ? `Serverstandort: ${countryName(node.serverCountry).de} (${node.serverCountry})` : undefined,
					node.networkCountry && node.networkCountry !== node.country ? `Netz registriert in: ${countryName(node.networkCountry).de} (${node.networkCountry})` : undefined,
					node.contacts.length ? `Abuse-/Sicherungskontakt: ${node.contacts.join(", ")}` : undefined,
				].filter(Boolean);
				if (details.length) {
					builder.paragraph(details.join(" · "), { font: "mono", size: 8, indent: 6 });
				}
				if (node.lead?.facts.de) {
					builder.paragraph(`Behörden- & Aufbewahrungshinweis: ${node.lead.facts.de}`, { size: 8.8, indent: 6 });
				}
				if (code === "DE" && (node.role === "hosting" || node.role === "operator_server")) {
					builder.paragraph(
						"Ermittlungsansatz DE: Bestands- und Zahlungsdatenabfrage (§ 100j StPO / § 95 StPO) beim deutschen Anbieter; zudem Klärung, ob der Account von den Tätern angelegt oder ein Kundenserver kompromittiert wurde.",
						{ size: 8.5, indent: 6, color: COLOR_BORDER_DE },
					);
				}
				if (node.sites.length) {
					builder.paragraph(`Betroffene URLs (${node.sites.length}): ${node.sites.join(", ")}`, { font: "mono", size: 7.5, indent: 6, color: COLOR_MUTED });
				}
				builder.spacer(3);
			}
		}
	}

	const bytes = await builder.finish();
	return { kind: "providers_preservation", fileName, mimeType: "application/pdf", bytes, sha256: sha256Hex(bytes) };
}

export async function generateCampaignMjpPdf(kind: MjpPdfKind, params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	switch (kind) {
		case "complaint":
			return generateComplaintPdf(params);
		case "sites_indicators":
			return generateSitesIndicatorsPdf(params);
		case "providers_preservation":
			return generateProvidersPreservationPdf(params);
	}
}

/**
 * Generates the 3 individual ERVV-compliant PDFs for a Mein Justizpostfach filing.
 * Never wraps them in a ZIP archive.
 */
export async function generateCampaignMjpPdfs(params: MjpPdfParams): Promise<GeneratedMjpPdf[]> {
	return Promise.all([
		generateComplaintPdf(params),
		generateSitesIndicatorsPdf(params),
		generateProvidersPreservationPdf(params),
	]);
}
