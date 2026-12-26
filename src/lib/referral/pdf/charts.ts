import type { RGB } from "pdf-lib";

import { thirdPartyServiceOf } from "../../network/third_party_services";
import { countryName, isEuMemberState } from "../countries";
import type { Dossier } from "../dossier";
import { nodeHolder } from "../infrastructure";
import { DossierPdfBuilder } from "./layout";
import { classifyCampaignOffence } from "./offence";
import { COLORS, CONTENT_WIDTH, MARGIN_X, type BadgeTone } from "./theme";
import {
	extractOriginDisclosures,
	filterRelevantIndicators,
	filterRelevantInfrastructure,
	type CampaignMilestone,
	type OriginDisclosureLink,
	type ReportingStats,
} from "./timeline";
import { germanDateTimeShort, toWinAnsiSafe, truncateText } from "./types";

export type KpiCard = {
	label: string;
	value: string;
	subtext: string;
	tone: BadgeTone;
};

function accentBarColor(tone: BadgeTone): RGB {
	switch (tone) {
		case "emerald":
			return COLORS.emeraldBar;
		case "amber":
			return COLORS.amberBar;
		case "red":
			return COLORS.redBar;
		case "blue":
			return COLORS.blueBar;
		case "navy":
			return COLORS.navy;
		default:
			return COLORS.slateBar;
	}
}

function valueTextColor(tone: BadgeTone): RGB {
	switch (tone) {
		case "emerald":
			return COLORS.emeraldText;
		case "amber":
			return COLORS.amberText;
		case "red":
			return COLORS.redText;
		case "blue":
			return COLORS.blueText;
		default:
			return COLORS.navy;
	}
}

/**
 * 1. Executive KPI Strip: 4–5 crisp metric cards across CONTENT_WIDTH.
 */
export function drawKpiStrip(builder: DossierPdfBuilder, cards: readonly KpiCard[]): void {
	if (!cards.length) return;
	const gap = 7;
	const cardW = (CONTENT_WIDTH - gap * (cards.length - 1)) / cards.length;
	const cardH = 54;
	builder.ensureSpace(cardH + 10);

	const topY = builder.cursorY;
	const bottomY = topY - cardH;
	const page = builder.currentPage;

	for (const [idx, card] of cards.entries()) {
		const x = MARGIN_X + idx * (cardW + gap);
		// Card background & border
		page.drawRectangle({
			x,
			y: bottomY,
			width: cardW,
			height: cardH,
			color: COLORS.surfaceLight,
			borderColor: COLORS.border,
			borderWidth: 0.7,
		});
		// Top colored accent bar (2.5pt)
		page.drawRectangle({
			x,
			y: topY - 2.8,
			width: cardW,
			height: 2.8,
			color: accentBarColor(card.tone),
		});

		const innerW = cardW - 12;
		const label = toWinAnsiSafe(truncateText(card.label.toUpperCase(), 24));
		page.drawText(label, {
			x: x + 6,
			y: topY - 13,
			size: 6.2,
			font: builder.bold,
			color: COLORS.muted,
		});

		// Auto-fit value font size so long values never clip
		const valText = toWinAnsiSafe(card.value);
		let valSize = 14;
		while (valSize > 9.5 && builder.bold.widthOfTextAtSize(valText, valSize) > innerW) {
			valSize -= 0.8;
		}
		page.drawText(valText, {
			x: x + 6,
			y: topY - 30.5,
			size: valSize,
			font: builder.bold,
			color: valueTextColor(card.tone),
		});

		const subLines = builder.wrapText(card.subtext, builder.regular, 6.7, innerW).slice(0, 2);
		let sy = topY - 41.5;
		for (const line of subLines) {
			page.drawText(line, {
				x: x + 6,
				y: sy,
				size: 6.7,
				font: builder.regular,
				color: COLORS.muted,
			});
			sy -= 8.4;
		}
	}

	builder.setCursorY(bottomY - 12);
}

/**
 * 2. Attack & Infrastructure Flow Diagram:
 * Horizontal 5-stage vector diagram tailored to the actual offence & origin disclosures.
 */
