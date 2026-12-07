import { publicEvidenceUrl } from "../../campaign/urls";
import { serviceIdentity } from "../../network/service_identity";
import { sha256Hex } from "../../util/hash";
import { countryName, countryRoutes, directComplaint, isEuMemberState } from "../countries";
import { nodeHolder, type InfrastructureNode } from "../infrastructure";
import { germanDate, germanDateTime } from "../render";
import { drawCampaignTimeline, drawJurisdictionAndReportCharts, drawKpiStrip } from "./charts";
import { DossierPdfBuilder, type TableCellInput } from "./layout";
import { COLORS, CONTENT_WIDTH, MARGIN_X, type BadgeTone } from "./theme";
import {
	buildCampaignMilestones,
	buildProviderTimeline,
	computeReportingStats,
	summarizeByProvider,
	type ProviderTimelineEntry,
} from "./timeline";
import {
	germanDateTimeShort,
	mjpPdfFilename,
	roleBadgeLabel,
	toWinAnsiSafe,
	truncateText,
	type GeneratedMjpPdf,
	type MjpPdfParams,
} from "./types";

const SERVICE = new URL(serviceIdentity.url).host;

function sortInfrastructureDeFirst(nodes: readonly InfrastructureNode[]): Array<{ code: string; nodes: InfrastructureNode[] }> {
	const byCountry = new Map<string, InfrastructureNode[]>();
	for (const node of nodes) {
		const code = node.country ?? node.serverCountry ?? node.networkCountry ?? "";
		byCountry.set(code, [...(byCountry.get(code) ?? []), node]);
	}
	const rank = (code: string) => (code === "DE" ? 0 : !code ? 3 : isEuMemberState(code) ? 1 : 2);
	return [...byCountry.entries()]
		.sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
		.map(([code, members]) => ({ code, nodes: members }));
}

function highlightTag(h: ProviderTimelineEntry["highlight"]): { label: string; tone: BadgeTone } | undefined {
	switch (h) {
		case "origin_disclosure":
			return { label: "Origin-Offenlegung", tone: "emerald" };
		case "takedown_confirmed":
			return { label: "Sperrung bestätigt", tone: "emerald" };
		case "preservation_ack":
			return { label: "Datensicherung", tone: "blue" };
		case "rejected":
			return { label: "Abgelehnt", tone: "red" };
		default:
			return undefined;
	}
}

function statusBucketTone(bucket: "confirmed" | "submitted" | "pending" | "failed"): BadgeTone {
	switch (bucket) {
		case "confirmed":
			return "emerald";
		case "submitted":
			return "blue";
		case "pending":
			return "amber";
		case "failed":
			return "red";
	}
}

function roleBadgeTone(role: InfrastructureNode["role"]): BadgeTone {
	switch (role) {
		case "hosting":
			return "emerald";
		case "operator_server":
			return "red";
		case "cdn":
			return "blue";
		case "payment":
			return "amber";
		default:
			return "slate";
	}
}

