import { rgb, type RGB } from "pdf-lib";

/** A4 Portrait geometry in PDF points (1 pt = 1/72 inch). */
export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;
export const MARGIN_X = 44;
export const MARGIN_TOP = 48;
export const MARGIN_BOTTOM = 48;
export const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2; // 507.28 pt

function hex(value: string): RGB {
	const clean = value.replace("#", "");
	const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
	const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
	const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
	return rgb(r, g, b);
}

export const COLORS = {
	navy: hex("#0f172a"),
	navyMid: hex("#1e3a5f"),
	navySoft: hex("#334155"),
	text: hex("#1e293b"),
	muted: hex("#64748b"),
	mutedLight: hex("#94a3b8"),

	white: hex("#ffffff"),
	surfaceLight: hex("#f8fafc"),
	surfaceAlt: hex("#f1f5f9"),
	surfaceDeep: hex("#e2e8f0"),

	border: hex("#cbd5e1"),
	borderLight: hex("#e2e8f0"),

	emeraldBg: hex("#ecfdf5"),
	emeraldBorder: hex("#10b981"),
	emeraldText: hex("#065f46"),
	emeraldBar: hex("#059669"),

	amberBg: hex("#fffbeb"),
	amberBorder: hex("#f59e0b"),
	amberText: hex("#92400e"),
	amberBar: hex("#d97706"),

	redBg: hex("#fef2f2"),
	redBorder: hex("#ef4444"),
	redText: hex("#991b1b"),
	redBar: hex("#dc2626"),

	blueBg: hex("#eff6ff"),
	blueBorder: hex("#3b82f6"),
	blueText: hex("#1e40af"),
	blueBar: hex("#2563eb"),

	slateBg: hex("#f1f5f9"),
	slateBorder: hex("#94a3b8"),
	slateText: hex("#334155"),
	slateBar: hex("#64748b"),
} as const;

export type BadgeTone = "emerald" | "amber" | "red" | "blue" | "slate" | "navy";

export const BADGE_STYLES: Readonly<Record<BadgeTone, { bg: RGB; border: RGB; text: RGB }>> = {
	emerald: { bg: COLORS.emeraldBg, border: COLORS.emeraldBorder, text: COLORS.emeraldText },
	amber: { bg: COLORS.amberBg, border: COLORS.amberBorder, text: COLORS.amberText },
	red: { bg: COLORS.redBg, border: COLORS.redBorder, text: COLORS.redText },
	blue: { bg: COLORS.blueBg, border: COLORS.blueBorder, text: COLORS.blueText },
	slate: { bg: COLORS.slateBg, border: COLORS.slateBorder, text: COLORS.slateText },
	navy: { bg: COLORS.navyMid, border: COLORS.navy, text: COLORS.white },
};
