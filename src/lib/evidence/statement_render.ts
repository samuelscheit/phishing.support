import { PDFDocument, PDFString, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import sharp from "sharp";

import { escapeHtml } from "../util/html";
import { asRecord } from "../util/values";
import {
	formatLicenseVerificationProof,
	LICENSE_VERIFICATION_EVIDENCE_NAME,
	readLicenseVerificationEvidence,
} from "../license_verification/report";

const FONT = "DejaVu Sans, Liberation Sans, Arial, Helvetica, sans-serif";
const MONO = "DejaVu Sans Mono, Liberation Mono, Menlo, Consolas, monospace";

export type StatementSection = {
	heading: string;
	text: string;
	monospace?: boolean;
};

export type StatementDocument = {
	title: string;
	subtitle?: string;
	body: string;
	sections?: readonly StatementSection[];
};

const WINANSI_REPLACEMENTS: Readonly<Record<string, string>> = {
	"\u2013": "-",
	"\u2014": "-",
	"\u2015": "-",
	"\u2212": "-",
	"\u2018": "'",
	"\u2019": "'",
	"\u201a": ",",
	"\u201c": "\"",
	"\u201d": "\"",
	"\u2026": "...",
	"\u2022": "*",
	"\u00a0": " ",
	"\u00d7": "x",
	"\u2192": "->",
	"\u2190": "<-",
};

/** Map text to printable ASCII/Latin-1 safe for pdf-lib's StandardFonts WinAnsi encoding. */
export function toWinAnsi(text: string): string {
	let out = "";
	for (const character of text) {
		const mapped = WINANSI_REPLACEMENTS[character];
		if (mapped !== undefined) {
			out += mapped;
			continue;
		}
		const code = character.codePointAt(0)!;
		if (code >= 0xff01 && code <= 0xff5e) {
			out += String.fromCodePoint(code - 0xfee0);
		} else if (code === 0x3000) {
			out += " ";
		} else if (code === 0x09) {
			out += "    ";
		} else if (code === 0x0a || (code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff)) {
			out += character;
		} else if (code >= 0x20) {
			out += "?";
		}
	}
	return out;
}

/** Remove ASCII control characters (except LF/tab) so SVG/XML rendering never fails. */
function cleanText(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "    ")
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function wrapByMeasure(line: string, measure: (value: string) => number, maxWidth: number): string[] {
	if (!line) return [""];
	const words = line.split(" ");
	const lines: string[] = [];
	let current = "";
	const pushChunked = (word: string) => {
		let chunk = "";
		for (const char of word) {
			if (chunk && measure(chunk + char) > maxWidth) {
				lines.push(chunk);
				chunk = char;
			} else {
				chunk += char;
			}
		}
		if (chunk) current = chunk;
	};
	for (const word of words) {
		const candidate = current ? `${current} ${word}` : word;
		if (measure(candidate) <= maxWidth) {
			current = candidate;
			continue;
		}
		if (current) {
			lines.push(current);
			current = "";
		}
		if (measure(word) <= maxWidth) current = word;
		else pushChunked(word);
	}
	if (current) lines.push(current);
	return lines;
}

function wrapPdfLine(line: string, font: PDFFont, fontSize: number, maxWidth: number): string[] {
	return wrapByMeasure(line, (value) => font.widthOfTextAtSize(value, fontSize), maxWidth);
}

const URL_TOKEN_PATTERN = /(https?:\/\/[^\s<>'"`]+)/gi;

type StyledSegment = { text: string; url?: string };

/** Split a single line into plain text and clickable URL segments, trimming trailing sentence punctuation from URLs. */
function splitUrlSegments(line: string): StyledSegment[] {
	const segments: StyledSegment[] = [];
	let cursor = 0;
	for (const match of line.matchAll(URL_TOKEN_PATTERN)) {
		const start = match.index ?? 0;
		const raw = match[0]!;
		const cleaned = raw.replace(/[),.;!?]+$/, "");
		const trailing = raw.slice(cleaned.length);
		if (start > cursor) segments.push({ text: line.slice(cursor, start) });
		if (/^https?:\/\/[^\s]+$/i.test(cleaned)) {
			segments.push({ text: cleaned, url: cleaned });
		} else {
			segments.push({ text: cleaned });
		}
		if (trailing) segments.push({ text: trailing });
		cursor = start + raw.length;
	}
	if (cursor < line.length) segments.push({ text: line.slice(cursor) });
	return segments.length ? segments : [{ text: line }];
}

function addPdfLinkAnnotation(doc: PDFDocument, page: PDFPage, rect: [number, number, number, number], url: string): void {
	const annotation = doc.context.register(
		doc.context.obj({
			Type: "Annot",
			Subtype: "Link",
			Rect: rect,
			Border: [0, 0, 0],
			A: {
				Type: "Action",
				S: "URI",
				URI: PDFString.of(url),
			},
		}),
	);
	page.node.addAnnot(annotation);
}

/**
 * Wrap a paragraph into lines of styled segments so even long URLs split across
 * lines preserve their full clickable target URL on every wrapped chunk.
 */
function wrapPdfSegments(paragraph: string, font: PDFFont, fontSize: number, maxWidth: number): StyledSegment[][] {
	if (!paragraph) return [[]];
	const tokens: StyledSegment[] = [];
	for (const seg of splitUrlSegments(paragraph)) {
		if (seg.url) {
			tokens.push(seg);
			continue;
		}
		// Keep whitespace boundaries explicit so words wrap cleanly without merging around URLs.
		for (const part of seg.text.split(/(\s+)/)) {
			if (part) tokens.push({ text: part });
		}
	}
	const lines: StyledSegment[][] = [];
	let current: StyledSegment[] = [];
	let currentWidth = 0;

	const flush = () => {
		while (current.length && !current[0]!.url && /^\s+$/.test(current[0]!.text)) current.shift();
		while (current.length && !current.at(-1)!.url && /^\s+$/.test(current.at(-1)!.text)) current.pop();
		lines.push(current);
		current = [];
		currentWidth = 0;
	};

	for (const token of tokens) {
		if (!token.url && /^\s+$/.test(token.text) && current.length === 0) continue;
		const tokenWidth = font.widthOfTextAtSize(token.text, fontSize);
		if (currentWidth + tokenWidth <= maxWidth) {
			current.push(token);
			currentWidth += tokenWidth;
			continue;
		}
		if (current.length > 0) flush();
		if (!token.url && /^\s+$/.test(token.text)) continue;
		if (tokenWidth <= maxWidth) {
			current.push(token);
			currentWidth = tokenWidth;
			continue;
		}
		let chunk = "";
		for (const char of token.text) {
			if (chunk && font.widthOfTextAtSize(chunk + char, fontSize) > maxWidth) {
				lines.push([{ text: chunk, ...(token.url ? { url: token.url } : {}) }]);
				chunk = char;
			} else {
				chunk += char;
			}
		}
		if (chunk) {
			current.push({ text: chunk, ...(token.url ? { url: token.url } : {}) });
			currentWidth = font.widthOfTextAtSize(chunk, fontSize);
		}
	}
	if (current.length > 0) flush();
	return lines;
}

/**
 * Render a written abuse statement and optional technical evidence sections
 * as a clean multi-page A4 PDF with clickable URI link annotations (for
 * providers accepting PDF documents, e.g. GNAME's `zmwj` upload slot).
 */
export async function renderStatementPdf(document: StatementDocument): Promise<Buffer> {
	const doc = await PDFDocument.create();
	doc.setProducer("phishing.support (pdf-lib)");
	const regular = await doc.embedFont(StandardFonts.Helvetica);
	const bold = await doc.embedFont(StandardFonts.HelveticaBold);
	const mono = await doc.embedFont(StandardFonts.Courier);
	const pageWidth = 595.28;
	const pageHeight = 841.89;
	const margin = 48;
	const maxWidth = pageWidth - margin * 2;
	const titleSize = 13;
	const subtitleSize = 9;
	const headingSize = 11;
	const bodySize = 10;
	const monoSize = 8.5;
	const lineHeight = 14;
	const monoLineHeight = 12;
	const linkColor = rgb(0.09, 0.34, 0.72);

	let page = doc.addPage([pageWidth, pageHeight]);
	let y = pageHeight - margin;

	const ensureSpace = (needed: number) => {
		if (y - needed < margin) {
			page = doc.addPage([pageWidth, pageHeight]);
			y = pageHeight - margin;
		}
	};

	const drawWrapped = (raw: string, font: PDFFont, size: number, step: number, color: ReturnType<typeof rgb>, linkify = true) => {
		const normalized = toWinAnsi(cleanText(raw)).trimEnd();
		for (const paragraph of normalized.split("\n")) {
			const lines: StyledSegment[][] = linkify
				? wrapPdfSegments(paragraph, font, size, maxWidth)
				: wrapPdfLine(paragraph, font, size, maxWidth).map((text): StyledSegment[] => (text ? [{ text }] : []));
			for (const segments of lines) {
				ensureSpace(step);
				let x = margin;
				for (const segment of segments) {
					if (!segment.text) continue;
					const width = font.widthOfTextAtSize(segment.text, size);
					const segColor = segment.url ? linkColor : color;
					page.drawText(segment.text, { x, y, size, font, color: segColor });
					if (segment.url) {
						page.drawLine({
							start: { x, y: y - 1.5 },
							end: { x: x + width, y: y - 1.5 },
							thickness: 0.6,
							color: linkColor,
						});
						addPdfLinkAnnotation(doc, page, [x, y - 2, x + width, y + size], segment.url);
					}
					x += width;
				}
				y -= step;
			}
		}
	};

	drawWrapped(document.title, bold, titleSize, 18, rgb(0.08, 0.1, 0.14), false);
	if (document.subtitle?.trim()) {
		drawWrapped(document.subtitle, regular, subtitleSize, 13, rgb(0.38, 0.42, 0.48), false);
	}
	y -= 8;

	if (document.body.trim()) {
		drawWrapped(document.body.trim(), regular, bodySize, lineHeight, rgb(0.15, 0.15, 0.15), true);
	}

	for (const section of document.sections ?? []) {
		if (!section.text.trim()) continue;
		y -= 10;
		ensureSpace(32);
		drawWrapped(section.heading, bold, headingSize, 16, rgb(0.08, 0.1, 0.14), false);
		y -= 2;
		drawWrapped(
			section.text.trim(),
			section.monospace ? mono : regular,
			section.monospace ? monoSize : bodySize,
			section.monospace ? monoLineHeight : lineHeight,
			rgb(0.15, 0.15, 0.15),
			true,
		);
	}

	return Buffer.from(await doc.save());
}

type VisualRow =
	| { kind: "heading"; text: string }
	| { kind: "body"; text: string }
	| { kind: "code"; text: string }
	| { kind: "spacer"; height: number };

const PNG_WIDTH = 1200;
const PNG_HEIGHT = 1600;
const PNG_MARGIN_X = 56;
const PNG_HEADER_HEIGHT = 108;
const PNG_FOOTER_HEIGHT = 48;
const PNG_CONTENT_TOP = PNG_HEADER_HEIGHT + 28;
const PNG_CONTENT_BOTTOM = PNG_HEIGHT - PNG_FOOTER_HEIGHT - 20;
const PNG_CONTENT_WIDTH = PNG_WIDTH - PNG_MARGIN_X * 2;

const BODY_FONT_SIZE = 16;
const BODY_LINE_HEIGHT = 24;
const HEADING_FONT_SIZE = 19;
const HEADING_LINE_HEIGHT = 30;
const CODE_FONT_SIZE = 13.5;
const CODE_LINE_HEIGHT = 20;

/** Approximate character width in px for wrapping SVG text without clipping (conservative for DejaVu Sans / Mono). */
function approxCharWidth(character: string, fontSize: number, monospace: boolean): number {
	const code = character.codePointAt(0) ?? 32;
	// CJK / fullwidth glyphs are roughly 1 em wide.
	if (code >= 0x2e80) return fontSize * 1.02;
	if (monospace) return fontSize * 0.63;
	if ("ilI1.,:;'|! ".includes(character)) return fontSize * 0.36;
	if ("mwMW@#%&".includes(character)) return fontSize * 0.86;
	return fontSize * 0.6;
}

function approxWidth(text: string, fontSize: number, monospace: boolean): number {
	let width = 0;
	for (const char of text) width += approxCharWidth(char, fontSize, monospace);
	return width;
}

function rowHeight(row: VisualRow): number {
	switch (row.kind) {
		case "heading": return HEADING_LINE_HEIGHT;
		case "body": return BODY_LINE_HEIGHT;
		case "code": return CODE_LINE_HEIGHT;
		case "spacer": return row.height;
	}
}

function buildVisualRows(document: StatementDocument): VisualRow[] {
	const rows: VisualRow[] = [];
	const pushParagraphs = (raw: string, kind: "body" | "code") => {
		const fontSize = kind === "code" ? CODE_FONT_SIZE : BODY_FONT_SIZE;
		const monospace = kind === "code";
		const maxWidth = kind === "code" ? PNG_CONTENT_WIDTH - 32 : PNG_CONTENT_WIDTH;
		const lines = cleanText(raw).trimEnd().split("\n");
		for (const line of lines) {
			if (!line.trim()) {
				rows.push({ kind: "spacer", height: kind === "code" ? 10 : 12 });
				continue;
			}
			for (const wrapped of wrapByMeasure(line, (value) => approxWidth(value, fontSize, monospace), maxWidth)) {
				rows.push({ kind, text: wrapped });
			}
		}
	};

	if (document.body.trim()) {
		pushParagraphs(document.body.trim(), "body");
	}
	for (const section of document.sections ?? []) {
		if (!section.text.trim()) continue;
		if (rows.length > 0) rows.push({ kind: "spacer", height: 18 });
		for (const headingLine of wrapByMeasure(cleanText(section.heading).trim(), (value) => approxWidth(value, HEADING_FONT_SIZE, false), PNG_CONTENT_WIDTH)) {
			rows.push({ kind: "heading", text: headingLine });
		}
		rows.push({ kind: "spacer", height: 12 });
		pushParagraphs(section.text.trim(), section.monospace ? "code" : "body");
	}
	return rows;
}

function paginateRows(rows: readonly VisualRow[], maxPages: number): VisualRow[][] {
	const pages: VisualRow[][] = [];
	let current: VisualRow[] = [];
	let y = PNG_CONTENT_TOP;

	for (let index = 0; index < rows.length; index++) {
		const row = rows[index]!;
		const height = rowHeight(row);
		if (current.length === 0 && row.kind === "spacer") continue;
		// Keep a heading attached to at least one following row when possible.
		const lookahead = row.kind === "heading" && index + 1 < rows.length ? height + rowHeight(rows[index + 1]!) + 24 : height;
		if (y + lookahead > PNG_CONTENT_BOTTOM && current.length > 0) {
			pages.push(current);
			if (pages.length >= maxPages) break;
			current = [];
			y = PNG_CONTENT_TOP;
			if (row.kind === "spacer") continue;
		}
		if (y + height > PNG_CONTENT_BOTTOM) {
			if (pages.length + 1 >= maxPages) break;
			pages.push(current);
			current = [];
			y = PNG_CONTENT_TOP;
		}
		current.push(row);
		y += height;
	}
	if (current.length > 0 && pages.length < maxPages) pages.push(current);
	return pages;
}

function renderPageSvg(document: StatementDocument, rows: readonly VisualRow[], pageNumber: number, pageCount: number): string {
	const title = cleanText(document.title).trim();
	const subtitle = cleanText(document.subtitle ?? "Verified Abuse Evidence · phishing.support").trim();
	const elements: string[] = [
		`<rect width="${PNG_WIDTH}" height="${PNG_HEIGHT}" fill="#ffffff"/>`,
		`<rect width="${PNG_WIDTH}" height="${PNG_HEADER_HEIGHT}" fill="#0f172a"/>`,
		`<text x="${PNG_MARGIN_X}" y="48" font-family="${FONT}" font-size="22" font-weight="700" fill="#ffffff">${escapeHtml(title.slice(0, 95))}</text>`,
		`<text x="${PNG_MARGIN_X}" y="80" font-family="${FONT}" font-size="14" fill="#cbd5e1">${escapeHtml(subtitle.slice(0, 125))}</text>`,
	];

	// Group consecutive code rows into a shaded panel so technical evidence stands out cleanly.
	let y = PNG_CONTENT_TOP;
	let index = 0;
	while (index < rows.length) {
		const row = rows[index]!;
		if (row.kind === "code") {
			const startY = y;
			const codeLines: string[] = [];
			while (index < rows.length && (rows[index]!.kind === "code" || (rows[index]!.kind === "spacer" && rows[index + 1]?.kind === "code"))) {
				const item = rows[index]!;
				if (item.kind === "code") {
					codeLines.push(item.text);
					y += CODE_LINE_HEIGHT;
				} else if (item.kind === "spacer") {
					codeLines.push("");
					y += item.height;
				}
				index++;
			}
			const boxHeight = Math.max(CODE_LINE_HEIGHT + 16, y - startY + 14);
			elements.push(`<rect x="${PNG_MARGIN_X}" y="${startY - 6}" width="${PNG_CONTENT_WIDTH}" height="${boxHeight}" rx="8" fill="#f1f5f9" stroke="#cbd5e1" stroke-width="1"/>`);
			let lineY = startY + CODE_FONT_SIZE + 2;
			for (const codeLine of codeLines) {
				if (codeLine) {
					elements.push(`<text x="${PNG_MARGIN_X + 16}" y="${lineY}" font-family="${MONO}" font-size="${CODE_FONT_SIZE}" fill="#0f172a">${escapeHtml(codeLine)}</text>`);
				}
				lineY += codeLine ? CODE_LINE_HEIGHT : 10;
			}
			y += 12;
			continue;
		}
		if (row.kind === "heading") {
			elements.push(`<text x="${PNG_MARGIN_X}" y="${y + HEADING_FONT_SIZE}" font-family="${FONT}" font-size="${HEADING_FONT_SIZE}" font-weight="700" fill="#0f172a">${escapeHtml(row.text)}</text>`);
			elements.push(`<line x1="${PNG_MARGIN_X}" y1="${y + HEADING_FONT_SIZE + 7}" x2="${PNG_WIDTH - PNG_MARGIN_X}" y2="${y + HEADING_FONT_SIZE + 7}" stroke="#e2e8f0" stroke-width="1"/>`);
			y += HEADING_LINE_HEIGHT;
		} else if (row.kind === "body") {
			elements.push(`<text x="${PNG_MARGIN_X}" y="${y + BODY_FONT_SIZE}" font-family="${FONT}" font-size="${BODY_FONT_SIZE}" fill="#1e293b">${escapeHtml(row.text)}</text>`);
			y += BODY_LINE_HEIGHT;
		} else {
			y += row.height;
		}
		index++;
	}

	elements.push(`<line x1="${PNG_MARGIN_X}" y1="${PNG_HEIGHT - PNG_FOOTER_HEIGHT}" x2="${PNG_WIDTH - PNG_MARGIN_X}" y2="${PNG_HEIGHT - PNG_FOOTER_HEIGHT}" stroke="#e2e8f0" stroke-width="1"/>`);
	elements.push(`<text x="${PNG_MARGIN_X}" y="${PNG_HEIGHT - 18}" font-family="${FONT}" font-size="13" fill="#64748b">Generated by phishing.support</text>`);
	elements.push(`<text x="${PNG_WIDTH - PNG_MARGIN_X}" y="${PNG_HEIGHT - 18}" text-anchor="end" font-family="${FONT}" font-size="13" fill="#64748b">Page ${pageNumber} of ${pageCount}</text>`);

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${PNG_WIDTH}" height="${PNG_HEIGHT}">${elements.join("")}</svg>`;
}

/**
 * Render a written abuse statement and optional technical evidence sections
 * as readable PNG document sheets (for screenshot-only forms such as GNAME's
 * `ymjt` supplement form, or visual evidence cards alongside page captures).
 */
export async function renderStatementPngPages(
	document: StatementDocument,
	options: { maxPages?: number; maxBytesPerPage?: number } = {},
): Promise<Buffer[]> {
	const maxPages = Math.max(1, options.maxPages ?? 4);
	const maxBytesPerPage = options.maxBytesPerPage ?? 2 * 1024 * 1024;
	const rows = buildVisualRows(document);
	if (rows.length === 0) return [];
	const pages = paginateRows(rows, maxPages);
	const out: Buffer[] = [];
	for (let index = 0; index < pages.length; index++) {
		const svg = renderPageSvg(document, pages[index]!, index + 1, pages.length);
		let png = await sharp(Buffer.from(svg)).png({ compressionLevel: 9, palette: true }).toBuffer();
		if (png.byteLength > maxBytesPerPage) {
			png = await sharp(Buffer.from(svg)).resize({ width: 960 }).png({ compressionLevel: 9, palette: true }).toBuffer();
		}
		if (png.byteLength <= maxBytesPerPage) out.push(png);
	}
	return out;
}

const MAX_EXCERPT_CHARS = 1_800;

function readJsonRecord(buffer: Buffer): Record<string, unknown> | undefined {
	try {
		return asRecord(JSON.parse(buffer.toString("utf8")));
	} catch {
		return undefined;
	}
}

function stringList(value: unknown, limit = 12): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim())
		.slice(0, limit);
}