function drawCountryBanner(builder: DossierPdfBuilder, code: string, providerCount: number): void {
	const headingTitle = code ? `${countryName(code).de} (${code})` : "Staat nicht ermittelt";
	const routes = code ? countryRoutes(code) : [];
	const hasBudapest = routes.some((r) => r.de.includes("Vertragsstaat der Budapest-Konvention"));
	const badgeLabel =
		code === "DE"
			? "INLAND · §§ 95, 100j StPO"
			: code && isEuMemberState(code)
				? "EU · VO (EU) 2023/1543 (e-Evidence)"
				: hasBudapest
					? "DRITTSTAAT · ART. 29 BUDAPEST / RECHTSHILFE"
					: code
						? "DRITTSTAAT · RECHTSHILFE"
						: "ZUORDNUNG OFFEN";
	const tone: BadgeTone = code === "DE" ? "emerald" : code && isEuMemberState(code) ? "blue" : "slate";

	const bannerH = 26;
	// Keep country banner + legal routes callout + at least the first provider card together.
	builder.ensureSpace(bannerH + 175);
	const topY = builder.cursorY;
	const bottomY = topY - bannerH;
	const page = builder.currentPage;

	page.drawRectangle({
		x: MARGIN_X,
		y: bottomY,
		width: CONTENT_WIDTH,
		height: bannerH,
		color: code === "DE" ? COLORS.emeraldBg : COLORS.surfaceAlt,
		borderColor: code === "DE" ? COLORS.emeraldBorder : COLORS.border,
		borderWidth: 0.8,
	});
	page.drawRectangle({
		x: MARGIN_X,
		y: bottomY,
		width: 3.5,
		height: bannerH,
		color: code === "DE" ? COLORS.emeraldBar : code && isEuMemberState(code) ? COLORS.blueBar : COLORS.navyMid,
	});

	page.drawText(toWinAnsiSafe(headingTitle), {
		x: MARGIN_X + 11,
		y: topY - 16.5,
		size: 10.5,
		font: builder.bold,
		color: code === "DE" ? COLORS.emeraldText : COLORS.navy,
	});

	const countText = `${providerCount} ${providerCount === 1 ? "Anbieter" : "Anbieter"}`;
	const countW = builder.regular.widthOfTextAtSize(countText, 7.6);
	const badgeW = builder.measureText(badgeLabel, "bold", 6.6) + 10;
	const badgeX = MARGIN_X + CONTENT_WIDTH - 8 - badgeW;
	builder.drawBadge(badgeX, topY - 6, badgeLabel, tone, { size: 6.6, height: 13.5, padX: 5 });
	page.drawText(countText, {
		x: badgeX - countW - 8,
		y: topY - 15.5,
		size: 7.6,
		font: builder.regular,
		color: COLORS.muted,
	});

	builder.setCursorY(bottomY - 6);
}

function drawProviderNodeCard(builder: DossierPdfBuilder, node: InfrastructureNode, countryCode: string): void {
	const holder = nodeHolder(node, "de");
	const roleBadge = roleBadgeLabel(node.role);
	const padX = 10;
	const padY = 8;
	const innerW = CONTENT_WIDTH - padX * 2;

	const metaPairs: Array<[string, string]> = [];
	if (node.resources.length) {
		const resLabel =
			node.role === "payment"
				? "Zahlungskennung / IBAN"
				: node.role === "operator_server"
					? "Kennung / Endpunkt"
					: "Ressourcen (IP / ASN)";
		metaPairs.push([resLabel, node.resources.join(", ")]);
	}
	if (node.hosts?.length) metaPairs.push(["Domains am Origin", node.hosts.join(", ")]);
	if (node.serverCountry && node.serverCountry !== node.country) {
		metaPairs.push(["Serverstandort", `${countryName(node.serverCountry).de} (${node.serverCountry})`]);
	}
	if (node.networkCountry && node.networkCountry !== node.country) {
		metaPairs.push(["Netz registriert in", `${countryName(node.networkCountry).de} (${node.networkCountry})`]);
	}
	if (node.contacts.length) metaPairs.push(["Abuse- / Sicherungskontakt", node.contacts.join(", ")]);
	if (node.sites.length) metaPairs.push([`Betroffene URLs (${node.sites.length})`, node.sites.join(", ")]);

	const labelW = 116;
	const valW = innerW - labelW - 8;
	const wrappedMeta = metaPairs.map(([label, value]) => ({
		label: toWinAnsiSafe(label),
		lines: builder.wrapText(value, builder.mono, 7.2, valW),
	}));

	const leadLines = node.lead?.facts.de
		? builder.wrapText(`Behörden- & Aufbewahrungshinweis: ${node.lead.facts.de}`, builder.regular, 8, innerW)
		: [];
	const deNote =
		countryCode === "DE" && (node.role === "hosting" || node.role === "operator_server")
			? "Ermittlungsansatz DE: Unverzügliche Bestands-, Vertrags- und Zahlungsdatenabfrage (§ 100j StPO / § 95 StPO) beim deutschen Anbieter sowie Prüfung, ob das Kundenkonto von den Tätern angelegt oder ein Kundenserver kompromittiert (Intruder) wurde."
			: undefined;
	const deNoteLines = deNote ? builder.wrapText(deNote, builder.bold, 7.7, innerW) : [];

	const titleLines = builder.wrapText(holder, builder.bold, 9.2, innerW - 95);
	const headerH = Math.max(17, titleLines.length * 12) + 8;
	const metaH = wrappedMeta.reduce((sum, r) => sum + Math.max(1, r.lines.length) * 9.8 + 2.5, 0);
	const leadH = leadLines.length ? leadLines.length * 10.8 + 5 : 0;
	const deH = deNoteLines.length ? deNoteLines.length * 10.4 + 6 : 0;
	const totalH = padY * 2 + headerH + metaH + leadH + deH;

	builder.ensureSpace(totalH + 8);
	const topY = builder.cursorY;
	const bottomY = topY - totalH;
	const page = builder.currentPage;

	page.drawRectangle({
		x: MARGIN_X,
		y: bottomY,
		width: CONTENT_WIDTH,
		height: totalH,
		color: COLORS.white,
		borderColor: countryCode === "DE" ? COLORS.emeraldBorder : COLORS.border,
		borderWidth: 0.7,
	});

	let cy = topY - padY;
	// Role badge on top right
	const rBadgeW = Math.min(115, builder.measureText(roleBadge, "bold", 6.6) + 10);
	builder.drawBadge(MARGIN_X + CONTENT_WIDTH - padX - rBadgeW, cy + 1, roleBadge, roleBadgeTone(node.role), {
		size: 6.6,
		height: 13,
		padX: 5,
		maxWidth: 115,
	});

	let ty = cy - 8.5;
	for (const line of titleLines) {
		page.drawText(line, { x: MARGIN_X + padX, y: ty, size: 9.2, font: builder.bold, color: COLORS.navy });
		ty -= 12;
	}
	cy -= headerH;

	page.drawLine({
		start: { x: MARGIN_X + padX, y: cy + 4 },
		end: { x: MARGIN_X + CONTENT_WIDTH - padX, y: cy + 4 },
		thickness: 0.45,
		color: COLORS.borderLight,
	});

	for (const row of wrappedMeta) {
		page.drawText(row.label, {
			x: MARGIN_X + padX,
			y: cy - 7,
			size: 7.3,
			font: builder.bold,
			color: COLORS.muted,
		});
		let ly = cy - 7;
		for (const line of row.lines) {
			page.drawText(line, {
				x: MARGIN_X + padX + labelW + 8,
				y: ly,
				size: 7.2,
				font: builder.mono,
				color: COLORS.text,
			});
			ly -= 9.8;
		}
		cy -= Math.max(1, row.lines.length) * 9.8 + 2.5;
	}

	if (leadLines.length) {
		cy -= 3;
		for (const line of leadLines) {
			page.drawText(line, { x: MARGIN_X + padX, y: cy - 7.5, size: 8, font: builder.regular, color: COLORS.text });
			cy -= 10.8;
		}
	}

	if (deNoteLines.length) {
		cy -= 4;
		for (const line of deNoteLines) {
			page.drawText(line, { x: MARGIN_X + padX, y: cy - 7.2, size: 7.7, font: builder.bold, color: COLORS.emeraldText });
			cy -= 10.4;
		}
	}

	builder.setCursorY(bottomY - 8);
}