export function drawAttackFlowDiagram(
	builder: DossierPdfBuilder,
	dossier: Dossier,
	originDisclosures: readonly OriginDisclosureLink[] = extractOriginDisclosures(dossier),
): void {
	const boxH = 114;
	builder.ensureSpace(boxH + 12);

	const topY = builder.cursorY;
	const bottomY = topY - boxH;
	const page = builder.currentPage;

	// Outer container
	page.drawRectangle({
		x: MARGIN_X,
		y: bottomY,
		width: CONTENT_WIDTH,
		height: boxH,
		color: COLORS.surfaceLight,
		borderColor: COLORS.border,
		borderWidth: 0.75,
	});

	// Header strip inside diagram
	page.drawRectangle({
		x: MARGIN_X,
		y: topY - 18,
		width: CONTENT_WIDTH,
		height: 18,
		color: COLORS.surfaceAlt,
	});
	page.drawLine({
		start: { x: MARGIN_X, y: topY - 18 },
		end: { x: MARGIN_X + CONTENT_WIDTH, y: topY - 18 },
		thickness: 0.5,
		color: COLORS.border,
	});
	page.drawText("TATABLAUF UND TECHNISCHE INFRASTRUKTURKETTE (ÜBERSICHT)", {
		x: MARGIN_X + 9,
		y: topY - 12.2,
		size: 7.2,
		font: builder.bold,
		color: COLORS.navyMid,
	});

	const offence = classifyCampaignOffence(dossier);
	const infra = filterRelevantInfrastructure(dossier.infrastructure);
	const indicators = filterRelevantIndicators(dossier.indicators);

	// Derive real stage summaries from dossier
	const brandSummary = dossier.impersonates.length
		? dossier.impersonates.slice(0, 2).join(", ")
		: offence.kind === "payment_scam"
			? "Irreführende Werbung"
			: "Täuschung / Köder";
	const fieldSummary = dossier.dataRequested.length
		? truncateText(dossier.dataRequested.slice(0, 3).join(", "), 40)
		: offence.kind === "payment_scam"
			? "Vorgetäuschtes Angebot / Abo"
			: offence.kind === "malware"
				? "Schadsoftware-Download"
				: "Formular- / Kontodaten";

	const sampleHosts = dossier.sites.slice(0, 2).map((s) => truncateText(s.host, 20));
	const moreSites = dossier.sites.length > 2 ? `+${dossier.sites.length - 2} weitere` : "";

	const cdnNodes = infra.filter((n) => n.role === "cdn");
	const cdnLabel = cdnNodes.length ? cdnNodes.map((n) => n.name.split(",")[0]).slice(0, 2).join(", ") : "Direkt (kein Schutzdienst)";
	const cdnCount = cdnNodes.length ? `${cdnNodes.length} Schutzdienst` : "Direktverbindung";
	const cdnDetail2 = originDisclosures.length
		? originDisclosures[0]!.method === "disclosed"
			? "Benannte Origin-Hoster"
			: "Origin nachgewiesen"
		: cdnNodes.length
			? "Verschleiert Server-IP"
			: "Server direkt sichtbar";

	const hostingNodes = infra.filter((n) => n.role === "hosting");
	const deHostCount = hostingNodes.filter((n) => n.country === "DE" || n.serverCountry === "DE").length;
	const euHostCount = hostingNodes.filter((n) => n.country && n.country !== "DE" && isEuMemberState(n.country)).length;
	const otherHostCount = Math.max(0, hostingNodes.length - deHostCount - euHostCount);
	const hostJurisdictions = [
		deHostCount ? `${deHostCount} DE` : undefined,
		euHostCount ? `${euHostCount} EU` : undefined,
		otherHostCount ? `${otherHostCount} Drittst.` : undefined,
	]
		.filter(Boolean)
		.join(" · ");
	const primaryOrigin = originDisclosures[0];
	const topHost = hostingNodes.find((n) => n.country === "DE") ?? hostingNodes[0];
	const hostLines: string[] = [];
	if (primaryOrigin) {
		hostLines.push(truncateText(primaryOrigin.originName, 24));
		hostLines.push(primaryOrigin.method === "disclosed" ? "Laut Cloudflare-Antwort" : "Direkter Servernachweis");
	} else if (topHost) {
		hostLines.push(truncateText(nodeHolder(topHost, "de"), 24));
	} else {
		hostLines.push("Ermittlung über CDN/DNS");
	}

	const exfilIndicators = indicators.filter((i) => i.kind === "operator_server" || i.kind === "payment_receiver");
	const exfilDests = dossier.sites.flatMap((s) =>
		s.dataDestinations.filter((d) => {
			if (d.brandOwned) return false;
			try {
				return !thirdPartyServiceOf(new URL(d.url).hostname);
			} catch {
				return true;
			}
		}),
	);
	const exfilKinds: string[] = [];
	if (exfilIndicators.some((i) => i.value.startsWith("telegram-bot:"))) exfilKinds.push("Telegram-Bot");
	if (exfilIndicators.some((i) => i.value.startsWith("discord-webhook:"))) exfilKinds.push("Discord-Webhook");
	if (exfilIndicators.some((i) => i.kind === "payment_receiver")) exfilKinds.push("IBAN / Zahlungskonto");
	if (exfilIndicators.some((i) => i.kind === "operator_server" && i.value.startsWith("host:"))) exfilKinds.push("Täter-Server");
	if (!exfilKinds.length && exfilDests.length) {
		exfilKinds.push(exfilDests.some((d) => !d.sameSite) ? "Externer Drittserver" : "Server der Seite");
	}
	const exfilLines = exfilKinds.length
		? exfilKinds.slice(0, 3)
		: offence.kind === "payment_scam"
			? ["Zahlungs- / Abo-Weiterleitung"]
			: ["Formular-Erfassung"];
	const exfilCount = exfilIndicators.length || exfilDests.length;

	const stages: Array<{
		step: string;
		title: string;
		metric: string;
		lines: string[];
		accent: RGB;
		fill: RGB;
	}> = [
		{
			step: "1",
			title: "Täuschung / Opfer",
			metric: truncateText(brandSummary, 16),
			lines: [fieldSummary],
			accent: COLORS.amberBar,
			fill: COLORS.amberBg,
		},
		{
			step: "2",
			title: offence.kpiSiteLabel,
			metric: `${dossier.sites.length} ${dossier.sites.length === 1 ? "Domain" : "Domains"}`,
			lines: [...sampleHosts, ...(moreSites ? [moreSites] : [])],
			accent: COLORS.redBar,
			fill: COLORS.redBg,
		},
		{
			step: "3",
			title: "Schutzdienst / CDN",
			metric: cdnCount,
			lines: [truncateText(cdnLabel, 22), cdnDetail2],
			accent: COLORS.blueBar,
			fill: COLORS.blueBg,
		},
		{
			step: "4",
			title: primaryOrigin ? "Origin-Hoster" : "Serverbetreiber",
			metric: hostJurisdictions || `${hostingNodes.length} Hoster`,
			lines: hostLines,
			accent: deHostCount > 0 ? COLORS.emeraldBar : COLORS.navyMid,
			fill: deHostCount > 0 ? COLORS.emeraldBg : COLORS.white,
		},
		{
			step: "5",
			title: "Datenabfluss / Ziel",
			metric: exfilCount > 0 ? `${exfilCount} ${exfilCount === 1 ? "Kanal" : "Kanäle"}` : "Dokumentiert",
			lines: exfilLines,
			accent: COLORS.navy,
			fill: COLORS.surfaceAlt,
		},
	];

	const padX = 9;
	const arrowGap = 13;
	const stageW = (CONTENT_WIDTH - padX * 2 - arrowGap * (stages.length - 1)) / stages.length;
	const stageH = 82;
	const stageTopY = topY - 25;
	const stageBottomY = stageTopY - stageH;

	for (const [idx, stage] of stages.entries()) {
		const sx = MARGIN_X + padX + idx * (stageW + arrowGap);

		// Stage box
		page.drawRectangle({
			x: sx,
			y: stageBottomY,
			width: stageW,
			height: stageH,
			color: stage.fill,
			borderColor: stage.accent,
			borderWidth: 0.85,
		});
		// Colored top header band inside stage box
		page.drawRectangle({
			x: sx,
			y: stageTopY - 15,
			width: stageW,
			height: 15,
			color: stage.accent,
		});
		const headerTxt = toWinAnsiSafe(`${stage.step}. ${stage.title}`);
		page.drawText(headerTxt, {
			x: sx + 4.5,
			y: stageTopY - 10.5,
			size: 6.7,
			font: builder.bold,
			color: COLORS.white,
		});

		// Metric headline
		const metricLines = builder.wrapText(stage.metric, builder.bold, 7.8, stageW - 9).slice(0, 2);
		let cy = stageTopY - 25;
		for (const ml of metricLines) {
			page.drawText(ml, { x: sx + 4.5, y: cy, size: 7.8, font: builder.bold, color: COLORS.navy });
			cy -= 9.5;
		}
		cy -= 1.5;

		// Sub-details
		const detailLines = stage.lines.flatMap((l) => builder.wrapText(l, builder.regular, 6.5, stageW - 9)).slice(0, 3);
		for (const dl of detailLines) {
			if (cy < stageBottomY + 4) break;
			page.drawText(dl, { x: sx + 4.5, y: cy, size: 6.5, font: builder.regular, color: COLORS.text });
			cy -= 8.4;
		}

		// Vector arrow to next stage
		if (idx < stages.length - 1) {
			const arrowY = stageBottomY + stageH / 2;
			const startX = sx + stageW + 1.5;
			const tipX = sx + stageW + arrowGap - 1.5;
			page.drawLine({
				start: { x: startX, y: arrowY },
				end: { x: tipX - 4, y: arrowY },
				thickness: 1.4,
				color: COLORS.navyMid,
			});
			page.drawSvgPath("M 0 0 L -5 -3.2 L -5 3.2 Z", {
				x: tipX,
				y: arrowY,
				color: COLORS.navyMid,
			});
		}
	}

	builder.setCursorY(bottomY - 12);
}

