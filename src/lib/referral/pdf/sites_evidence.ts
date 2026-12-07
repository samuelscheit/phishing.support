import { publicCampaignUrl, publicEvidenceUrl } from "../../campaign/urls";
import { serviceIdentity } from "../../network/service_identity";
import { thirdPartyServiceOf } from "../../network/third_party_services";
import { sha256Hex } from "../../util/hash";
import type { WebsiteAccessStep } from "../../website/types";
import type { Dossier, DossierSite } from "../dossier";
import { nodeHolder } from "../infrastructure";
import { describeIndicator, germanDate, germanDateTime } from "../render";
import {
	embedPreparedScreenshot,
	listDistinctSiteStepScreenshots,
	loadRepresentativeSiteWalkthroughImages,
	type PreparedScreenshot,
	type SiteStepArtifactMeta,
} from "./images";
import { DossierPdfBuilder, type TableCellInput } from "./layout";
import { classifyCampaignOffence, siteOffenceLabel } from "./offence";
import { COLORS, CONTENT_WIDTH, MARGIN_X, type BadgeTone } from "./theme";
import {
	filterAndDeduplicateSiteReports,
	filterRelevantIndicators,
	filterRelevantInfrastructure,
} from "./timeline";
import {
	accessActionLabel,
	evidenceKindLabel,
	formatBytes,
	formatUrlForReader,
	germanDateTimePrecise,
	germanDateTimeShort,
	germanFieldLabel,
	indicatorCategoryLabel,
	mjpPdfFilename,
	reportStatusLabel,
	toWinAnsiSafe,
	truncateText,
	utcCompact,
	type GeneratedMjpPdf,
	type MjpPdfParams,
} from "./types";

const SERVICE = new URL(serviceIdentity.url).host;

