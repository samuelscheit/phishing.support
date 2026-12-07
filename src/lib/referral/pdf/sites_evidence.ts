import { publicCampaignUrl, publicEvidenceUrl } from "../../campaign/urls";
import { serviceIdentity } from "../../network/service_identity";
import { sha256Hex } from "../../util/hash";
import type { Dossier, DossierSite } from "../dossier";
import { describeIndicator, germanDate, germanDateTime } from "../render";
import { embedPreparedScreenshot, loadRepresentativeScreenshots, type PreparedScreenshot } from "./images";
import { DossierPdfBuilder, type TableCellInput } from "./layout";
import { COLORS, CONTENT_WIDTH, MARGIN_X, type BadgeTone } from "./theme";
import {
	accessActionLabel,
	formatBytes,
	germanDateTimePrecise,
	germanDateTimeShort,
	germanFieldLabel,
	indicatorCategoryLabel,
	mjpPdfFilename,
	reportStatusLabel,
	toWinAnsiSafe,
	truncateText,
	utcCompact,
	visitActionKindLabel,
	type GeneratedMjpPdf,
	type MjpPdfParams,
} from "./types";

const SERVICE = new URL(serviceIdentity.url).host;

function siteHasDeHost(site: DossierSite, dossier: Dossier): boolean {
	return dossier.infrastructure.some(
		(node) =>
			(node.role === "hosting" || node.role === "operator_server") &&
			(node.country === "DE" || node.serverCountry === "DE") &&
			node.sites.includes(site.url),
	);
}

function siteHasDePayment(site: DossierSite, dossier: Dossier): boolean {
	return dossier.infrastructure.some(
		(node) => node.role === "payment" && node.country === "DE" && node.sites.includes(site.url),
	);
}

function compactUrlDisplay(rawUrl: string): { pathLabel: string; hostLabel: string } {
	try {
		const u = new URL(rawUrl);
		const path = `${u.pathname || "/"}${u.search ? u.search : ""}`;
		return {
			pathLabel: truncateText(path, 26),
			hostLabel: truncateText(u.host, 28),
		};
	} catch {
		return { pathLabel: truncateText(rawUrl, 26), hostLabel: "" };
	}
}

function outcomeBadge(outcome: string): { label: string; tone: BadgeTone } {
	switch (outcome) {
		case "completed":
			return { label: "Besuch abgeschlossen", tone: "emerald" };
		case "timed_out":
			return { label: "Zeitlimit erreicht", tone: "amber" };
		case "failed":
			return { label: "Fehlgeschlagen", tone: "red" };
		default:
			return { label: outcome, tone: "slate" };
	}
}

function basisLabel(basis: string | undefined, finding: string): string {
	if (basis === "credential_theft") return "Phishing – Abgreifen von Zugangsdaten";
	if (basis === "payment_fraud") return "Phishing – Zahlungs- / Kartendatenbetrug";
	if (finding === "malware") return "Schadsoftware-Auslieferung (Malware)";
	return "Phishing-Seite";
}