/**
 * 3. Campaign Chronology / Milestone Timeline Visualization:
 * Crisp horizontal rail plotting key milestones chronologically.
 */
export function drawCampaignTimeline(
	builder: DossierPdfBuilder,
	milestones: readonly CampaignMilestone[],
	title = "KAMPAGNEN-CHRONOLOGIE (SCHLÜSSELEREIGNISSE)",
): void {
	if (!milestones.length) return;
	const boxH = 92;
	builder.ensureSpace(boxH + 12);

	const topY = builder.cursorY;
	const bottomY = topY - boxH;
	const page = builder.currentPage;

	page.drawRectangle({
		x: MARGIN_X,
		y: bottomY,
		width: CONTENT_WIDTH,
		height: boxH,
		color: COLORS.white,
		borderColor: COLORS.border,
		borderWidth: 0.75,
	});
	page.drawRectangle({
		x: MARGIN_X,
		y: topY - 17,
		width: CONTENT_WIDTH,
		height: 17,
		color: COLORS.surfaceAlt,
	});
	page.drawLine({
		start: { x: MARGIN_X, y: topY - 17 },
		end: { x: MARGIN_X + CONTENT_WIDTH, y: topY - 17 },
		thickness: 0.5,
		color: COLORS.border,
	});
	page.drawText(toWinAnsiSafe(title), {
		x: MARGIN_X + 9,
		y: topY - 11.5,
		size: 7.2,
		font: builder.bold,
		color: COLORS.navyMid,
	});

	const count = milestones.length;
	const padX = 16;
	const slotW = (CONTENT_WIDTH - padX * 2) / count;
	const railY = topY - 36;

	// Horizontal connecting rail
	if (count > 1) {
		const firstCx = MARGIN_X + padX + slotW / 2;
		const lastCx = MARGIN_X + padX + (count - 1) * slotW + slotW / 2;
		page.drawLine({
			start: { x: firstCx, y: railY },
			end: { x: lastCx, y: railY },
			thickness: 1.8,
			color: COLORS.border,
		});
	}

	const nodeColor = (kind: CampaignMilestone["kind"]): RGB => {
		switch (kind) {
			case "discovery":
				return COLORS.amberBar;
			case "evidence":
				return COLORS.navyMid;
			case "report":
				return COLORS.blueBar;
			case "reply":
				return COLORS.emeraldBar;
			case "filing":
				return COLORS.navy;
		}
	};

	for (const [idx, m] of milestones.entries()) {
		const slotX = MARGIN_X + padX + idx * slotW;
		const cx = slotX + slotW / 2;
		const color = nodeColor(m.kind);

		// Date pill above rail
		const dateStr = toWinAnsiSafe(germanDateTimeShort(m.at));
		const dateW = builder.bold.widthOfTextAtSize(dateStr, 6.4);
		page.drawText(dateStr, {
			x: Math.max(MARGIN_X + 4, Math.min(MARGIN_X + CONTENT_WIDTH - dateW - 4, cx - dateW / 2)),
			y: railY + 8,
			size: 6.4,
			font: builder.bold,
			color: COLORS.muted,
		});

		// Outer white halo + colored circle
		page.drawCircle({ x: cx, y: railY, size: 5.5, color: COLORS.white, borderColor: color, borderWidth: 1.8 });
		page.drawCircle({ x: cx, y: railY, size: 2.4, color });

		// Label & detail below rail (centered within slot)
		const maxTextW = slotW - 5;
		const labelLines = builder.wrapText(m.label, builder.bold, 6.9, maxTextW).slice(0, 2);
		let ty = railY - 15;
		for (const line of labelLines) {
			const lw = builder.bold.widthOfTextAtSize(line, 6.9);
			page.drawText(line, {
				x: cx - lw / 2,
				y: ty,
				size: 6.9,
				font: builder.bold,
				color: COLORS.navy,
			});
			ty -= 8.8;
		}
		const detailLines = builder.wrapText(m.detail, builder.regular, 6.2, maxTextW).slice(0, 2);
		for (const line of detailLines) {
			if (ty < bottomY + 5) break;
			const lw = builder.regular.widthOfTextAtSize(line, 6.2);
			page.drawText(line, {
				x: cx - lw / 2,
				y: ty,
				size: 6.2,
				font: builder.regular,
				color: COLORS.muted,
			});
			ty -= 8;
		}
	}

	builder.setCursorY(bottomY - 12);
}