/**
 * Build human-readable technical evidence sections from structured JSON report
 * artifacts (`hidden-frame-*.json`, `offered-download-*.json`, etc.) and case
 * metadata so image-only or PDF-only registrar forms still receive concrete
 * technical proof (hidden iframe URLs, SHA-256 hashes, C2 URLs, code excerpts).
 */
export function buildTechnicalEvidenceSections(params: {
	caseUrl?: string | null;
	target?: string | null;
	observedUrls?: readonly string[];
	userAgent?: string | null;
	attachments?: ReadonlyArray<{ filename: string; mimeType: string; content: Buffer }>;
}): StatementSection[] {
	const sections: StatementSection[] = [];
	const metaLines: string[] = [];
	if (params.target?.trim()) metaLines.push(`Reported Target: ${params.target.trim()}`);
	if (params.caseUrl?.trim()) metaLines.push(`Public Case Record (RFC 3161 timestamped): ${params.caseUrl.trim()}`);
	for (const url of (params.observedUrls ?? []).slice(0, 8)) {
		if (url.trim()) metaLines.push(`Observed URL: ${url.trim()}`);
	}
	if (params.userAgent?.trim()) metaLines.push(`Captured User-Agent: ${params.userAgent.trim()}`);
	if (metaLines.length > 0) {
		sections.push({ heading: "Case Reference & Indicators", text: metaLines.join("\n"), monospace: true });
	}

	for (const attachment of params.attachments ?? []) {
		if (attachment.mimeType !== "application/json") continue;
		const data = readJsonRecord(attachment.content);
		if (!data) continue;

		if (/^hidden-frame-/i.test(attachment.filename)) {
			const lines: string[] = [];
			if (typeof data.url === "string") lines.push(`Hidden Frame URL: ${data.url}`);
			if (typeof data.hiddenBy === "string") lines.push(`Hidden Mechanism: ${data.hiddenBy}`);
			if (typeof data.sha256 === "string") lines.push(`Document SHA-256: ${data.sha256}`);
			const byteSize = typeof data.size === "number" ? data.size : typeof data.bytes === "number" ? data.bytes : undefined;
			if (byteSize !== undefined) lines.push(`Document Size: ${byteSize} bytes`);
			if (typeof data.userAgent === "string" && data.userAgent.trim() && data.userAgent.trim() !== params.userAgent?.trim()) {
				lines.push(`Captured User-Agent: ${data.userAgent}`);
			}
			const signals = asRecord(data.signals);
			const platforms = stringList(signals?.platformGate ?? signals?.platformChecks);
			if (platforms.length) lines.push(`Platform Gate Checks: ${platforms.join(", ")}`);
			if (signals?.runsFetchedCode === true) lines.push("Executes Remote Code: yes (eval / dynamic execution)");
			for (const url of stringList(signals?.stageUrls)) lines.push(`Remote Stage URL: ${url}`);
			if (Array.isArray(signals?.dataUploads)) {
				for (const item of signals.dataUploads.slice(0, 12)) {
					if (typeof item === "string" && item.trim()) {
						lines.push(`Exfiltration / Upload URL: ${item.trim()}`);
						continue;
					}
					const upload = asRecord(item);
					if (typeof upload?.url === "string" && upload.url.trim()) {
						const dataLabels = stringList(upload.data, 8);
						const tag = dataLabels.length ? ` (${dataLabels.join(", ")})` : "";
						const observed = upload.observed === true ? " [observed in capture]" : "";
						lines.push(`Exfiltration / Upload URL: ${upload.url.trim()}${tag}${observed}`);
					}
				}
			}
			if (lines.length) {
				sections.push({ heading: "Hidden Frame / Drive-By Exploit Evidence", text: lines.join("\n"), monospace: true });
			}
			const source = typeof data.source === "string"
				? data.source
				: typeof data.body === "string"
					? data.body
					: typeof data.excerpt === "string"
						? data.excerpt
						: undefined;
			if (source?.trim()) {
				const trimmed = source.trim();
				const excerpt = trimmed.length > MAX_EXCERPT_CHARS ? `${trimmed.slice(0, MAX_EXCERPT_CHARS)}\n... [truncated; full source in case record]` : trimmed;
				sections.push({ heading: "Captured Hidden-Frame Source Excerpt", text: excerpt, monospace: true });
			}
			continue;
		}

		if (/^offered-download-/i.test(attachment.filename)) {
			const lines: string[] = [];
			if (typeof data.fileName === "string") lines.push(`Offered File: ${data.fileName}`);
			if (typeof data.url === "string") lines.push(`Download URL: ${data.url}`);
			if (typeof data.storeUrl === "string") lines.push(`Store Listing URL: ${data.storeUrl}`);
			if (typeof data.pageUrl === "string") lines.push(`Referrer Page: ${data.pageUrl}`);
			if (typeof data.sha256 === "string") lines.push(`File SHA-256: ${data.sha256}`);
			const byteSize = typeof data.sizeBytes === "number" ? data.sizeBytes : typeof data.bytes === "number" ? data.bytes : undefined;
			if (byteSize !== undefined) lines.push(`File Size: ${byteSize} bytes`);
			if (typeof data.contentType === "string") lines.push(`Content-Type: ${data.contentType}`);
			const inspection = asRecord(data.inspection);
			if (typeof inspection?.format === "string") lines.push(`Detected Format: ${inspection.format}`);
			if (typeof inspection?.signature === "string") lines.push(`Code Signature: ${inspection.signature}`);
			const ext = asRecord(inspection?.browserExtension);
			if (ext && typeof ext.name === "string") {
				lines.push(`Browser Extension: ${ext.name}${typeof ext.extensionId === "string" ? ` (${ext.extensionId})` : ""}`);
				const perms = stringList(ext.permissions, 12);
				if (perms.length) lines.push(`Permissions: ${perms.join(", ")}`);
			}
			if (Array.isArray(inspection?.scannerVerdicts)) {
				const verdicts = inspection.scannerVerdicts
					.map((entry) => asRecord(entry))
					.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry.provider === "string" && typeof entry.verdict === "string"))
					.map((entry) => `${entry.provider}: ${entry.verdict}`);
				if (verdicts.length) lines.push(`Scanner Verdicts: ${verdicts.join(", ")}`);
			}
			for (const endpoint of stringList(inspection?.endpoints, 10)) lines.push(`Referenced Endpoint: ${endpoint}`);
			if (lines.length) {
				sections.push({ heading: "Malicious Download Evidence", text: lines.join("\n"), monospace: true });
			}
			if (Array.isArray(inspection?.excerpts) && inspection.excerpts.length > 0) {
				const excerptLines = inspection.excerpts
					.slice(0, 6)
					.map((entry) => asRecord(entry))
					.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry.text === "string"))
					.map((entry) => `[${String(entry.file ?? "file")}:${String(entry.line ?? "?")}] ${String(entry.text).trim()}`);
				if (excerptLines.length) {
					const combined = excerptLines.join("\n\n");
					sections.push({
						heading: "Malicious Download Code Excerpts",
						text: combined.length > MAX_EXCERPT_CHARS ? `${combined.slice(0, MAX_EXCERPT_CHARS)}\n... [truncated]` : combined,
						monospace: true,
					});
				}
			}
			continue;
		}

		if (attachment.filename === LICENSE_VERIFICATION_EVIDENCE_NAME) {
			const doc = readLicenseVerificationEvidence(attachment.content);
			if (doc?.result.impersonationConfirmed) {
				const proof = formatLicenseVerificationProof(doc.result);
				if (proof) {
					sections.push({
						heading: "Regulator & Corporate License Impersonation Verification",
						text: proof,
						monospace: true,
					});
				}
			}
		}
	}

	return sections;
}