function drawScreenshotEvidenceCard(
	builder: DossierPdfBuilder,
	shot: PreparedScreenshot,
	image: Awaited<ReturnType<typeof embedPreparedScreenshot>>,
	cardNumber: number,
	isDeServer: boolean,
	isDePayment: boolean,
): void {
	const headerH = 22;
	const padX = 10;
	const padY = 9;
	const imgSlotW = 250;
	const imgMaxH = 170;
	const gap = 12;
	const metaW = CONTENT_WIDTH - padX * 2 - imgSlotW - gap;

	// Compute aspect-ratio-preserving image dimensions inside imgSlotW x imgMaxH
	const scale = Math.min(imgSlotW / shot.width, imgMaxH / shot.height, 1);
	const drawW = Math.max(40, shot.width * scale);
	const drawH = Math.max(40, shot.height * scale);

	// Prepare metadata & caption lines on the right
	const site = shot.site;
	const urlLines = builder.wrapText(site.url, builder.mono, 6.2, metaW).slice(0, 3);
	const stepLines = builder.wrapText(shot.stepLabel, builder.bold, 7.6, metaW).slice(0, 2);
	const tsText = shot.archivedAt
		? `${germanDateTimePrecise(shot.archivedAt)} (${utcCompact(shot.archivedAt)})`
		: `${germanDateTimePrecise(site.firstSeenAt)}`;
	const tsLines = builder.wrapText(tsText, builder.regular, 7.2, metaW).slice(0, 2);
	const fileInfo = `${shot.fileName} · SHA-256: ${shot.sha256.slice(0, 20)}…`;
	const fileLines = builder.wrapText(fileInfo, builder.mono, 6.7, metaW).slice(0, 2);

	const verdictHeading = site.verdict ? basisLabel(site.verdict.basis, site.verdict.finding) : "Als Phishing gemeldet";
	const verdictLines = builder.wrapText(verdictHeading, builder.bold, 7.6, metaW).slice(0, 2);
	const brandText = site.verdict?.impersonates
		? `Nachgeahmte Marke: ${site.verdict.impersonates.name} (${site.verdict.impersonates.officialUrl})`
		: site.impersonates.length
			? `Nachgeahmte Marke: ${site.impersonates.join(", ")}`
			: undefined;
	const brandLines = brandText ? builder.wrapText(brandText, builder.regular, 7.2, metaW).slice(0, 2) : [];

	const rawQuote = site.verdict?.quote ? truncateText(site.verdict.quote, 170) : undefined;
	const quoteLines = rawQuote ? builder.wrapText(`„${rawQuote}“`, builder.italic, 7.2, metaW - 12).slice(0, 4) : [];
	const quoteBoxH = quoteLines.length ? quoteLines.length * 9.8 + 12 : 0;

	const metaContentH =
		10 + urlLines.length * 9.4 +
		10 + stepLines.length * 10 +
		10 + tsLines.length * 9.6 +
		10 + fileLines.length * 9 +
		12 + verdictLines.length * 10 +
		(brandLines.length ? brandLines.length * 9.6 + 3 : 0) +
		(quoteBoxH ? quoteBoxH + 6 : 0);

	const bodyH = Math.max(drawH, metaContentH) + padY * 2;
	const totalH = headerH + bodyH;

	builder.ensureSpace(totalH + 10);
	const topY = builder.cursorY;
	const bottomY = topY - totalH;
	const page = builder.currentPage;

	// Outer card container
	page.drawRectangle({
		x: MARGIN_X,
		y: bottomY,
		width: CONTENT_WIDTH,
		height: totalH,
		color: COLORS.white,
		borderColor: COLORS.border,
		borderWidth: 0.8,
	});

	// Shaded card header bar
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

	const headerTitle = toWinAnsiSafe(`Beweisbild ${cardNumber} · Website #${shot.siteIndex + 1}: ${site.host}`);
	page.drawText(headerTitle, {
		x: MARGIN_X + 10,
		y: topY - 14.5,
		size: 8.6,
		font: builder.bold,
		color: COLORS.navy,
	});

	// Right-aligned semantic badges inside header
	let badgeRightX = MARGIN_X + CONTENT_WIDTH - 8;
	if (site.impersonates.length) {
		const bLabel = truncateText(site.impersonates[0]!, 18);
		const bw = Math.min(95, builder.measureText(bLabel, "bold", 6.6) + 10);
		badgeRightX -= bw;
		builder.drawBadge(badgeRightX, topY - 4.5, bLabel, "red", { size: 6.6, height: 13, padX: 5, maxWidth: 95 });
		badgeRightX -= 5;
	}
	if (isDeServer) {
		const bw = builder.measureText("DE-Server", "bold", 6.6) + 10;
		badgeRightX -= bw;
		builder.drawBadge(badgeRightX, topY - 4.5, "DE-Server", "emerald", { size: 6.6, height: 13, padX: 5 });
	} else if (isDePayment) {
		const bw = builder.measureText("DE-IBAN", "bold", 6.6) + 10;
		badgeRightX -= bw;
		builder.drawBadge(badgeRightX, topY - 4.5, "DE-IBAN", "amber", { size: 6.6, height: 13, padX: 5 });
	}

	// Left: Framed screenshot centered inside imgSlotW x bodyInnerH
	const bodyTopY = topY - headerH - padY;
	const imgViewportH = bodyH - padY * 2;
	const imgBoxX = MARGIN_X + padX;
	const imgX = imgBoxX + (imgSlotW - drawW) / 2;
	const imgBottomY = bodyTopY - imgViewportH + (imgViewportH - drawH) / 2;

	// Subtle viewport backdrop if portrait screenshot doesn't fill width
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
	builder.drawFramedImage(image, imgX, imgBottomY, drawW, drawH);

	// Right: Metadata & Verdict caption panel
	const metaX = MARGIN_X + padX + imgSlotW + gap;
	let my = bodyTopY;

	const drawMetaLabel = (lbl: string) => {
		page.drawText(toWinAnsiSafe(lbl.toUpperCase()), {
			x: metaX,
			y: my - 6.5,
			size: 6.2,
			font: builder.bold,
			color: COLORS.muted,
		});
		my -= 9.5;
	};

	drawMetaLabel("Aufgerufene URL");
	for (const line of urlLines) {
		page.drawText(line, { x: metaX, y: my - 6.2, size: 6.2, font: builder.mono, color: COLORS.navyMid });
		my -= 8.6;
	}
	my -= 3;

	drawMetaLabel("Ansicht / Erfassungsschritt");
	for (const line of stepLines) {
		page.drawText(line, { x: metaX, y: my - 7.2, size: 7.6, font: builder.bold, color: COLORS.text });
		my -= 10;
	}
	my -= 3;

	drawMetaLabel("Aufnahmezeitpunkt");
	for (const line of tsLines) {
		page.drawText(line, { x: metaX, y: my - 6.8, size: 7.2, font: builder.regular, color: COLORS.text });
		my -= 9.6;
	}
	my -= 3;

	drawMetaLabel("Beweisdatei & Prüfsumme");
	for (const line of fileLines) {
		page.drawText(line, { x: metaX, y: my - 6.4, size: 6.7, font: builder.mono, color: COLORS.muted });
		my -= 9;
	}
	my -= 4;

	drawMetaLabel("Bewertung & Originaltext");
	for (const line of verdictLines) {
		page.drawText(line, { x: metaX, y: my - 7.2, size: 7.6, font: builder.bold, color: COLORS.navy });
		my -= 10;
	}
	for (const line of brandLines) {
		page.drawText(line, { x: metaX, y: my - 6.8, size: 7.2, font: builder.regular, color: COLORS.text });
		my -= 9.6;
	}
	if (quoteLines.length) {
		my -= 4;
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
		let qy = my - 6;
		for (const line of quoteLines) {
			page.drawText(line, { x: metaX + 7, y: qy - 6.5, size: 7.2, font: builder.italic, color: COLORS.text });
			qy -= 9.8;
		}
	}

	builder.setCursorY(bottomY - 11);
}