type BarDatum = {
	label: string;
	value: number;
	color: RGB;
	suffix?: string;
};

function drawHorizontalBarPanel(
	builder: DossierPdfBuilder,
	opts: {
		x: number;
		topY: number;
		width: number;
		height: number;
		title: string;
		subtitle: string;
		bars: readonly BarDatum[];
		emptyText: string;
	},
): void {
	const page = builder.currentPage;
	const bottomY = opts.topY - opts.height;

	page.drawRectangle({
		x: opts.x,
		y: bottomY,
		width: opts.width,
		height: opts.height,
		color: COLORS.surfaceLight,
		borderColor: COLORS.border,
		borderWidth: 0.75,
	});
	page.drawRectangle({
		x: opts.x,
		y: opts.topY - 17,
		width: opts.width,
		height: 17,
		color: COLORS.surfaceAlt,
	});
	page.drawLine({
		start: { x: opts.x, y: opts.topY - 17 },
		end: { x: opts.x + opts.width, y: opts.topY - 17 },
		thickness: 0.5,
		color: COLORS.border,
	});
	page.drawText(toWinAnsiSafe(opts.title), {
		x: opts.x + 8,
		y: opts.topY - 11.5,
		size: 7.2,
		font: builder.bold,
		color: COLORS.navyMid,
	});

	page.drawText(toWinAnsiSafe(opts.subtitle), {
		x: opts.x + 8,
		y: opts.topY - 28,
		size: 6.8,
		font: builder.regular,
		color: COLORS.muted,
	});

	if (!opts.bars.length) {
		page.drawText(toWinAnsiSafe(opts.emptyText), {
			x: opts.x + 8,
			y: opts.topY - 52,
			size: 8,
			font: builder.italic,
			color: COLORS.muted,
		});
		return;
	}

	const maxVal = Math.max(1, ...opts.bars.map((b) => b.value));
	const labelW = 114;
	const countW = 24;
	const trackX = opts.x + 8 + labelW;
	const trackW = opts.width - 16 - labelW - countW;
	const rowH = 17.5;
	let ry = opts.topY - 40;

	for (const bar of opts.bars.slice(0, 6)) {
		if (ry - 12 < bottomY + 5) break;
		let labelSafe = toWinAnsiSafe(bar.label);
		const maxLabelW = labelW - 6;
		if (builder.bold.widthOfTextAtSize(labelSafe, 7.1) > maxLabelW) {
			while (labelSafe.length > 3 && builder.bold.widthOfTextAtSize(`${labelSafe}…`, 7.1) > maxLabelW) {
				labelSafe = labelSafe.slice(0, -1);
			}
			labelSafe = `${labelSafe.trimEnd()}…`;
		}
		page.drawText(labelSafe, {
			x: opts.x + 8,
			y: ry - 7.5,
			size: 7.1,
			font: builder.bold,
			color: COLORS.text,
		});

		// Track background
		const barH = 9;
		const barY = ry - 9.5;
		page.drawRectangle({
			x: trackX,
			y: barY,
			width: trackW,
			height: barH,
			color: COLORS.surfaceDeep,
		});

		// Filled bar
		const fillW = bar.value > 0 ? Math.max(4, (bar.value / maxVal) * trackW) : 0;
		if (fillW > 0) {
			page.drawRectangle({
				x: trackX,
				y: barY,
				width: fillW,
				height: barH,
				color: bar.color,
			});
		}

		// Right-aligned value label
		const valStr = toWinAnsiSafe(`${bar.value}${bar.suffix ?? ""}`);
		const vw = builder.bold.widthOfTextAtSize(valStr, 7.4);
		page.drawText(valStr, {
			x: opts.x + opts.width - 8 - vw,
			y: ry - 7.5,
			size: 7.4,
			font: builder.bold,
			color: COLORS.navy,
		});

		ry -= rowH;
	}
}

