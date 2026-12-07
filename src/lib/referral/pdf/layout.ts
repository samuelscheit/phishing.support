import { PDFDocument, StandardFonts, type PDFFont, type PDFImage, type PDFPage, type RGB } from "pdf-lib";

import { BADGE_STYLES, COLORS, CONTENT_WIDTH, MARGIN_BOTTOM, MARGIN_TOP, MARGIN_X, PAGE_HEIGHT, PAGE_WIDTH, type BadgeTone } from "./theme";
import { toWinAnsiSafe } from "./types";

export type FontKind = "regular" | "bold" | "italic" | "mono" | "monoBold";

export type TableColumn = {
	header: string;
	width: number;
	align?: "left" | "right";
};

export type TableCellInput =
	| string
	| {
			text?: string;
			subtext?: string;
			badge?: { label: string; tone: BadgeTone };
			font?: FontKind;
			subFont?: FontKind;
			size?: number;
			subSize?: number;
			color?: RGB;
			subColor?: RGB;
	  };

export type Din5008LetterheadOptions = {
	brandTitle: string;
	brandSubtitle: string;
	senderReturnLine: string;
	recipientLines: readonly string[];
	metaTitle: string;
	metaRows: ReadonlyArray<[string, string]>;
	docBadge: string;
	docBadgeTone?: BadgeTone;
	title: string;
	subtitle: string;
};

export type AnnexHeaderOptions = {
	badge: string;
	title: string;
	subtitle: string;
	metaPairs?: ReadonlyArray<[string, string]>;
};

export class DossierPdfBuilder {
	readonly doc: PDFDocument;
	readonly regular: PDFFont;
	readonly bold: PDFFont;
	readonly italic: PDFFont;
	readonly mono: PDFFont;
	readonly monoBold: PDFFont;

	private page: PDFPage;
	private y: number;
	private readonly headerLeft: string;
	private readonly headerRight: string;
	private readonly footerLeft: string;

	private constructor(
		doc: PDFDocument,
		fonts: { regular: PDFFont; bold: PDFFont; italic: PDFFont; mono: PDFFont; monoBold: PDFFont },
		meta: { headerLeft: string; headerRight: string; footerLeft: string },
	) {
		this.doc = doc;
		this.regular = fonts.regular;
		this.bold = fonts.bold;
		this.italic = fonts.italic;
		this.mono = fonts.mono;
		this.monoBold = fonts.monoBold;
		this.headerLeft = toWinAnsiSafe(meta.headerLeft);
		this.headerRight = toWinAnsiSafe(meta.headerRight);
		this.footerLeft = toWinAnsiSafe(meta.footerLeft);
		this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
		this.y = PAGE_HEIGHT - MARGIN_TOP;
	}

	static async create(meta: {
		title: string;
		subject: string;
		author: string;
		headerLeft: string;
		headerRight: string;
		footerLeft: string;
	}): Promise<DossierPdfBuilder> {
		const doc = await PDFDocument.create();
		// Strict ERVV compliance: searchable standard fonts, clean metadata, no encryption, no JavaScript.
		doc.setTitle(toWinAnsiSafe(meta.title));
		doc.setSubject(toWinAnsiSafe(meta.subject));
		doc.setAuthor(toWinAnsiSafe(meta.author));
		doc.setCreator("phishing.support ERVV PDF Generator");
		doc.setProducer("phishing.support (pdf-lib)");
		doc.setCreationDate(new Date());

		const [regular, bold, italic, mono, monoBold] = await Promise.all([
			doc.embedFont(StandardFonts.Helvetica),
			doc.embedFont(StandardFonts.HelveticaBold),
			doc.embedFont(StandardFonts.HelveticaOblique),
			doc.embedFont(StandardFonts.Courier),
			doc.embedFont(StandardFonts.CourierBold),
		]);

		return new DossierPdfBuilder(doc, { regular, bold, italic, mono, monoBold }, meta);
	}

	get currentPage(): PDFPage {
		return this.page;
	}

	get cursorY(): number {
		return this.y;
	}

	setCursorY(nextY: number): void {
		this.y = nextY;
	}

	get remainingHeight(): number {
		return this.y - (MARGIN_BOTTOM + 14);
	}