function renderSiteInteractionProfile(builder: DossierPdfBuilder, site: DossierSite, siteIndex: number): void {
	const visit = site.visit;
	const badge = visit ? outcomeBadge(visit.outcome) : undefined;
	builder.drawSubheading(`Website #${siteIndex + 1}: ${site.host}`, badge);

	const introParts = [
		`Geprüfte URL: ${site.url}`,
		site.verdict?.fields.length ? `Erkannte Formularfelder: ${site.verdict.fields.join(", ")}` : undefined,
		visit?.actions.some((a) => a.actor === "human")
			? "Akteure: Automatisierter Agent + manuelle Operator-Übernahme (synthetische Testwerte)"
			: "Akteur: Automatisierter Prüf-Agent (ausschließlich synthetische Testwerte, keine Opferdaten)",
	].filter(Boolean);
	builder.drawParagraph(introParts.join(" · "), { size: 7.8, color: COLORS.muted, spaceAfter: 5 });

	// Primary: structured numbered accessSteps table
	if (visit?.accessSteps.length) {
		const maxSteps = 28;
		const stepsToShow = visit.accessSteps.slice(0, maxSteps);
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "#", width: 20 },
				{ header: "Zeitpunkt", width: 64 },
				{ header: "Akteur", width: 48 },
				{ header: "Aktion", width: 78 },
				{ header: "Feld & eingegebener Testwert", width: 162 },
				{ header: "Seite (URL)", width: 135 },
			],
			rows: stepsToShow.map((step, idx): TableCellInput[] => {
				const isSynthetic = Boolean(step.synthetic);
				const detailParts: string[] = [];
				if (step.field) detailParts.push(`Feld „${truncateText(step.field, 40)}“`);
				if (step.value) detailParts.push(`Wert: ${truncateText(step.value, 54)}`);
				if (step.synthetic) detailParts.push(`[synthetisch: ${germanFieldLabel(step.synthetic)}]`);
				const detailText = detailParts.length ? detailParts.join(" · ") : "Seitenaktion ausgeführt";

				return [
					{ text: String(idx + 1), font: "bold" },
					{ text: germanDateTimeShort(step.at), size: 7.1 },
					{
						badge: {
							label: step.actor === "human" ? "Operator" : "Agent",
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
		if (visit.accessSteps.length > maxSteps) {
			builder.drawParagraph(
				`… ${visit.accessSteps.length - maxSteps} weitere Interaktionsschritte sind vollständig im zeitgestempelten visit-protocol.txt des ZIP-Archivs enthalten.`,
				{ size: 7.6, font: "italic", color: COLORS.muted, spaceAfter: 4 },
			);
		}
	} else if (visit?.actions.length) {
		// Fallback: visit.actions when accessSteps were not recorded
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "#", width: 22 },
				{ header: "Akteur", width: 58 },
				{ header: "Schritt / Art", width: 88 },
				{ header: "Beobachtete Aktion / Befund", width: 339 },
			],
			rows: visit.actions.slice(0, 20).map((action, idx): TableCellInput[] => [
				{ text: String(idx + 1), font: "bold" },
				{
					badge: {
						label: action.actor === "human" ? "Operator" : "Agent",
						tone: action.actor === "human" ? "amber" : "blue",
					},
				},
				{ text: visitActionKindLabel(action.kind), font: "bold" },
				{ text: truncateText(action.text, 220) },
			]),
		});
	} else if (site.verdict?.fields.length) {
		builder.drawParagraph(
			`Erkannte Eingabefelder auf ${site.verdict.pageUrl ?? site.url}: ${site.verdict.fields.join(", ")}.`,
			{ size: 8.2, spaceAfter: 4 },
		);
	}

	// Data Destinations (POST / exfiltration endpoints)
	if (site.dataDestinations.length) {
		// Keep mini-heading glued to at least header + first row of destination table!
		builder.ensureSpace(68);
		builder.drawParagraph("Beobachteter Datenabfluss (Übertragung synthetischer Testwerte):", {
			font: "bold",
			size: 8.1,
			color: COLORS.navyMid,
			spaceAfter: 3,
		});
		builder.drawTable({
			compact: true,
			headerBg: COLORS.navySoft,
			columns: [
				{ header: "HTTP-Methode & Ziel-URL", width: 245 },
				{ header: "Übertragene Felder", width: 142 },
				{ header: "Einordnung", width: 120 },
			],
			rows: site.dataDestinations.map((dest): TableCellInput[] => {
				const tone: BadgeTone = dest.brandOwned ? "slate" : dest.sameSite ? "amber" : "red";
				const label = dest.brandOwned ? "Marken-API (Relay)" : dest.sameSite ? "Gleiche Website" : "Externer Empfänger";
				return [
					{ text: `${dest.method} ${dest.url}`, font: "mono", size: 7 },
					{ text: dest.fields.map(germanFieldLabel).join(", ") || "–", font: "bold", size: 7.5 },
					{
						badge: { label, tone },
						subtext: dest.brandOwned ? truncateText(dest.brandOwned, 52) : dest.sameSite ? "Host-Server der Seite" : "Abfluss an Drittserver / Bot",
					},
				];
			}),
		});
	}

	builder.spacer(4);
}