/**
 * 4. Side-by-side Horizontal Bar Charts in Anlage 03:
 * Left: Infrastructure by Jurisdiction (DE highlighted emerald first, EU blue, Non-EU slate)
 * Right: Reporting Outcomes & Provider Replies
 */
export function drawJurisdictionAndReportCharts(
	builder: DossierPdfBuilder,
	dossier: Dossier,
	stats: ReportingStats,
): void {
	const infra = filterRelevantInfrastructure(dossier.infrastructure);
	const countryCounts = new Map<string, number>();
	for (const node of infra) {
		const code = node.country ?? node.serverCountry ?? node.networkCountry ?? "";
		countryCounts.set(code, (countryCounts.get(code) ?? 0) + 1);
	}
	const rank = (code: string) => (code === "DE" ? 0 : !code ? 3 : isEuMemberState(code) ? 1 : 2);
	const sortedCountries = [...countryCounts.entries()].sort(
		([a, ac], [b, bc]) => rank(a) - rank(b) || bc - ac || a.localeCompare(b),
	);

	const shortCountryBarLabel = (code: string): string => {
		if (!code) return "Noch nicht ermittelt";
		if (code === "US") return "USA (US)";
		if (code === "AE") return "V. A. Emirate (AE)";
		if (code === "GB") return "Großbritannien (GB)";
		return `${countryName(code).de} (${code})`;
	};

	const jurisdictionBars: BarDatum[] = sortedCountries.slice(0, 6).map(([code, count]) => ({
		label: shortCountryBarLabel(code),
		value: count,
		color: code === "DE" ? COLORS.emeraldBar : code && isEuMemberState(code) ? COLORS.blueBar : COLORS.slateBar,
	}));

	const reportBars: BarDatum[] = [
		{ label: "Vom Anbieter bestätigt", value: stats.confirmed, color: COLORS.emeraldBar },
		{ label: "Übermittelt", value: stats.submitted, color: COLORS.blueBar },
		{ label: "Antwort offen", value: stats.pending, color: COLORS.amberBar },
		{ label: "Abgelehnt / Fehler", value: stats.failed, color: COLORS.redBar },
		{ label: "Antworten erhalten", value: stats.inboundReplies, color: COLORS.navyMid },
	].filter((b) => b.value > 0 || stats.totalReports === 0);

	const maxBars = Math.max(jurisdictionBars.length, reportBars.length, 3);
	const panelH = 44 + Math.min(6, maxBars) * 17.5 + 8;
	builder.ensureSpace(panelH + 12);

	const topY = builder.cursorY;
	const gap = 10;
	const panelW = (CONTENT_WIDTH - gap) / 2;

	drawHorizontalBarPanel(builder, {
		x: MARGIN_X,
		topY,
		width: panelW,
		height: panelH,
		title: "DATENHALTENDE ANBIETER NACH STAAT",
		subtitle: `${infra.length} Anbieter in ${countryCounts.size} ${countryCounts.size === 1 ? "Staat" : "Staaten"} (DE grün, EU blau)`,
		bars: jurisdictionBars,
		emptyText: "Noch keine Anbieter-Infrastruktur ermittelt.",
	});

	drawHorizontalBarPanel(builder, {
		x: MARGIN_X + panelW + gap,
		topY,
		width: panelW,
		height: panelH,
		title: "STAND DER ANBIETER-MELDUNGEN",
		subtitle: `${stats.totalReports} Meldungen · ${stats.inboundReplies} Antworten · ${stats.originDisclosures} Origin-Hinweise`,
		bars: stats.totalReports > 0 || stats.inboundReplies > 0 ? reportBars : [],
		emptyText: "Noch keine Anbieter-Meldungen erfasst.",
	});

	builder.setCursorY(topY - panelH - 12);
}