export async function generateProvidersPreservationPdf(params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	const { dossier, complainant, caseTag } = params;
	const fileName = mjpPdfFilename("providers_preservation", dossier.campaignId);
	const grouped = sortInfrastructureDeFirst(dossier.infrastructure);
	const timeline = await buildProviderTimeline(dossier, params.loadMail);
	const stats = computeReportingStats(dossier, timeline);
	const providerSummaries = summarizeByProvider(dossier, timeline);
	const milestones = buildCampaignMilestones(dossier, timeline);

	const builder = await DossierPdfBuilder.create({
		title: `Anlage 03: Anbieter, Meldungen und Herausgabe – Kampagne ${dossier.campaignId}`,
		subject: `Anbieter-Korrespondenz, Meldechronologie, Infrastruktur nach Staaten und EU e-Evidence-Adressaten der Kampagne ${dossier.campaignId}`,
		author: complainant.name,
		headerLeft: `Anlage 03: Anbieter & Herausgabe · Kampagne ${dossier.campaignId}`,
		headerRight: caseTag,
		footerLeft: `${SERVICE} · ${fileName} · Stand ${germanDate(dossier.generatedAt)}`,
	});

	// --- Annex 03 Header ---
	builder.drawAnnexHeader({
		badge: "ANLAGE 03 · ANBIETER, CHRONOLOGIE & HERAUSGABE",
		title: "Anbieter-Meldungen, Korrespondenzverlauf & Herausgabe-Adressaten",
		subtitle: `Kampagne ${dossier.campaignId} · ${dossier.infrastructure.length} Anbieter in ${grouped.length} ${grouped.length === 1 ? "Staat" : "Staaten"} · ${stats.totalReports} Meldungen · ${stats.inboundReplies} Antworten · Stand ${germanDateTime(dossier.generatedAt)}`,
	});

	builder.drawCalloutBox(
		"Systematik dieser Anlage",
		[
			"Abschnitt 1 und 2 dokumentieren visuell und chronologisch sämtliche Missbrauchsmeldungen an Hoster, Registrare und CDN-Anbieter sowie alle eingegangenen Anbieter-Antworten (einschließlich Origin-Offenlegungen und Sperrbestätigungen). Abschnitt 3 gliedert die datenhaltende Infrastruktur streng nach Jurisdiktion: Deutschland (DE, §§ 95, 100j StPO) vorangestellt, gefolgt von EU-Mitgliedstaaten (Europäische Herausgabeanordnung nach VO (EU) 2023/1543 – EU e-Evidence) und Drittstaaten (Budapest-Konvention Art. 29 / Rechtshilfe).",
			`Vollständiges Beweisarchiv mit Original-.eml-Nachrichten und länderspezifischen englischen Anhängen: ${publicEvidenceUrl(dossier.campaignId)}`,
		],
		grouped[0]?.code === "DE" ? "emerald" : "blue",
	);

	// --- Section 1: Visualizations (Bar Charts + Reporting KPIs) ---
	builder.drawSectionHeading(
		"1",
		"Visualisierung: Jurisdiktionen und Meldeergebnisse",
		"Verteilung der Infrastruktur nach Sitzstaat der datenhaltenden Gesellschaft sowie aktueller Status aller Anbieter-Meldungen.",
	);

	drawJurisdictionAndReportCharts(builder, dossier, stats);

	drawKpiStrip(builder, [
		{ label: "Meldungen", value: String(stats.totalReports), subtext: `an ${stats.uniqueProviders} Anbieter`, tone: "blue" },
		{ label: "Bestätigt", value: String(stats.confirmed), subtext: "bestätigt / gesperrt", tone: "emerald" },
		{ label: "Ausstehend", value: String(stats.pending), subtext: "Antwort offen", tone: stats.pending > 0 ? "amber" : "slate" },
		{ label: "Antworten", value: String(stats.inboundReplies), subtext: `${stats.takedownConfirmations} Sperrbestätig.`, tone: stats.inboundReplies > 0 ? "emerald" : "slate" },
		{ label: "Origin-Hinweise", value: String(stats.originDisclosures), subtext: "Hoster offengelegt", tone: stats.originDisclosures > 0 ? "emerald" : "slate" },
	]);

	// --- Section 2: Unified Provider Reporting & Correspondence Timeline ---
	builder.drawSectionHeading(
		"2",
		"Chronologie: Wer wurde wann gemeldet? Wer hat wann geantwortet?",
		"Lückenlose zeitliche Abfolge aller ausgehenden Missbrauchsmeldungen und eingegangenen Anbieter-Rückmeldungen.",
	);

	drawCampaignTimeline(builder, milestones, "MEILENSTEINE DER MELDUNGEN UND RÜCKMELDUNGEN");

	if (providerSummaries.length) {
		builder.drawSubheading(`2.1 Übersicht nach kontaktiertem Anbieter (${providerSummaries.length})`);
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Anbieter & Kontakt", width: 150 },
				{ header: "Kanal", width: 58 },
				{ header: "Seiten", width: 38, align: "right" },
				{ header: "Meld. / Antw.", width: 64, align: "right" },
				{ header: "Status", width: 82 },
				{ header: "Ticket-IDs & Ergebnis", width: 115 },
			],
			rows: providerSummaries.map((row): TableCellInput[] => [
				{
					text: row.provider,
					font: "bold",
					subtext: row.contacts.join(", ") || "–",
					subFont: "mono",
					subSize: 6.5,
				},
				{ text: row.channels.join(", "), size: 7.3 },
				{ text: String(row.siteCount), font: "bold" },
				{ text: `${row.reportCount} / ${row.replyCount}`, font: "bold" },
				{ badge: { label: row.latestStatus, tone: statusBucketTone(row.latestBucket) } },
				{
					text: row.tickets.length ? row.tickets.slice(0, 3).join(", ") : "–",
					font: row.tickets.length ? "mono" : "regular",
					size: 7,
					subtext: row.hasOriginDisclosure ? "Origin-Hoster offengelegt" : row.replyCount ? `${row.replyCount} E-Mail-Antwort(en)` : undefined,
					subColor: row.hasOriginDisclosure ? COLORS.emeraldText : COLORS.muted,
				},
			]),
		});
	}

	builder.drawSubheading(`2.2 Vollständige Melde- und Korrespondenz-Chronologie (${timeline.length} Vorgänge)`);
	if (!timeline.length) {
		builder.drawParagraph("Es wurden bislang keine ausgehenden Meldungen oder Anbieter-Antworten protokolliert.", {
			size: 8.5,
			color: COLORS.muted,
		});
	} else {
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Zeitpunkt", width: 56 },
				{ header: "Richtung", width: 61 },
				{ header: "Anbieter & Kanal", width: 76 },
				{ header: "Empfänger / Absender", width: 106 },
				{ header: "Ticket / Status", width: 66 },
				{ header: "Betreff & Auszug", width: 142 },
			],
			rows: timeline.map((entry): TableCellInput[] => {
				const isInbound = entry.direction === "inbound";
				const tag = highlightTag(entry.highlight);
				const summaryParts: string[] = [];
				if (tag) summaryParts.push(`[${tag.label}]`);
				summaryParts.push(truncateText(entry.subject, 88));
				const subLines = [
					`Seite: ${entry.siteHost}`,
					entry.excerpt ? truncateText(entry.excerpt, 240) : undefined,
				].filter(Boolean);

				return [
					{ text: germanDateTimeShort(entry.occurredAt), size: 6.9 },
					{
						badge: {
							label: isInbound ? "<- Antwort" : "-> Gemeldet",
							tone: isInbound ? "emerald" : "blue",
						},
					},
					{
						text: entry.provider,
						font: "bold",
						size: 7.2,
						subtext: entry.channel,
					},
					{
						text: truncateText(entry.party, 34),
						font: "mono",
						size: 6.2,
					},
					{
						text: entry.status,
						font: "bold",
						size: 7,
						color: isInbound ? COLORS.emeraldText : entry.statusBucket === "failed" ? COLORS.redText : COLORS.text,
						subtext: entry.ticketId ? `Ticket: ${entry.ticketId}` : undefined,
						subFont: "mono",
						subSize: 6.2,
					},
					{
						text: summaryParts.join(" "),
						font: tag ? "bold" : "regular",
						size: 7.2,
						color: tag?.tone === "emerald" ? COLORS.emeraldText : tag?.tone === "red" ? COLORS.redText : COLORS.text,
						subtext: subLines.join("\n"),
						subSize: 6.5,
					},
				];
			}),
		});
	}

	// --- Section 3: Country-Grouped Infrastructure & Legal Preservation / Production ---
	builder.drawSectionHeading(
		"3",
		`Infrastruktur, Rechtsgrundlagen und Herausgabe nach Staaten (${dossier.infrastructure.length} Anbieter)`,
		"Geordnet nach Sitzstaat der Gesellschaft mit Kundendaten (Deutschland zuerst, danach EU-Mitgliedstaaten, danach Drittstaaten).",
	);

	if (!grouped.length) {
		builder.drawParagraph("Für diese Kampagne wurden noch keine Anbieter-Infrastrukturdaten ermittelt.", {
			size: 8.8,
			color: COLORS.muted,
		});
	} else {
		for (const { code, nodes } of grouped) {
			drawCountryBanner(builder, code, nodes.length);
			if (code) {
				const routes = countryRoutes(code).map((r) => `• ${r.de}`);
				const direct = directComplaint(code);
				if (direct) routes.push(`• Direkter Weg vor Ort: ${direct.de}`);
				if (routes.length) {
					builder.drawCalloutBox(
						`Rechtsgrundlagen & Ermittlungsweg für ${countryName(code).de} (${code})`,
						routes,
						code === "DE" ? "emerald" : isEuMemberState(code) ? "blue" : "slate",
					);
				}
			}
			for (const node of nodes) {
				drawProviderNodeCard(builder, node, code);
			}
			builder.spacer(4);
		}
	}

	const bytes = await builder.finish();
	return { kind: "providers_preservation", fileName, mimeType: "application/pdf", bytes, sha256: sha256Hex(bytes) };
}