	font(kind: FontKind = "regular"): PDFFont {
		switch (kind) {
			case "bold":
				return this.bold;
			case "italic":
				return this.italic;
			case "mono":
				return this.mono;
			case "monoBold":
				return this.monoBold;
			default:
				return this.regular;
		}
	}

	addPage(): PDFPage {
		this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
		this.y = PAGE_HEIGHT - MARGIN_TOP - 10;
		return this.page;
	}

	ensureSpace(neededHeight: number): boolean {
		if (this.y - neededHeight >= MARGIN_BOTTOM + 14) return false;
		this.addPage();
		return true;
	}

	spacer(height = 8): void {
		this.y -= height;
	}

	wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
		const safe = toWinAnsiSafe(text);
		if (!safe) return [""];
		const limit = Math.max(24, maxWidth);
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
				if (font.widthOfTextAtSize(candidate, size) <= limit) {
					current = candidate;
					continue;
				}
				if (current) lines.push(current);
				if (font.widthOfTextAtSize(word, size) <= limit) {
					current = word;
				} else {
					let chunk = "";
					for (const ch of word) {
						const next = chunk + ch;
						if (font.widthOfTextAtSize(next, size) > limit && chunk) {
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

	measureText(text: string, kind: FontKind, size: number): number {
		return this.font(kind).widthOfTextAtSize(toWinAnsiSafe(text), size);
	}

	drawTopAccentBar(): void {
		// Split navy + slate-blue top bar across the entire page top edge.
		this.page.drawRectangle({
			x: 0,
			y: PAGE_HEIGHT - 6,
			width: PAGE_WIDTH * 0.72,
			height: 6,
			color: COLORS.navy,
		});
		this.page.drawRectangle({
			x: PAGE_WIDTH * 0.72,
			y: PAGE_HEIGHT - 6,
			width: PAGE_WIDTH * 0.28,
			height: 6,
			color: COLORS.navyMid,
		});
	}

	/** Draws a crisp pill-style badge with top-left at `(x, topY)`. Returns `{ width, height }`. */
	drawBadge(
		x: number,
		topY: number,
		label: string,
		tone: BadgeTone = "slate",
		options: { size?: number; maxWidth?: number; padX?: number; height?: number } = {},
	): { width: number; height: number } {
		const size = options.size ?? 7;
		const padX = options.padX ?? 5.5;
		const height = options.height ?? size + 6;
		const style = BADGE_STYLES[tone];
		let safe = toWinAnsiSafe(label).trim();
		const maxTextW = options.maxWidth ? Math.max(16, options.maxWidth - padX * 2) : undefined;
		if (maxTextW && this.bold.widthOfTextAtSize(safe, size) > maxTextW) {
			while (safe.length > 2 && this.bold.widthOfTextAtSize(`${safe}…`, size) > maxTextW) {
				safe = safe.slice(0, -1);
			}
			safe = `${safe}…`;
		}
		const textW = this.bold.widthOfTextAtSize(safe, size);
		const width = textW + padX * 2;
		const rectY = topY - height;
		this.page.drawRectangle({
			x,
			y: rectY,
			width,
			height,
			color: style.bg,
			borderColor: style.border,
			borderWidth: 0.65,
		});
		const baselineY = rectY + (height - size * 0.72) / 2;
		this.page.drawText(safe, {
			x: x + padX,
			y: baselineY,
			size,
			font: this.bold,
			color: style.text,
		});
		return { width, height };
	}

	/**
	 * DIN-5008-inspired formal letterhead on Page 1 of `01_Strafanzeige` / `01_Nachtrag`.
	 */
	drawDin5008Letterhead(opts: Din5008LetterheadOptions): void {
		this.drawTopAccentBar();
		const topY = PAGE_HEIGHT - 24;

		// Top brand strip
		this.page.drawText(toWinAnsiSafe(opts.brandTitle), {
			x: MARGIN_X,
			y: topY - 12,
			size: 12.5,
			font: this.bold,
			color: COLORS.navy,
		});
		const brandSub = toWinAnsiSafe(opts.brandSubtitle);
		const brandSubW = this.regular.widthOfTextAtSize(brandSub, 8);
		this.page.drawText(brandSub, {
			x: PAGE_WIDTH - MARGIN_X - brandSubW,
			y: topY - 11,
			size: 8,
			font: this.regular,
			color: COLORS.muted,
		});
		const ruleY = topY - 20;
		this.page.drawLine({
			start: { x: MARGIN_X, y: ruleY },
			end: { x: PAGE_WIDTH - MARGIN_X, y: ruleY },
			thickness: 0.75,
			color: COLORS.border,
		});

		const colsTopY = ruleY - 12;
		const leftColW = 248;
		const gap = 16;
		const rightColX = MARGIN_X + leftColW + gap;
		const rightColW = CONTENT_WIDTH - leftColW - gap;

		// Left column: DIN-5008 return line + recipient address block
		let leftY = colsTopY;
		const returnLines = this.wrapText(opts.senderReturnLine, this.regular, 6.8, leftColW);
		for (const line of returnLines) {
			this.page.drawText(line, { x: MARGIN_X, y: leftY - 7, size: 6.8, font: this.regular, color: COLORS.muted });
			leftY -= 9.5;
		}
		this.page.drawLine({
			start: { x: MARGIN_X, y: leftY - 1 },
			end: { x: MARGIN_X + leftColW - 10, y: leftY - 1 },
			thickness: 0.45,
			color: COLORS.border,
		});
		leftY -= 11;

		this.page.drawText("EMPFÄNGER", { x: MARGIN_X, y: leftY - 6, size: 6.5, font: this.bold, color: COLORS.muted });
		leftY -= 12;
		for (const [idx, rawLine] of opts.recipientLines.entries()) {
			const f = idx === 0 ? this.bold : this.regular;
			const sz = idx === 0 ? 9.5 : 8.8;
			const wrapped = this.wrapText(rawLine, f, sz, leftColW);
			for (const line of wrapped) {
				this.page.drawText(line, { x: MARGIN_X, y: leftY - sz, size: sz, font: f, color: idx === 0 ? COLORS.navy : COLORS.text });
				leftY -= sz * 1.32;
			}
		}

		// Right column: shaded metadata summary box
		const metaPadX = 8;
		const metaPadY = 8;
		const labelW = 62;
		const valW = rightColW - metaPadX * 2 - labelW - 6;
		const preparedMeta = opts.metaRows.map(([label, value]) => ({
			label: toWinAnsiSafe(label),
			lines: this.wrapText(value, this.regular, 7.2, valW),
		}));
		const metaContentH = preparedMeta.reduce((acc, row) => acc + Math.max(1, row.lines.length) * 9.8 + 3.2, 0);
		const metaBoxH = metaPadY * 2 + 13 + metaContentH;
		const metaBoxBottomY = colsTopY - metaBoxH;

		this.page.drawRectangle({
			x: rightColX,
			y: metaBoxBottomY,
			width: rightColW,
			height: metaBoxH,
			color: COLORS.surfaceLight,
			borderColor: COLORS.border,
			borderWidth: 0.75,
		});
		// Subtle left accent bar on metadata box
		this.page.drawRectangle({
			x: rightColX,
			y: metaBoxBottomY,
			width: 2.5,
			height: metaBoxH,
			color: COLORS.navyMid,
		});

		let rightY = colsTopY - metaPadY;
		this.page.drawText(toWinAnsiSafe(opts.metaTitle.toUpperCase()), {
			x: rightColX + metaPadX + 2,
			y: rightY - 7,
			size: 7,
			font: this.bold,
			color: COLORS.navyMid,
		});
		rightY -= 14;
		for (const row of preparedMeta) {
			this.page.drawText(row.label, {
				x: rightColX + metaPadX + 2,
				y: rightY - 7.2,
				size: 7.1,
				font: this.bold,
				color: COLORS.muted,
			});
			let lineY = rightY - 7.2;
			for (const line of row.lines) {
				this.page.drawText(line, {
					x: rightColX + metaPadX + 2 + labelW + 4,
					y: lineY,
					size: 7.2,
					font: this.regular,
					color: COLORS.text,
				});
				lineY -= 9.8;
			}
			rightY -= Math.max(1, row.lines.length) * 9.8 + 3.2;
		}

		// Subject & Document Title Banner below both columns
		const afterColsY = Math.min(leftY - 8, metaBoxBottomY - 12);
		const titleLines = this.wrapText(opts.title, this.bold, 15.5, CONTENT_WIDTH - 24);
		const subLines = this.wrapText(opts.subtitle, this.regular, 8.8, CONTENT_WIDTH - 24);
		const bannerH = 10 + 14 + titleLines.length * 19 + subLines.length * 12 + 10;
		const bannerBottomY = afterColsY - bannerH;

		this.page.drawRectangle({
			x: MARGIN_X,
			y: bannerBottomY,
			width: CONTENT_WIDTH,
			height: bannerH,
			color: COLORS.navy,
		});
		let bY = afterColsY - 10;
		this.drawBadge(MARGIN_X + 12, bY, opts.docBadge, opts.docBadgeTone ?? "blue", { size: 6.8, height: 13 });
		bY -= 18;
		for (const line of titleLines) {
			this.page.drawText(line, { x: MARGIN_X + 12, y: bY - 13, size: 15.5, font: this.bold, color: COLORS.white });
			bY -= 19;
		}
		for (const line of subLines) {
			this.page.drawText(line, { x: MARGIN_X + 12, y: bY - 8, size: 8.8, font: this.regular, color: COLORS.borderLight });
			bY -= 12;
		}

		this.y = bannerBottomY - 14;
	}

	/** Clean executive header banner for Anlage 02 and Anlage 03. */
	drawAnnexHeader(opts: AnnexHeaderOptions): void {
		this.drawTopAccentBar();
		const topY = PAGE_HEIGHT - 26;
		const titleLines = this.wrapText(opts.title, this.bold, 14.5, CONTENT_WIDTH - 24);
		const subLines = this.wrapText(opts.subtitle, this.regular, 8.8, CONTENT_WIDTH - 24);
		const bannerH = 11 + 16 + titleLines.length * 18 + subLines.length * 12 + 10;
		const bannerBottomY = topY - bannerH;

		this.page.drawRectangle({
			x: MARGIN_X,
			y: bannerBottomY,
			width: CONTENT_WIDTH,
			height: bannerH,
			color: COLORS.navy,
		});

		let bY = topY - 10;
		this.drawBadge(MARGIN_X + 12, bY, opts.badge, "blue", { size: 7, height: 13.5 });
		bY -= 18;
		for (const line of titleLines) {
			this.page.drawText(line, { x: MARGIN_X + 12, y: bY - 12, size: 14.5, font: this.bold, color: COLORS.white });
			bY -= 18;
		}
		for (const line of subLines) {
			this.page.drawText(line, { x: MARGIN_X + 12, y: bY - 8, size: 8.8, font: this.regular, color: COLORS.borderLight });
			bY -= 12;
		}

		this.y = bannerBottomY - 10;

		if (opts.metaPairs?.length) {
			this.drawKeyValueBox(opts.metaPairs);
		}
	}

	drawKeyValueBox(rows: ReadonlyArray<[string, string]>, options: { labelWidth?: number; monoValues?: boolean } = {}): void {
		const padX = 10;
		const padY = 8;
		const labelW = options.labelWidth ?? 120;
		const valW = CONTENT_WIDTH - padX * 2 - labelW - 10;
		const valFont = options.monoValues ? this.mono : this.regular;
		const valSize = options.monoValues ? 7.8 : 8.4;

		const measured = rows.map(([label, value]) => ({
			label: toWinAnsiSafe(label),
			lines: this.wrapText(value, valFont, valSize, valW),
		}));
		const totalH = padY * 2 + measured.reduce((sum, r) => sum + Math.max(1, r.lines.length) * 11.2 + 3.5, 0) - 2;
		this.ensureSpace(totalH + 8);

		const topY = this.y;
		const bottomY = topY - totalH;
		this.page.drawRectangle({
			x: MARGIN_X,
			y: bottomY,
			width: CONTENT_WIDTH,
			height: totalH,
			color: COLORS.surfaceLight,
			borderColor: COLORS.border,
			borderWidth: 0.7,
		});

		let cy = topY - padY;
		for (const row of measured) {
			this.page.drawText(row.label, {
				x: MARGIN_X + padX,
				y: cy - 8.2,
				size: 8,
				font: this.bold,
				color: COLORS.muted,
			});
			let ly = cy - 8.2;
			for (const line of row.lines) {
				this.page.drawText(line, {
					x: MARGIN_X + padX + labelW + 8,
					y: ly,
					size: valSize,
					font: valFont,
					color: COLORS.text,
				});
				ly -= 11.2;
			}
			cy -= Math.max(1, row.lines.length) * 11.2 + 3.5;
		}
		this.y = bottomY - 10;
	}

	/** Numbered section heading with pill tag, hairline rule, and orphan protection. */
	drawSectionHeading(sectionTag: string, title: string, subtitle?: string): void {
		const tagW = sectionTag ? this.bold.widthOfTextAtSize(toWinAnsiSafe(sectionTag), 7.5) + 12 : 0;
		const titleW = CONTENT_WIDTH - (tagW ? tagW + 8 : 0);
		const titleLines = this.wrapText(title, this.bold, 11.5, titleW);
		const subLines = subtitle ? this.wrapText(subtitle, this.regular, 8.2, CONTENT_WIDTH) : [];
		const headerH = Math.max(17, titleLines.length * 14.5) + (subLines.length ? subLines.length * 11 + 2 : 0) + 12;

		// Ensure heading stays glued to its following table, timeline rail, or country banner.
		this.ensureSpace(headerH + 115);
		this.y -= 5;

		const startY = this.y;
		let titleX = MARGIN_X;
		if (sectionTag) {
			const badge = this.drawBadge(MARGIN_X, startY, sectionTag, "navy", { size: 7.5, height: 15, padX: 6 });
			titleX = MARGIN_X + badge.width + 8;
		}

		let ty = startY - 11.5;
		for (const line of titleLines) {
			this.page.drawText(line, { x: titleX, y: ty, size: 11.5, font: this.bold, color: COLORS.navy });
			ty -= 14.5;
		}

		let afterTitleY = Math.min(startY - 17, ty + 11);
		if (subLines.length) {
			afterTitleY -= 2;
			for (const line of subLines) {
				this.page.drawText(line, { x: MARGIN_X, y: afterTitleY - 7.5, size: 8.2, font: this.regular, color: COLORS.muted });
				afterTitleY -= 11;
			}
		}

		const ruleY = afterTitleY - 3;
		this.page.drawLine({
			start: { x: MARGIN_X, y: ruleY },
			end: { x: PAGE_WIDTH - MARGIN_X, y: ruleY },
			thickness: 0.75,
			color: COLORS.border,
		});
		this.y = ruleY - 10;
	}

	drawSubheading(title: string, badge?: { label: string; tone: BadgeTone }): void {
		const badgeSpace = badge ? 110 : 0;
		const lines = this.wrapText(title, this.bold, 9.8, CONTENT_WIDTH - badgeSpace);
		const h = lines.length * 13 + 8;
		this.ensureSpace(h + 36);
		this.y -= 2;

		const topY = this.y;
		let cy = topY - 9.5;
		for (const line of lines) {
			this.page.drawText(line, { x: MARGIN_X, y: cy, size: 9.8, font: this.bold, color: COLORS.navyMid });
			cy -= 13;
		}
		if (badge) {
			const labelW = Math.min(110, this.bold.widthOfTextAtSize(toWinAnsiSafe(badge.label), 7) + 12);
			this.drawBadge(PAGE_WIDTH - MARGIN_X - labelW, topY + 1, badge.label, badge.tone, { size: 7, maxWidth: 115 });
		}
		this.y = Math.min(topY - 15, cy + 9) - 3;
	}

	drawParagraph(
		text: string,
		options: { font?: FontKind; size?: number; indent?: number; color?: RGB; spaceAfter?: number; lineHeightFactor?: number } = {},
	): void {
		const f = this.font(options.font ?? "regular");
		const size = options.size ?? 9;
		const indent = options.indent ?? 0;
		const color = options.color ?? COLORS.text;
		const lineH = size * (options.lineHeightFactor ?? 1.4);
		const lines = this.wrapText(text, f, size, CONTENT_WIDTH - indent);
		for (const line of lines) {
			this.ensureSpace(lineH + 2);
			if (line) {
				this.page.drawText(line, { x: MARGIN_X + indent, y: this.y - size * 0.85, size, font: f, color });
			}
			this.y -= lineH;
		}
		this.y -= options.spaceAfter ?? 5;
	}

	drawBullet(
		text: string,
		options: { font?: FontKind; size?: number; indent?: number; color?: RGB; markerColor?: RGB } = {},
	): void {
		const f = this.font(options.font ?? "regular");
		const size = options.size ?? 8.8;
		const indent = options.indent ?? 10;
		const color = options.color ?? COLORS.text;
		const markerColor = options.markerColor ?? COLORS.navyMid;
		const lineH = size * 1.38;
		const lines = this.wrapText(text, f, size, CONTENT_WIDTH - indent - 10);
		for (const [idx, line] of lines.entries()) {
			this.ensureSpace(lineH + 2);
			if (idx === 0) {
				this.page.drawCircle({
					x: MARGIN_X + indent + 2.5,
					y: this.y - size * 0.55,
					size: 1.7,
					color: markerColor,
				});
			}
			if (line) {
				this.page.drawText(line, { x: MARGIN_X + indent + 10, y: this.y - size * 0.85, size, font: f, color });
			}
			this.y -= lineH;
		}
		this.y -= 2.5;
	}

	/** Framed callout card with 3pt left semantic accent stripe. */
	drawCalloutBox(title: string, paragraphs: readonly string[], tone: BadgeTone = "slate"): void {
		const style = BADGE_STYLES[tone];
		const padX = 11;
		const padY = 9;
		const innerW = CONTENT_WIDTH - padX * 2 - 4;
		const titleLines = this.wrapText(title, this.bold, 9.4, innerW);
		const bodyBlocks = paragraphs.map((p) => this.wrapText(p, this.regular, 8.5, innerW));
		const totalLines = titleLines.length + bodyBlocks.reduce((sum, b) => sum + b.length, 0);
		const boxH = padY * 2 + titleLines.length * 13 + bodyBlocks.reduce((sum, b) => sum + b.length * 11.8 + 3.5, 0) - 2;

		// Very large callout gracefully degrades so it never overflows a page.
		if (boxH > PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM - 80 || totalLines > 44) {
			this.drawSubheading(title);
			for (const p of paragraphs) this.drawParagraph(p, { size: 8.6 });
			return;
		}

		this.ensureSpace(boxH + 8);
		const topY = this.y;
		const bottomY = topY - boxH;
		this.page.drawRectangle({
			x: MARGIN_X,
			y: bottomY,
			width: CONTENT_WIDTH,
			height: boxH,
			color: style.bg,
			borderColor: style.border,
			borderWidth: 0.65,
		});
		this.page.drawRectangle({
			x: MARGIN_X,
			y: bottomY,
			width: 3,
			height: boxH,
			color: style.border,
		});

		let cy = topY - padY;
		for (const line of titleLines) {
			this.page.drawText(line, { x: MARGIN_X + padX + 2, y: cy - 8.5, size: 9.4, font: this.bold, color: style.text });
			cy -= 13;
		}
		for (const block of bodyBlocks) {
			for (const line of block) {
				this.page.drawText(line, { x: MARGIN_X + padX + 2, y: cy - 8, size: 8.5, font: this.regular, color: COLORS.text });
				cy -= 11.8;
			}
			cy -= 3.5;
		}
		this.y = bottomY - 10;
	}

	/**
	 * Full-featured multi-column table with shaded navy header, zebra striping,
	 * per-cell wrapping & badges, and automatic header repetition across page breaks.
	 */
	drawTable(options: {
		columns: readonly TableColumn[];
		rows: ReadonlyArray<ReadonlyArray<TableCellInput>>;
		emptyMessage?: string;
		compact?: boolean;
		headerBg?: RGB;
		headerTextColor?: RGB;
	}): void {
		const { columns, rows } = options;
		if (!rows.length) {
			if (options.emptyMessage) {
				this.drawParagraph(options.emptyMessage, { size: 8.5, color: COLORS.muted, font: "italic" });
			}
			return;
		}

		// Normalize column widths to exact CONTENT_WIDTH so borders align cleanly.
		const rawTotal = columns.reduce((s, c) => s + c.width, 0);
		const scale = rawTotal > 0 ? CONTENT_WIDTH / rawTotal : 1;
		const colWidths = columns.map((c) => c.width * scale);
		const padX = options.compact ? 4.5 : 6;
		const padY = options.compact ? 4.5 : 6;
		const defaultSize = options.compact ? 7.5 : 8;
		const defaultSubSize = options.compact ? 6.8 : 7.2;
		const headerBg = options.headerBg ?? COLORS.navyMid;
		const headerTextColor = options.headerTextColor ?? COLORS.white;

		const headerLinesPerCol = columns.map((col, idx) =>
			this.wrapText(col.header, this.bold, 7.6, Math.max(16, colWidths[idx]! - padX * 2)),
		);
		const maxHeaderLines = Math.max(1, ...headerLinesPerCol.map((l) => l.length));
		const headerH = maxHeaderLines * 10 + 9;

		const measureRow = (row: ReadonlyArray<TableCellInput>) => {
			const prepared = columns.map((_, idx) => {
				const rawCell = row[idx] ?? "";
				const cell = typeof rawCell === "string" ? { text: rawCell } : rawCell;
				const f = this.font(cell.font ?? "regular");
				const sz = cell.size ?? defaultSize;
				const subF = this.font(cell.subFont ?? "regular");
				const subSz = cell.subSize ?? defaultSubSize;
				const maxW = Math.max(16, colWidths[idx]! - padX * 2);
				const mainLines = cell.text ? this.wrapText(cell.text, f, sz, maxW) : [];
				const subLines = cell.subtext ? this.wrapText(cell.subtext, subF, subSz, maxW) : [];
				const badgeH = cell.badge ? 13 : 0;
				const textH = mainLines.length * (sz * 1.32);
				const subH = subLines.length ? subLines.length * (subSz * 1.32) + 2 : 0;
				const badgeGap = cell.badge && (mainLines.length || subLines.length) ? 3 : 0;
				const contentH = badgeH + badgeGap + textH + subH;
				return { cell, f, sz, subF, subSz, mainLines, subLines, contentH, maxW };
			});
			const rowH = Math.max(16, ...prepared.map((p) => p.contentH)) + padY * 2;
			return { prepared, rowH };
		};

		const measuredRows = rows.map(measureRow);

		const drawHeader = () => {
			const topY = this.y;
			const bottomY = topY - headerH;
			this.page.drawRectangle({
				x: MARGIN_X,
				y: bottomY,
				width: CONTENT_WIDTH,
				height: headerH,
				color: headerBg,
			});
			let x = MARGIN_X;
			for (const [idx, lines] of headerLinesPerCol.entries()) {
				const w = colWidths[idx]!;
				const col = columns[idx]!;
				let ly = topY - 5.5 - 7;
				for (const line of lines) {
					const textW = this.bold.widthOfTextAtSize(line, 7.6);
					const drawX = col.align === "right" ? x + w - padX - textW : x + padX;
					this.page.drawText(line, { x: drawX, y: ly, size: 7.6, font: this.bold, color: headerTextColor });
					ly -= 10;
				}
				x += w;
			}
			this.y = bottomY;
		};

		// Keep header + first row together.
		const firstRowH = measuredRows[0]!.rowH;
		this.ensureSpace(Math.min(headerH + firstRowH + 6, PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM - 20));
		drawHeader();

		for (const [rowIdx, measured] of measuredRows.entries()) {
			const { prepared, rowH } = measured;
			if (this.y - rowH < MARGIN_BOTTOM + 14) {
				this.addPage();
				drawHeader();
			}
			const topY = this.y;
			const bottomY = topY - rowH;
			const bgColor = rowIdx % 2 === 1 ? COLORS.surfaceLight : COLORS.white;
			this.page.drawRectangle({
				x: MARGIN_X,
				y: bottomY,
				width: CONTENT_WIDTH,
				height: rowH,
				color: bgColor,
			});
			// Bottom row divider
			this.page.drawLine({
				start: { x: MARGIN_X, y: bottomY },
				end: { x: PAGE_WIDTH - MARGIN_X, y: bottomY },
				thickness: 0.45,
				color: COLORS.borderLight,
			});

			let x = MARGIN_X;
			for (const [colIdx, p] of prepared.entries()) {
				const w = colWidths[colIdx]!;
				const col = columns[colIdx]!;
				let cy = topY - padY;

				if (p.cell.badge) {
					this.drawBadge(x + padX, cy, p.cell.badge.label, p.cell.badge.tone, {
						size: 6.5,
						height: 11.5,
						padX: 4.5,
						maxWidth: p.maxW,
					});
					cy -= 14.5;
				}

				for (const line of p.mainLines) {
					if (line) {
						const tw = p.f.widthOfTextAtSize(line, p.sz);
						const drawX = col.align === "right" ? x + w - padX - tw : x + padX;
						this.page.drawText(line, {
							x: drawX,
							y: cy - p.sz * 0.85,
							size: p.sz,
							font: p.f,
							color: p.cell.color ?? COLORS.text,
						});
					}
					cy -= p.sz * 1.32;
				}

				if (p.subLines.length) {
					cy -= 1.5;
					for (const line of p.subLines) {
						if (line) {
							const tw = p.subF.widthOfTextAtSize(line, p.subSz);
							const drawX = col.align === "right" ? x + w - padX - tw : x + padX;
							this.page.drawText(line, {
								x: drawX,
								y: cy - p.subSz * 0.85,
								size: p.subSz,
								font: p.subF,
								color: p.cell.subColor ?? COLORS.muted,
							});
						}
						cy -= p.subSz * 1.32;
					}
				}
				x += w;
			}
			// Outer left/right subtle frame lines for the row
			this.page.drawLine({
				start: { x: MARGIN_X, y: topY },
				end: { x: MARGIN_X, y: bottomY },
				thickness: 0.45,
				color: COLORS.borderLight,
			});
			this.page.drawLine({
				start: { x: PAGE_WIDTH - MARGIN_X, y: topY },
				end: { x: PAGE_WIDTH - MARGIN_X, y: bottomY },
				thickness: 0.45,
				color: COLORS.borderLight,
			});

			this.y = bottomY;
		}
		this.y -= 10;
	}

	/** Helper for embedding a framed image with subtle drop-shadow inside custom cards. */
	drawFramedImage(image: PDFImage, x: number, bottomY: number, width: number, height: number): void {
		// Subtle cool-gray shadow offset
		this.page.drawRectangle({
			x: x + 2,
			y: bottomY - 2,
			width,
			height,
			color: COLORS.surfaceDeep,
		});
		// White backing
		this.page.drawRectangle({
			x,
			y: bottomY,
			width,
			height,
			color: COLORS.white,
		});
		this.page.drawImage(image, { x, y: bottomY, width, height });
		this.page.drawRectangle({
			x,
			y: bottomY,
			width,
			height,
			borderColor: COLORS.border,
			borderWidth: 0.75,
		});
	}

	/** Finalizes headers, footers, page numbers, and returns ERVV-compliant PDF bytes. */
	async finish(): Promise<Uint8Array> {
		const pages = this.doc.getPages();
		const total = pages.length;

		for (const [index, page] of pages.entries()) {
			// Running header on pages 2+
			if (index > 0) {
				page.drawText(this.headerLeft, {
					x: MARGIN_X,
					y: PAGE_HEIGHT - 27,
					size: 7.5,
					font: this.bold,
					color: COLORS.navyMid,
				});
				const rightW = this.regular.widthOfTextAtSize(this.headerRight, 7.5);
				page.drawText(this.headerRight, {
					x: PAGE_WIDTH - MARGIN_X - rightW,
					y: PAGE_HEIGHT - 27,
					size: 7.5,
					font: this.regular,
					color: COLORS.muted,
				});
				page.drawLine({
					start: { x: MARGIN_X, y: PAGE_HEIGHT - 33 },
					end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - 33 },
					thickness: 0.5,
					color: COLORS.border,
				});
			}

			// Running footer on all pages
			const footerRuleY = MARGIN_BOTTOM - 6;
			page.drawLine({
				start: { x: MARGIN_X, y: footerRuleY },
				end: { x: PAGE_WIDTH - MARGIN_X, y: footerRuleY },
				thickness: 0.5,
				color: COLORS.border,
			});
			page.drawText(this.footerLeft, {
				x: MARGIN_X,
				y: footerRuleY - 12,
				size: 7.5,
				font: this.regular,
				color: COLORS.muted,
			});
			const pageLabel = `Seite ${index + 1} von ${total}`;
			const labelW = this.bold.widthOfTextAtSize(pageLabel, 7.5);
			page.drawText(pageLabel, {
				x: PAGE_WIDTH - MARGIN_X - labelW,
				y: footerRuleY - 12,
				size: 7.5,
				font: this.bold,
				color: COLORS.navyMid,
			});
		}

		return this.doc.save({ useObjectStreams: false });
	}
}