export async function generateSitesIndicatorsPdf(params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	const { dossier, complainant, caseTag } = params;
	const fileName = mjpPdfFilename("sites_indicators", dossier.campaignId);
	const screenshots = await loadRepresentativeScreenshots(dossier, params.loadArtifact, 6);

	const builder = await DossierPdfBuilder.create({
		title: `Anlage 02: Seiten, Beweisbilder und Indikatoren – Kampagne ${dossier.campaignId}`,
		subject: `Bildschirmfotos, Eingabeprotokolle, Seitenliste, SHA-256-Prüfsummen und Indikatoren der Kampagne ${dossier.campaignId}`,
		author: complainant.name,
		headerLeft: `Anlage 02: Seiten & Indikatoren · Kampagne ${dossier.campaignId}`,
		headerRight: caseTag,
		footerLeft: `${SERVICE} · ${fileName} · Stand ${germanDate(dossier.generatedAt)}`,
	});

	// --- Annex 02 Header ---
	builder.drawAnnexHeader({
		badge: "ANLAGE 02 · BEWEISDOKUMENTATION",
		title: "Gemeldete Websites, Bildschirmfotos, Eingabeprotokolle & Indikatoren",
		subtitle: `Kampagne ${dossier.campaignId} · ${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"} · ${screenshots.length} eingebettete Beweisbilder · ${dossier.indicators.length} Indikatoren · Stand ${germanDateTime(dossier.generatedAt)}`,
		metaPairs: [
			["Kampagnen-Übersicht", publicCampaignUrl(dossier.campaignId)],
			["Beweisarchiv (ZIP)", publicEvidenceUrl(dossier.campaignId)],
			["Beobachtungszeitraum", `${germanDateTime(dossier.firstSeenAt)} bis ${germanDateTime(dossier.lastSeenAt)}`],
			["Nachgeahmte Marken", dossier.impersonates.length ? dossier.impersonates.join(", ") : "nicht zugeordnet"],
			["Abgefragte Daten", dossier.dataRequested.length ? dossier.dataRequested.join(", ") : "keine Eingabefelder erkannt"],
		],
	});

	// --- Section 1: Visual Evidence (Embedded Screenshots) ---
	builder.drawSectionHeading(
		"1",
		`Visuelle Beweisdokumentation (${screenshots.length} ${screenshots.length === 1 ? "Bildschirmfoto" : "Bildschirmfotos"})`,
		"Repräsentative Bildschirmfotos der gesicherten Phishing-Seiten (priorisiert nach DE-Infrastruktur, Formulareingaben und Datenabfluss; Original-PNGs inkl. RFC-3161-Zeitstempel im ZIP-Archiv).",
	);

	if (screenshots.length > 0) {
		for (const [idx, shot] of screenshots.entries()) {
			const embedded = await embedPreparedScreenshot(builder.doc, shot);
			drawScreenshotEvidenceCard(
				builder,
				shot,
				embedded,
				idx + 1,
				siteHasDeHost(shot.site, dossier),
				siteHasDePayment(shot.site, dossier),
			);
		}
	} else {
		const screenshotFiles = dossier.sites.flatMap((s) =>
			s.evidence
				.filter((f) => f.kind === "website_png" || /\.(png|jpe?g|webp)$/i.test(f.name))
				.map((f) => `${s.host}: ${f.name} (SHA-256: ${f.sha256.slice(0, 16)}…)`),
		);
		builder.drawCalloutBox(
			"Bildschirmfotos im Beweisarchiv (ZIP)",
			[
				screenshotFiles.length
					? `Für diese Kampagne liegen ${screenshotFiles.length} gesicherte Bildschirmfotos im Beweis-ZIP vor (${publicEvidenceUrl(dossier.campaignId)}). Die Bilddateien waren für diese PDF-Ansicht nicht direkt eingebettet:`
					: `Für diese Kampagne lagen zum Zeitpunkt der Erstellung keine Bilddateien vor. Alle gesicherten Seitenmitschnitte sind im Beweis-ZIP abrufbar: ${publicEvidenceUrl(dossier.campaignId)}`,
				...screenshotFiles.slice(0, 6).map((l) => `• ${l}`),
			],
			"slate",
		);
	}

	// --- Section 2: Step-by-Step Interaction Logs ---
	const profiledSites = dossier.sites
		.map((site, idx) => ({ site, idx }))
		.filter(({ site }) => Boolean(site.visit?.accessSteps.length || site.visit?.actions.length || site.dataDestinations.length || site.verdict?.fields.length));

	builder.drawSectionHeading(
		"2",
		`Interaktionsprotokolle: Was wurde wann wo eingegeben? (${profiledSites.length} ${profiledSites.length === 1 ? "Website" : "Websites"})`,
		"Chronologische Dokumentation der durchgeführten Prüfungsschritte mit ausschließlich synthetischen Testwerten sowie der beobachteten HTTP-Datenabflüsse.",
	);

	if (!profiledSites.length) {
		builder.drawParagraph(
			"Für die Seiten dieser Kampagne wurden keine interaktiven Formularschritte oder HTTP-Datenabflüsse aufgezeichnet (z. B. rein statische Seiten oder bereits offline zum Prüfzeitpunkt).",
			{ size: 8.6, color: COLORS.muted },
		);
	} else {
		for (const { site, idx } of profiledSites.slice(0, 8)) {
			renderSiteInteractionProfile(builder, site, idx);
		}
		if (profiledSites.length > 8) {
			builder.drawParagraph(
				`… ${profiledSites.length - 8} weitere Besuchsprotokolle sind vollständig im Beweisarchiv (${publicEvidenceUrl(dossier.campaignId)}) enthalten.`,
				{ size: 8.2, font: "italic", color: COLORS.muted },
			);
		}
	}

	// --- Section 3: Complete Site Overview & SHA-256 Evidence Table ---
	builder.drawSectionHeading(
		"3",
		`Vollständige Liste aller gemeldeten Websites (${dossier.sites.length})`,
		"Alle Domains der Kampagne mit Erfassungszeitpunkt, Registrierung, DNS-Auflösung und Meldestatus.",
	);

	builder.drawTable({
		compact: true,
		columns: [
			{ header: "#", width: 20 },
			{ header: "Host & vollständige URL", width: 158 },
			{ header: "Erfasst / Registriert", width: 88 },
			{ header: "DNS (A / AAAA / NS)", width: 118 },
			{ header: "Anbieter-Meldungen & Tickets", width: 123 },
		],
		rows: dossier.sites.map((site, idx): TableCellInput[] => {
			const dnsLines = [
				site.dns.a.length ? `A: ${site.dns.a.join(", ")}` : undefined,
				site.dns.aaaa.length ? `AAAA: ${site.dns.aaaa.slice(0, 2).join(", ")}` : undefined,
				site.dns.ns.length ? `NS: ${site.dns.ns.slice(0, 2).join(", ")}` : undefined,
			].filter(Boolean);
			const reportLines = site.reports.map((r) => {
				const ticket = r.confirmationId ? ` [${r.confirmationId}]` : "";
				return `${r.provider}: ${reportStatusLabel(r.status)}${ticket}`;
			});
			return [
				{ text: String(idx + 1), font: "bold" },
				{
					text: site.host,
					font: "bold",
					subtext: site.url,
					subFont: "mono",
					subSize: 6.5,
				},
				{
					text: germanDateTimeShort(site.firstSeenAt),
					subtext: [site.registeredAt ? `Reg.: ${germanDate(site.registeredAt)}` : undefined, site.registrar ? truncateText(site.registrar, 22) : undefined]
						.filter(Boolean)
						.join(" · ") || "–",
				},
				{
					text: dnsLines.length ? dnsLines.join("\n") : "Keine DNS-Daten",
					font: "mono",
					size: 6.6,
				},
				{
					text: reportLines.length ? reportLines.join("\n") : "Noch keine Meldung",
					size: 7.1,
				},
			];
		}),
	});

	// Table 3.2: Forensic Evidence Files & Unbroken 64-char SHA-256 Hashes
	const allEvidenceRows: TableCellInput[][] = [];
	for (const [idx, site] of dossier.sites.entries()) {
		for (const file of site.evidence) {
			allEvidenceRows.push([
				{ text: `#${idx + 1} ${truncateText(site.host, 18)}`, font: "bold", size: 7.1 },
				{ text: file.name, font: "mono", size: 6.9, subtext: file.kind, subSize: 6.3 },
				{ text: formatBytes(file.size), size: 7.1 },
				// 284pt wide at 6.6pt Courier holds 64 chars (~253pt) cleanly on ONE unbroken line!
				{ text: file.sha256, font: "mono", size: 6.6, color: COLORS.navy },
			]);
		}
	}

	if (allEvidenceRows.length) {
		builder.drawSubheading(`Beweisdateien und kryptografische SHA-256-Prüfsummen (${allEvidenceRows.length} Dateien)`);
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Website", width: 88 },
				{ header: "Beweisdatei & Art", width: 92 },
				{ header: "Größe", width: 43, align: "right" },
				{ header: "SHA-256-Prüfsumme (vollständig, RFC-3161-gesichert)", width: 284 },
			],
			rows: allEvidenceRows,
		});
	}

	// --- Section 4: Linking & Technical Indicators ---
	builder.drawSectionHeading(
		"4",
		`Verbindende und technische Indikatoren (${dossier.indicators.length})`,
		"Alle beobachteten Kampagnen-Indikatoren mit vollständigen Kennungen, SHA-256-Fingerprints und betroffenen URLs.",
	);

	if (!dossier.indicators.length) {
		builder.drawParagraph("Keine technischen Indikatoren hinterlegt.", { size: 8.6, color: COLORS.muted });
	} else {
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Typ & Kategorie", width: 102 },
				{ header: "Beschreibung & technischer Wert", width: 295 },
				{ header: "Betroffene Websites", width: 110 },
			],
			rows: dossier.indicators.map((ind): TableCellInput[] => [
				{
					badge: { label: ind.links ? "Verbindend" : "Technisch", tone: ind.links ? "blue" : "slate" },
					text: indicatorCategoryLabel(ind.kind),
					font: "bold",
					size: 7.4,
				},
				{
					// 295pt wide keeps 64-char SHA-256 values on a single unbroken line at 6.6pt Courier
					text: describeIndicator(ind),
					size: 7.8,
					subtext: `Kennung: ${ind.value}`,
					subFont: "mono",
					subSize: 6.6,
					subColor: COLORS.navyMid,
				},
				{
					text: `${ind.sites.length} ${ind.sites.length === 1 ? "Seite" : "Seiten"}`,
					font: "bold",
					size: 7.5,
					subtext: ind.sites.slice(0, 4).map((u) => {
						try {
							return new URL(u).host;
						} catch {
							return truncateText(u, 26);
						}
					}).join("\n") + (ind.sites.length > 4 ? `\n+${ind.sites.length - 4} weitere` : ""),
					subFont: "mono",
					subSize: 6.4,
				},
			]),
		});
	}

	const bytes = await builder.finish();
	return { kind: "sites_indicators", fileName, mimeType: "application/pdf", bytes, sha256: sha256Hex(bytes) };
}