const RAW_DEBUG_PATTERN = /\berror:|clicked\s+e\d+\b|force=true|no visible box|is covered by|did not appear within|<[a-z]+[#.\s>]/i;
const INTERNAL_REF_ONLY = /^e\d+$/i;

/**
 * Keeps ONLY meaningful, human-readable interaction steps for a prosecutor.
 * Raw Playwright tool calls, element refs (`e1`, `e5`), and tool errors are never shown.
 */
export function filterMeaningfulAccessSteps(steps: readonly WebsiteAccessStep[] | undefined): WebsiteAccessStep[] {
	if (!steps?.length) return [];
	const result: WebsiteAccessStep[] = [];
	let lastOpenUrl: string | undefined;

	for (const step of steps) {
		const field = step.field?.trim() ?? "";
		const value = step.value?.trim() ?? "";
		if (RAW_DEBUG_PATTERN.test(field) || RAW_DEBUG_PATTERN.test(value)) continue;
		if (field && INTERNAL_REF_ONLY.test(field)) continue;
		if (value && INTERNAL_REF_ONLY.test(value)) continue;

		if (step.action === "open") {
			const target = value || step.pageUrl;
			if (!target || target === lastOpenUrl) continue;
			lastOpenUrl = target;
			result.push(step);
			continue;
		}
		if (step.action === "type" || step.action === "select" || step.action === "upload") {
			if (!field && !value && !step.synthetic) continue;
			result.push(step);
			continue;
		}
		if (step.action === "click") {
			// Only keep clicks with a clear human-readable button/link label (never anonymous clicks).
			if (!field || field.length < 2) continue;
			result.push(step);
			continue;
		}
		if (step.action === "press" && value && /^(Enter|Submit)$/i.test(value)) {
			result.push(step);
		}
	}

	return result;
}

function describeAccessStepGerman(step: WebsiteAccessStep): string {
	if (step.action === "open") {
		return `Aufruf der Seite ${formatUrlForReader(step.value || step.pageUrl, 68)}`;
	}
	if (step.action === "type") {
		const fieldPart = step.field ? `im Feld „${truncateText(step.field, 36)}“` : "in ein Formularfeld";
		const synPart = step.synthetic ? ` (synthetischer Testwert: ${germanFieldLabel(step.synthetic)})` : "";
		const valPart = step.value ? `: ${truncateText(step.value, 48)}` : "";
		const actorPart = step.actor === "human" ? " [Operator-Übernahme]" : "";
		return `Eingabe ${fieldPart}${valPart}${synPart}${actorPart}`;
	}
	if (step.action === "select") {
		return `Auswahl${step.field ? ` bei „${truncateText(step.field, 36)}“` : ""}${step.value ? `: ${truncateText(step.value, 40)}` : ""}`;
	}
	if (step.action === "click") {
		return `Klick auf Schaltfläche/Link „${truncateText(step.field ?? "", 44)}“`;
	}
	if (step.action === "upload") {
		return `Testdatei hochgeladen${step.field ? ` (${truncateText(step.field, 36)})` : ""}`;
	}
	return `Bestätigung per Taste „${step.value ?? "Enter"}“`;
}

function siteHasDeHost(site: DossierSite, dossier: Dossier): boolean {
	return filterRelevantInfrastructure(dossier.infrastructure).some(
		(node) =>
			(node.role === "hosting" || node.role === "operator_server") &&
			(node.country === "DE" || node.serverCountry === "DE") &&
			node.sites.includes(site.url),
	);
}

function siteHasDePayment(site: DossierSite, dossier: Dossier): boolean {
	return filterRelevantInfrastructure(dossier.infrastructure).some(
		(node) => node.role === "payment" && node.country === "DE" && node.sites.includes(site.url),
	);
}

function hosterSummaryForSite(site: DossierSite, dossier: Dossier): string {
	const infra = filterRelevantInfrastructure(dossier.infrastructure);
	const hosts = infra.filter((n) => (n.role === "hosting" || n.role === "cdn") && n.sites.includes(site.url));
	const hosting = hosts.find((n) => n.role === "hosting");
	const cdn = hosts.find((n) => n.role === "cdn");
	const parts: string[] = [];
	if (hosting) {
		const cc = hosting.country ?? hosting.serverCountry ?? hosting.networkCountry;
		parts.push(`${truncateText(nodeHolder(hosting, "de"), 26)}${cc ? ` (${cc})` : ""}`);
	}
	if (cdn) {
		parts.push(`über ${cdn.name.split(",")[0]}`);
	}
	if (!parts.length && site.dns.a.length) {
		parts.push(`IP: ${site.dns.a.slice(0, 2).join(", ")}`);
	}
	return parts.join("\n") || "Siehe Anlage 03";
}

function compactUrlDisplay(rawUrl: string): { pathLabel: string; hostLabel: string } {
	try {
		const u = new URL(rawUrl);
		const path = u.pathname && u.pathname !== "/" ? u.pathname : "/";
		const hasLongQuery = u.search.length > 36;
		const displayPath = hasLongQuery ? `${path} (+ Param.)` : `${path}${u.search}`;
		return {
			pathLabel: truncateText(displayPath, 28),
			hostLabel: truncateText(u.host, 28),
		};
	} catch {
		return { pathLabel: truncateText(rawUrl, 28), hostLabel: "" };
	}
}

function classifyDestination(dest: DossierSite["dataDestinations"][number]): {
	label: string;
	tone: BadgeTone;
	explanation: string;
} {
	if (dest.brandOwned) {
		return {
			label: "Marken-Dienst (Relay)",
			tone: "slate",
			explanation: truncateText(dest.brandOwned, 54),
		};
	}
	try {
		const host = new URL(dest.url).hostname;
		const thirdParty = thirdPartyServiceOf(host);
		if (thirdParty) {
			const kindDe =
				thirdParty.kind === "payment"
					? "Zahlungsdienstleister"
					: thirdParty.kind === "analytics"
						? "Analysedienst"
						: thirdParty.kind === "captcha"
							? "Bot-Schutz"
							: "Technischer Dienst";
			return {
				label: `${kindDe} (${thirdParty.name})`,
				tone: "slate",
				explanation: "Eingebundener Drittdienst – kein eigener Täter-Server",
			};
		}
	} catch {
		// Fall through to standard classification.
	}
	if (dest.sameSite) {
		return {
			label: "Server der Website",
			tone: "amber",
			explanation: "Eingaben an den Host-Server der betrügerischen Seite gesendet",
		};
	}
	return {
		label: "Externer Empfänger",
		tone: "red",
		explanation: "Abfluss der eingegebenen Daten an externen Drittserver / Bot",
	};
}

type WalkthroughCardInput = {
	stepIndex: number;
	stepLabel: string;
	url: string;
	timestamp: string;
	fileName: string;
	sha256: string;
	isPrimaryJudgedStep: boolean;
	site: DossierSite;
	stepInputs: string[];
	dataNote?: string;
	shot?: PreparedScreenshot;
	embeddedImage?: Awaited<ReturnType<typeof embedPreparedScreenshot>>;
	isDeServer: boolean;
	isDePayment: boolean;
};

function drawIllustratedWalkthroughStepCard(builder: DossierPdfBuilder, card: WalkthroughCardInput): void {
	const headerH = 22;
	const padX = 10;
	const padY = 9;
	const hasImage = Boolean(card.shot && card.embeddedImage);
	const imgSlotW = hasImage ? 248 : 0;
	const imgMaxH = 168;
	const gap = hasImage ? 12 : 0;
	const metaW = CONTENT_WIDTH - padX * 2 - imgSlotW - gap;

	let drawW = 0;
	let drawH = 0;
	if (card.shot && card.embeddedImage) {
		const scale = Math.min(imgSlotW / card.shot.width, imgMaxH / card.shot.height, 1);
		drawW = Math.max(40, card.shot.width * scale);
		drawH = Math.max(40, card.shot.height * scale);
	}

	const urlDisplay = formatUrlForReader(card.url, 92);
	const urlLines = builder.wrapText(urlDisplay, builder.mono, 6.4, metaW).slice(0, 2);
	const tsText = `${germanDateTimePrecise(card.timestamp)} (${utcCompact(card.timestamp)})`;
	const tsLines = builder.wrapText(tsText, builder.regular, 7.1, metaW).slice(0, 2);
	const fileInfo = `${card.fileName} · SHA-256: ${card.sha256.slice(0, 20)}…`;
	const fileLines = builder.wrapText(fileInfo, builder.mono, 6.5, metaW).slice(0, 2);

	const observationHeading = card.isPrimaryJudgedStep
		? siteOffenceLabel(card.site)
		: `Dokumentierter Prüfschritt ${card.stepIndex} (${card.stepLabel})`;
	const obsLines = builder.wrapText(observationHeading, builder.bold, 7.6, metaW).slice(0, 2);

	const brandText = card.isPrimaryJudgedStep
		? card.site.verdict?.impersonates
			? `Missbrauchte Marke: ${card.site.verdict.impersonates.name} (Original: ${card.site.verdict.impersonates.officialUrl})`
			: card.site.impersonates.length
				? `Missbrauchte Marke: ${card.site.impersonates.join(", ")}`
				: undefined
		: undefined;
	const brandLines = brandText ? builder.wrapText(brandText, builder.regular, 7.1, metaW).slice(0, 2) : [];

	const rawQuote = card.isPrimaryJudgedStep && card.site.verdict?.quote ? truncateText(card.site.verdict.quote, 165) : undefined;
	const quoteLines = rawQuote ? builder.wrapText(`„${rawQuote}“`, builder.italic, 7.1, metaW - 12).slice(0, 4) : [];
	const quoteBoxH = quoteLines.length ? quoteLines.length * 9.6 + 10 : 0;

	const inputLines = card.stepInputs.length
		? card.stepInputs.slice(0, 3).flatMap((l) => builder.wrapText(`• ${l}`, builder.regular, 7.1, metaW)).slice(0, 5)
		: [];
	const dataLines = card.dataNote ? builder.wrapText(card.dataNote, builder.bold, 7.1, metaW).slice(0, 2) : [];

	const metaContentH =
		10 + urlLines.length * 8.8 +
		10 + tsLines.length * 9.4 +
		11 + obsLines.length * 9.8 +
		(brandLines.length ? brandLines.length * 9.4 + 2 : 0) +
		(quoteBoxH ? quoteBoxH + 5 : 0) +
		(inputLines.length ? 12 + inputLines.length * 9.4 : 0) +
		(dataLines.length ? 12 + dataLines.length * 9.4 : 0) +
		11 + fileLines.length * 8.8;

	const bodyH = Math.max(drawH, metaContentH) + padY * 2;
	const totalH = headerH + bodyH;

	builder.ensureSpace(totalH + 10);
	const topY = builder.cursorY;
	const bottomY = topY - totalH;
	const page = builder.currentPage;

	// Card frame
	page.drawRectangle({
		x: MARGIN_X,
		y: bottomY,
		width: CONTENT_WIDTH,
		height: totalH,
		color: COLORS.white,
		borderColor: COLORS.border,
		borderWidth: 0.8,
	});
	// Card header bar
	page.drawRectangle({
		x: MARGIN_X,
		y: topY - headerH,
		width: CONTENT_WIDTH,
		height: headerH,
		color: COLORS.surfaceAlt,
	});
	page.drawLine({
		start: { x: MARGIN_X, y: topY - headerH },
		end: { x: MARGIN_X + CONTENT_WIDTH, y: topY - headerH },
		thickness: 0.6,
		color: COLORS.border,
	});

	const headerTitle = toWinAnsiSafe(
		hasImage
			? `Beweisbild ${card.stepIndex} · Schritt ${card.stepIndex}: ${card.stepLabel}`
			: `Schritt ${card.stepIndex}: ${card.stepLabel} (${card.site.host})`,
	);
	page.drawText(headerTitle, {
		x: MARGIN_X + 10,
		y: topY - 14.5,
		size: 8.5,
		font: builder.bold,
		color: COLORS.navy,
	});

	// Right-aligned semantic badges inside header
	let badgeRightX = MARGIN_X + CONTENT_WIDTH - 8;
	if (card.isPrimaryJudgedStep && card.site.impersonates.length) {
		const bLabel = truncateText(card.site.impersonates[0]!, 18);
		const bw = Math.min(95, builder.measureText(bLabel, "bold", 6.6) + 10);
		badgeRightX -= bw;
		builder.drawBadge(badgeRightX, topY - 4.5, bLabel, "red", { size: 6.6, height: 13, padX: 5, maxWidth: 95 });
		badgeRightX -= 5;
	}
	if (card.isDeServer) {
		const bw = builder.measureText("DE-Server", "bold", 6.6) + 10;
		badgeRightX -= bw;
		builder.drawBadge(badgeRightX, topY - 4.5, "DE-Server", "emerald", { size: 6.6, height: 13, padX: 5 });
	} else if (card.isDePayment) {
		const bw = builder.measureText("DE-IBAN", "bold", 6.6) + 10;
		badgeRightX -= bw;
		builder.drawBadge(badgeRightX, topY - 4.5, "DE-IBAN", "amber", { size: 6.6, height: 13, padX: 5 });
	}

	const bodyTopY = topY - headerH - padY;
	if (hasImage && card.embeddedImage) {
		const imgViewportH = bodyH - padY * 2;
		const imgBoxX = MARGIN_X + padX;
		const imgX = imgBoxX + (imgSlotW - drawW) / 2;
		const imgBottomY = bodyTopY - imgViewportH + (imgViewportH - drawH) / 2;
		if (drawW < imgSlotW - 4 || drawH < imgViewportH - 4) {
			page.drawRectangle({
				x: imgBoxX,
				y: bodyTopY - imgViewportH,
				width: imgSlotW,
				height: imgViewportH,
				color: COLORS.surfaceLight,
				borderColor: COLORS.borderLight,
				borderWidth: 0.5,
			});
		}
		builder.drawFramedImage(card.embeddedImage, imgX, imgBottomY, drawW, drawH);
	}

	const metaX = MARGIN_X + padX + imgSlotW + gap;
	let my = bodyTopY;

	const drawMetaLabel = (lbl: string) => {
		page.drawText(toWinAnsiSafe(lbl.toUpperCase()), {
			x: metaX,
			y: my - 6.5,
			size: 6.1,
			font: builder.bold,
			color: COLORS.muted,
		});
		my -= 9.5;
	};

	drawMetaLabel("Aufgerufene Adresse (URL)");
	for (const line of urlLines) {
		page.drawText(line, { x: metaX, y: my - 6.2, size: 6.4, font: builder.mono, color: COLORS.navyMid });
		my -= 8.8;
	}
	my -= 2.5;

	drawMetaLabel("Sicherungszeitpunkt");
	for (const line of tsLines) {
		page.drawText(line, { x: metaX, y: my - 6.7, size: 7.1, font: builder.regular, color: COLORS.text });
		my -= 9.4;
	}
	my -= 2.5;

	drawMetaLabel("Beobachtung / Befund");
	for (const line of obsLines) {
		page.drawText(line, { x: metaX, y: my - 7.1, size: 7.6, font: builder.bold, color: COLORS.navy });
		my -= 9.8;
	}
	for (const line of brandLines) {
		page.drawText(line, { x: metaX, y: my - 6.7, size: 7.1, font: builder.regular, color: COLORS.text });
		my -= 9.4;
	}
	if (quoteLines.length) {
		my -= 3.5;
		const qBottom = my - quoteBoxH;
		page.drawRectangle({
			x: metaX,
			y: qBottom,
			width: metaW,
			height: quoteBoxH,
			color: COLORS.surfaceLight,
			borderColor: COLORS.border,
			borderWidth: 0.5,
		});
		page.drawRectangle({
			x: metaX,
			y: qBottom,
			width: 2.2,
			height: quoteBoxH,
			color: COLORS.navyMid,
		});
		let qy = my - 5;
		for (const line of quoteLines) {
			page.drawText(line, { x: metaX + 7, y: qy - 6.4, size: 7.1, font: builder.italic, color: COLORS.text });
			qy -= 9.6;
		}
		my = qBottom - 3;
	}

	if (inputLines.length) {
		my -= 2.5;
		drawMetaLabel("Eingegebene synthetische Testwerte");
		for (const line of inputLines) {
			page.drawText(line, { x: metaX, y: my - 6.7, size: 7.1, font: builder.regular, color: COLORS.text });
			my -= 9.4;
		}
	}

	if (dataLines.length) {
		my -= 2.5;
		drawMetaLabel("Beobachteter Datenabfluss");
		for (const line of dataLines) {
			page.drawText(line, { x: metaX, y: my - 6.7, size: 7.1, font: builder.bold, color: COLORS.redText });
			my -= 9.4;
		}
	}

	my -= 2.5;
	drawMetaLabel("Beweisdatei & digitaler Fingerabdruck (SHA-256)");
	for (const line of fileLines) {
		page.drawText(line, { x: metaX, y: my - 6.3, size: 6.5, font: builder.mono, color: COLORS.muted });
		my -= 8.8;
	}

	builder.setCursorY(bottomY - 10);
}

function buildWalkthroughSteps(
	site: DossierSite,
	loadedScreenshots: readonly PreparedScreenshot[],
	meaningfulSteps: readonly WebsiteAccessStep[],
): Array<{
	stepIndex: number;
	stepLabel: string;
	url: string;
	timestamp: string;
	fileName: string;
	sha256: string;
	isPrimaryJudgedStep: boolean;
	stepInputs: string[];
	dataNote?: string;
	shot?: PreparedScreenshot;
}> {
	const metaShots: SiteStepArtifactMeta[] = loadedScreenshots.length
		? loadedScreenshots.map((s) => ({
			stepNumber: s.stepNumber,
			routeNumber: s.routeNumber,
			artifactId: s.artifactId,
			fileName: s.fileName,
			kind: s.kind,
			sha256: s.sha256,
			archivedAt: s.archivedAt,
			stepLabel: s.stepLabel,
		}))
		: listDistinctSiteStepScreenshots(site).slice(0, 6);

	const realDrops = site.dataDestinations.filter((d) => {
		if (d.brandOwned) return false;
		try {
			return !thirdPartyServiceOf(new URL(d.url).hostname);
		} catch {
			return true;
		}
	});
	const dataDropSummary = realDrops.length
		? `Übertragung von ${realDrops[0]!.fields.map(germanFieldLabel).join(", ") || "Formulardaten"} an ${formatUrlForReader(realDrops[0]!.url, 56)}`
		: undefined;

	if (metaShots.length > 0) {
		const visitPages = site.visit?.pages ?? [];
		return metaShots.map((meta, idx) => {
			const loaded = loadedScreenshots.find((s) => s.artifactId === meta.artifactId);
			const pageHint = visitPages[idx];
			const stepUrl = pageHint?.url ?? (idx === 0 ? site.url : meaningfulSteps[idx]?.pageUrl ?? site.url);
			const stepTs = pageHint?.at ?? meta.archivedAt ?? site.firstSeenAt;
			// Distribute meaningful inputs onto matching step (by URL match, else first/last step).
			const matchingInputs = meaningfulSteps
				.filter((st) => st.action !== "open" && (st.pageUrl === stepUrl || (metaShots.length === 1)))
				.map(describeAccessStepGerman);
			const isLast = idx === metaShots.length - 1;
			return {
				stepIndex: idx + 1,
				stepLabel: pageHint?.title ? `${meta.stepLabel} – „${truncateText(pageHint.title, 30)}“` : meta.stepLabel,
				url: stepUrl,
				timestamp: stepTs,
				fileName: meta.fileName,
				sha256: meta.sha256,
				isPrimaryJudgedStep: idx === 0,
				stepInputs: matchingInputs,
				...(isLast && dataDropSummary ? { dataNote: dataDropSummary } : {}),
				...(loaded ? { shot: loaded } : {}),
			};
		});
	}

	// No screenshot artifacts stored at all: produce ONE clean factual documentation card from site metadata.
	const primaryFile = site.evidence[0];
	return [
		{
			stepIndex: 1,
			stepLabel: "Gesicherte Hauptansicht",
			url: site.url,
			timestamp: site.firstSeenAt,
			fileName: primaryFile?.name ?? "Siehe Beweisarchiv (ZIP)",
			sha256: primaryFile?.sha256 ?? "–",
			isPrimaryJudgedStep: true,
			stepInputs: meaningfulSteps.filter((st) => st.action !== "open").map(describeAccessStepGerman),
			...(dataDropSummary ? { dataNote: dataDropSummary } : {}),
		},
	];
}

export async function generateSitesIndicatorsPdf(params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	const { dossier, complainant, caseTag } = params;
	const fileName = mjpPdfFilename("sites_indicators", dossier.campaignId);
	const offence = classifyCampaignOffence(dossier);
	const indicators = filterRelevantIndicators(dossier.indicators);

	// Select ONE best-documented representative site and load its chronological step screenshots.
	const representative = await loadRepresentativeSiteWalkthroughImages(dossier, params.loadArtifact, 6);
	const repSite = representative?.site;
	const repIndex = representative?.siteIndex ?? 0;
	const repScreenshots = representative?.screenshots ?? [];
	const remainingSites = dossier.sites
		.map((site, idx) => ({ site, idx }))
		.filter(({ idx }) => !repSite || idx !== repIndex);

	const builder = await DossierPdfBuilder.create({
		title: `Anlage 02: Beweisdokumentation, Ablauf und Indikatoren – Kampagne ${dossier.campaignId}`,
		subject: `Exemplarischer Schritt-für-Schritt-Nachweis, Übersicht aller Websites, SHA-256-Prüfsummen und verbindende Merkmale der Kampagne ${dossier.campaignId}`,
		author: complainant.name,
		headerLeft: `Anlage 02: Beweisdokumentation · Kampagne ${dossier.campaignId}`,
		headerRight: caseTag,
		footerLeft: `${SERVICE} · ${fileName} · Stand ${germanDate(dossier.generatedAt)}`,
	});

	// --- Annex 02 Header ---
	builder.drawAnnexHeader({
		badge: "ANLAGE 02 · BEWEISDOKUMENTATION",
		title: "Exemplarischer Tatablauf, Bildschirmfotos & Übersicht aller Websites",
		subtitle: `Kampagne ${dossier.campaignId} · ${offence.campaignNoun} · ${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"} · ${repScreenshots.length} eingebettete Beweisbilder · Stand ${germanDateTime(dossier.generatedAt)}`,
		metaPairs: [
			["Einordnung", offence.offenceHeadline],
			["Beobachtungszeitraum", `${germanDateTime(dossier.firstSeenAt)} bis ${germanDateTime(dossier.lastSeenAt)}`],
			["Missbrauchte Marken", dossier.impersonates.length ? dossier.impersonates.join(", ") : "keine bestimmte Marke zugeordnet"],
			["Abgefragte Daten", dossier.dataRequested.length ? dossier.dataRequested.join(", ") : "Weiterleitung auf Zahlungs-/Abo-Angebot (keine Zugangsdaten abgefragt)"],
			["Vollständiges Beweisarchiv", publicEvidenceUrl(dossier.campaignId)],
		],
	});

	// --- Section 1: ONE Detailed Illustrated Walkthrough of the Best-Documented Representative Site ---
	if (repSite) {
		const othersNote =
			remainingSites.length > 0
				? ` Exemplarische Darstellung anhand der am vollständigsten dokumentierten Website (#${repIndex + 1}: ${repSite.host}). Alle ${remainingSites.length} weiteren Websites der Kampagne folgen demselben Muster und sind in Abschnitt 2 kompakt aufgelistet (keine Doppelbeschreibung).`
				: ` Vollständige, bebilderte Schritt-für-Schritt-Dokumentation der betroffenen Website (${repSite.host}).`;

		builder.drawSectionHeading(
			"1",
			`Exemplarischer Ablauf: Website #${repIndex + 1} (${repSite.host})`,
			`Dokumentation mit eingebetteten Bildschirmfotos und ausschließlich synthetischen Testwerten (keine realen Opferdaten).${othersNote}`,
		);

		const repCleanReports = filterAndDeduplicateSiteReports(repSite);
		const repReportSummary = repCleanReports.length
			? repCleanReports
				.map((r) => `${r.provider}: ${reportStatusLabel(r.status)}${r.confirmationId ? ` (Ticket ${r.confirmationId})` : ""}`)
				.join("; ")
			: "Noch keine Anbieter-Meldung dokumentiert";

		builder.drawKeyValueBox(
			[
				["Betroffene Domain", repSite.host],
				["Vollständige URL", repSite.url],
				["Erfasst / Registriert", `${germanDateTime(repSite.firstSeenAt)}${repSite.registeredAt ? ` · Registriert am ${germanDate(repSite.registeredAt)}` : ""}${repSite.registrar ? ` (Registrar: ${repSite.registrar})` : ""}`],
				["Server / Hoster", hosterSummaryForSite(repSite, dossier).replaceAll("\n", " · ")],
				["Festgestellter Tatablauf", siteOffenceLabel(repSite)],
				["Anbieter-Meldungen", repReportSummary],
				...(repSite.verdict?.fields.length ? [["Erkannte Eingabefelder", repSite.verdict.fields.join(", ")] as [string, string]] : []),
			],
			{ labelWidth: 122 },
		);

		const meaningfulSteps = filterMeaningfulAccessSteps(repSite.visit?.accessSteps);
		const walkthroughSteps = buildWalkthroughSteps(repSite, repScreenshots, meaningfulSteps);
		const isDeServer = siteHasDeHost(repSite, dossier);
		const isDePayment = siteHasDePayment(repSite, dossier);

		for (const step of walkthroughSteps) {
			const embeddedImage = step.shot ? await embedPreparedScreenshot(builder.doc, step.shot) : undefined;
			drawIllustratedWalkthroughStepCard(builder, {
				...step,
				site: repSite,
				embeddedImage,
				isDeServer,
				isDePayment,
			});
		}

		// Clean, plain-German step table ONLY when meaningful human-readable steps were recorded (NEVER raw Playwright tool dumps!).
		if (meaningfulSteps.length > 0) {
			builder.drawSubheading("Chronologisches Eingabeprotokoll (ausschließlich synthetische Testwerte)");
			builder.drawTable({
				compact: true,
				columns: [
					{ header: "#", width: 20 },
					{ header: "Zeitpunkt", width: 64 },
					{ header: "Prüfer", width: 48 },
					{ header: "Aktion", width: 78 },
					{ header: "Feld & eingegebener Testwert", width: 162 },
					{ header: "Aufgerufene Seite", width: 135 },
				],
				rows: meaningfulSteps.slice(0, 20).map((step, idx): TableCellInput[] => {
					const isSynthetic = Boolean(step.synthetic);
					const detailParts: string[] = [];
					if (step.field) detailParts.push(`Feld „${truncateText(step.field, 40)}“`);
					if (step.value) detailParts.push(step.action === "open" ? formatUrlForReader(step.value, 54) : `Wert: ${truncateText(step.value, 54)}`);
					if (step.synthetic) detailParts.push(`[synthetisch: ${germanFieldLabel(step.synthetic)}]`);
					const detailText = detailParts.length ? detailParts.join(" · ") : "Seitenaktion ausgeführt";

					return [
						{ text: String(idx + 1), font: "bold" },
						{ text: germanDateTimeShort(step.at), size: 7.1 },
						{
							badge: {
								label: step.actor === "human" ? "Operator" : "System",
								tone: step.actor === "human" ? "amber" : "blue",
							},
						},
						{
							text: accessActionLabel(step.action, step.synthetic),
							font: isSynthetic ? "bold" : "regular",
							color: isSynthetic ? COLORS.navy : COLORS.text,
						},
						{
							text: detailText,
							font: isSynthetic ? "mono" : "regular",
							size: isSynthetic ? 7 : 7.4,
						},
						{
							text: compactUrlDisplay(step.pageUrl).pathLabel,
							font: "monoBold",
							size: 7,
							color: COLORS.navyMid,
							subtext: compactUrlDisplay(step.pageUrl).hostLabel,
							subFont: "mono",
							subSize: 6.3,
						},
					];
				}),
			});
		}

		// Clean Data Destinations table for the representative site (qualifying any third-party payment processors!)
		if (repSite.dataDestinations.length) {
			builder.ensureSpace(68);
			builder.drawSubheading("Beobachtete Datenübertragungen (synthetische Testwerte)");
			builder.drawTable({
				compact: true,
				headerBg: COLORS.navySoft,
				columns: [
					{ header: "Übertragungsweg & Zieladresse", width: 245 },
					{ header: "Übertragene Felder", width: 132 },
					{ header: "Einordnung", width: 130 },
				],
				rows: repSite.dataDestinations.map((dest): TableCellInput[] => {
					const cls = classifyDestination(dest);
					return [
						{ text: `${dest.method} ${formatUrlForReader(dest.url, 64)}`, font: "mono", size: 7 },
						{ text: dest.fields.map(germanFieldLabel).join(", ") || "–", font: "bold", size: 7.5 },
						{
							badge: { label: cls.label, tone: cls.tone },
							subtext: cls.explanation,
						},
					];
				}),
			});
		}
	}

	// --- Section 2: Compact Scannable Table of ALL Remaining Sites + Forensic SHA-256 Manifest ---
	if (remainingSites.length > 0) {
		builder.drawSectionHeading(
			"2",
			`Übersicht aller weiteren Websites der Kampagne (${remainingSites.length} weitere · insgesamt ${dossier.sites.length})`,
			`Kompakte Auflistung der übrigen Kampagnen-Domains ohne Wiederholung der Detailbeschreibung. Alle zugehörigen Bildschirmfotos und Seitenmitschnitte liegen im Beweisarchiv (${publicEvidenceUrl(dossier.campaignId)}).`,
		);

		builder.drawTable({
			compact: true,
			columns: [
				{ header: "#", width: 20 },
				{ header: "Host & URL", width: 144 },
				{ header: "Erfasst / Registriert", width: 78 },
				{ header: "Hoster / Origin", width: 92 },
				{ header: "Meldestatus", width: 92 },
				{ header: "Beweis (SHA-256 / RFC 3161)", width: 81 },
			],
			rows: remainingSites.map(({ site, idx }): TableCellInput[] => {
				const cleanReports = filterAndDeduplicateSiteReports(site);
				const reportLines = cleanReports.slice(0, 3).map((r) => {
					const ticket = r.confirmationId ? ` [${r.confirmationId}]` : "";
					return `${truncateText(r.provider, 20)}: ${reportStatusLabel(r.status)}${ticket}`;
				});
				if (cleanReports.length > 3) reportLines.push(`+${cleanReports.length - 3} weitere`);
				const primaryEvidence =
					site.evidence.find((e) => e.kind === "website_mhtml") ??
					site.evidence.find((e) => e.kind === "website_png") ??
					site.evidence[0];
				const hasTimestamp = site.evidence.some((e) => e.name.endsWith(".tsr"));
				const fileCountLabel = `${site.evidence.length} ${site.evidence.length === 1 ? "Datei" : "Dateien"}`;
				const hashInfo = primaryEvidence
					? `${primaryEvidence.sha256.slice(0, 14)}…\n${fileCountLabel}${hasTimestamp ? " · RFC 3161" : ""}`
					: "Im Beweisarchiv";

				return [
					{ text: String(idx + 1), font: "bold" },
					{
						text: site.host,
						font: "bold",
						subtext: formatUrlForReader(site.url, 56),
						subFont: "mono",
						subSize: 6.3,
					},
					{
						text: germanDateTimeShort(site.firstSeenAt),
						subtext: [site.registeredAt ? `Reg.: ${germanDate(site.registeredAt)}` : undefined, site.registrar ? truncateText(site.registrar, 18) : undefined]
							.filter(Boolean)
							.join("\n") || "–",
					},
					{
						text: hosterSummaryForSite(site, dossier),
						size: 6.8,
					},
					{
						text: reportLines.length ? reportLines.join("\n") : "Keine Meldung",
						size: 6.8,
					},
					{
						text: hashInfo,
						font: "mono",
						size: 6.3,
						color: COLORS.navy,
					},
				];
			}),
		});
	}

	// Forensic SHA-256 Evidence Manifest (all files for small campaigns; representative site's full files + primary MHTML/PNG per other site for large campaigns)
	const totalFiles = dossier.sites.reduce((sum, s) => sum + s.evidence.length, 0);
	const allEvidenceRows: TableCellInput[][] = [];
	for (const [idx, site] of dossier.sites.entries()) {
		const filesToShow =
			totalFiles <= 40 || idx === repIndex
				? site.evidence
				: site.evidence.filter((f) => f.name === "website.mhtml" || f.name === "website.png" || f.name === "website-stamped.png").slice(0, 2);
		for (const file of filesToShow) {
			allEvidenceRows.push([
				{ text: `#${idx + 1} ${truncateText(site.host, 18)}`, font: "bold", size: 7.1 },
				{ text: file.name, font: "mono", size: 6.6, subtext: evidenceKindLabel(file.kind, file.name), subSize: 6.1 },
				{ text: formatBytes(file.size), size: 7.1 },
				// 270pt wide at 6.6pt Courier holds 64 chars (~253pt) cleanly on ONE unbroken line.
				{ text: file.sha256, font: "mono", size: 6.6, color: COLORS.navy },
			]);
		}
	}

	if (allEvidenceRows.length) {
		const manifestHeading =
			remainingSites.length > 0
				? `Beweisdateien & kryptografische Fingerabdrücke (SHA-256, ${allEvidenceRows.length} von ${totalFiles} Dateien)`
				: `Beweisdateien & kryptografische Fingerabdrücke (SHA-256, ${allEvidenceRows.length} Dateien)`;
		if (remainingSites.length === 0) {
			builder.drawSectionHeading(
				"2",
				manifestHeading,
				"Jede gesicherte Datei ist durch eine eindeutige SHA-256-Prüfsumme (digitaler Fingerabdruck) gegen Veränderung geschützt und mit einem unabhängigen Zeitstempel (Standard RFC 3161) versehen.",
			);
		} else {
			builder.drawSubheading(manifestHeading);
		}
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Website", width: 88 },
				{ header: "Beweisdatei & Art", width: 106 },
				{ header: "Größe", width: 43, align: "right" },
				{ header: "SHA-256-Prüfsumme (vollständig, zeitgestempelt nach RFC 3161)", width: 270 },
			],
			rows: allEvidenceRows,
		});
		if (allEvidenceRows.length < totalFiles) {
			builder.drawParagraph(
				`Hinweis: Das vollständige Prüfsummen-Verzeichnis über sämtliche ${totalFiles} Beweisdateien liegt im Beweisarchiv (evidence-manifest.json + RFC-3161-Zeitstempel): ${publicEvidenceUrl(dossier.campaignId)}`,
				{ size: 7.8, font: "italic", color: COLORS.muted },
			);
		}
	}

	// --- Section 3: Linking & Technical Indicators ---
	const indicatorSectionNo = remainingSites.length > 0 || allEvidenceRows.length > 0 ? "3" : "2";
	builder.drawSectionHeading(
		indicatorSectionNo,
		`Verbindende Merkmale – Tatzusammenhang (${indicators.length})`,
		"Technische Übereinstimmungen (z. B. gemeinsame Empfänger-Konten, identische HTML-Vorlagen oder gemeinsame Server-IP-Adressen), die belegen, dass die Websites derselben Tätergruppierung zuzurechnen sind.",
	);

	if (!indicators.length) {
		builder.drawParagraph("Die Zuordnung erfolgt über gemeinsame Infrastruktur- und Inhaltsmerkmale (Details im Beweisarchiv).", {
			size: 8.6,
			color: COLORS.muted,
		});
	} else {
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Art des Merkmals", width: 102 },
				{ header: "Ermittlungsrelevante Beschreibung & Kennung", width: 295 },
				{ header: "Betroffene Seiten", width: 110 },
			],
			rows: indicators.map((ind): TableCellInput[] => [
				{
					badge: { label: ind.links ? "Verbindend" : "Infrastruktur", tone: ind.links ? "blue" : "slate" },
					text: indicatorCategoryLabel(ind.kind),
					font: "bold",
					size: 7.3,
				},
				{
					text: describeIndicator(ind),
					size: 7.7,
					subtext: `Technische Kennung: ${ind.value}`,
					subFont: "mono",
					subSize: 6.5,
					subColor: COLORS.navyMid,
				},
				{
					text: `${ind.sites.length} ${ind.sites.length === 1 ? "Seite" : "Seiten"}`,
					font: "bold",
					size: 7.5,
					subtext:
						ind.sites
							.slice(0, 4)
							.map((u) => {
								const matchedSite = dossier.sites.find((s) => s.url === u);
								if (matchedSite) return truncateText(matchedSite.host, 28);
								try {
									return new URL(u).host;
								} catch {
									return truncateText(u, 26);
								}
							})
							.join("\n") + (ind.sites.length > 4 ? `\n+${ind.sites.length - 4} weitere` : ""),
					subFont: "mono",
					subSize: 6.4,
				},
			]),
		});
	}

	// Quick reference footer link for campaign status
	builder.drawParagraph(`Aktueller Kampagnen- und Sperrstatus online: ${publicCampaignUrl(dossier.campaignId)}`, {
		font: "mono",
		size: 7.6,
		color: COLORS.navyMid,
	});

	const bytes = await builder.finish();
	return { kind: "sites_indicators", fileName, mimeType: "application/pdf", bytes, sha256: sha256Hex(bytes) };
}
