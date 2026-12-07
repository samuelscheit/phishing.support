import { publicCampaignUrl, publicEvidenceUrl } from "../../campaign/urls";
import { serviceIdentity } from "../../network/service_identity";
import { sha256Hex } from "../../util/hash";
import { countryAnnexes } from "../annex";
import { germanInfrastructureFromDossier } from "../authorities";
import { countryName, countryRoutes, isEuMemberState } from "../countries";
import type { Dossier, DossierSite } from "../dossier";
import { nodeHolder, ROLE_LABEL, type InfrastructureNode } from "../infrastructure";
import { describeIndicator, germanDate, germanDateTime } from "../render";
import { drawAttackFlowDiagram, drawCampaignTimeline, drawKpiStrip } from "./charts";
import { DossierPdfBuilder, type TableCellInput } from "./layout";
import { COLORS, type BadgeTone } from "./theme";
import { buildCampaignMilestones, buildProviderTimeline, computeReportingStats, summarizeByProvider } from "./timeline";
import {
	germanDateTimeShort,
	indicatorCategoryLabel,
	mjpPdfFilename,
	reportStatusBucket,
	reportStatusLabel,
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

function durationLabel(firstIso: string, lastIso: string): string {
	const start = Date.parse(firstIso);
	const end = Date.parse(lastIso);
	if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return "1 Tag";
	const hours = Math.max(1, Math.round((end - start) / 3_600_000));
	if (hours < 48) return `${hours} Std.`;
	const days = Math.max(1, Math.round(hours / 24));
	return `${days} Tage`;
}

function siteStatusBadge(site: DossierSite): { label: string; tone: BadgeTone } {
	if (!site.reports.length) return { label: "Offen", tone: "amber" };
	const buckets = site.reports.map((r) => reportStatusBucket(r.status));
	if (buckets.includes("confirmed")) return { label: "Bestätigt", tone: "emerald" };
	if (buckets.includes("submitted")) return { label: "Gemeldet", tone: "blue" };
	if (buckets.includes("pending")) return { label: "Ausstehend", tone: "amber" };
	return { label: "Fehlgeschlagen", tone: "red" };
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

function buildCampaignNarrative(dossier: Dossier, focusSites: readonly DossierSite[]): string {
	const one = focusSites.length === 1;
	const sortedSeen = focusSites.map((s) => s.firstSeenAt).sort();
	const when = one
		? `Die betroffene Website wurde am ${germanDateTime(sortedSeen[0] ?? dossier.firstSeenAt)} erfasst.`
		: `Die ${focusSites.length} Websites wurden im Zeitraum vom ${germanDateTime(sortedSeen[0] ?? dossier.firstSeenAt)} bis ${germanDateTime(sortedSeen.at(-1) ?? dossier.lastSeenAt)} erfasst.`;
	const brands = dossier.impersonates.length
		? ` ${one ? "Sie ahmt" : "Sie ahmen"} dabei den Internetauftritt von ${dossier.impersonates.join(", ")} täuschend echt nach.`
		: "";
	const fields = dossier.dataRequested.length
		? ` Besucher werden aufgefordert, dort ${dossier.dataRequested.join(", ")} einzugeben.`
		: "";
	return `${when}${brands}${fields}`;
}

export async function generateComplaintPdf(params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	const { dossier, complainant, authority, caseTag } = params;
	const isSupplement = params.mode === "supplement";
	const focusSites = isSupplement && params.newSites?.length ? params.newSites : dossier.sites;
	const fileName = mjpPdfFilename("complaint", dossier.campaignId, isSupplement);
	const sitesAnnexName = mjpPdfFilename("sites_indicators", dossier.campaignId);
	const providersAnnexName = mjpPdfFilename("providers_preservation", dossier.campaignId);

	const title = isSupplement ? "Nachtrag zur Strafanzeige gegen Unbekannt" : "Strafanzeige gegen Unbekannt";
	const brandTag = dossier.impersonates.length ? ` (${dossier.impersonates.slice(0, 3).join(", ")})` : "";
	const subject = isSupplement
		? `Nachtrag${params.caseReference ? ` zu Az. ${params.caseReference}` : ""} – ${focusSites.length} ${focusSites.length === 1 ? "weitere Website" : "weitere Websites"} der Phishing-Kampagne ${dossier.campaignId}${brandTag} [${caseTag}]`
		: `Phishing-Kampagne ${dossier.campaignId} mit ${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"}${brandTag} – Verdacht §§ 263a, 269, 202a, 202b StGB [${caseTag}]`;

	const timeline = await buildProviderTimeline(dossier, params.loadMail);
	const stats = computeReportingStats(dossier, timeline);
	const milestones = buildCampaignMilestones(dossier, timeline);
	const providerRows = summarizeByProvider(dossier, timeline);
	const deNodes = germanInfrastructureFromDossier(dossier);
	const euNodes = dossier.infrastructure.filter((n) => n.country && n.country !== "DE" && isEuMemberState(n.country));
	const linkingIndicators = dossier.indicators.filter((i) => i.links || i.kind === "origin_ip");
	const strictLinkingCount = dossier.indicators.filter((i) => i.links).length;

	const builder = await DossierPdfBuilder.create({
		title,
		subject,
		author: complainant.name,
		headerLeft: `${isSupplement ? "Nachtrag zur Strafanzeige" : "Strafanzeige"} · Kampagne ${dossier.campaignId}`,
		headerRight: `${caseTag}${params.caseReference ? ` · Az. ${params.caseReference}` : ""}`,
		footerLeft: `${SERVICE} · ${fileName} · Stand ${germanDate(dossier.generatedAt)}`,
	});

	// --- Page 1: DIN-5008 Letterhead ---
	const senderReturnLine = `${complainant.name} · ${SERVICE} · ${complainant.addressLines.join(" · ")}${complainant.phone ? ` · Tel. ${complainant.phone}` : ""}`;
	builder.drawDin5008Letterhead({
		brandTitle: SERVICE,
		brandSubtitle: "Elektronische Strafanzeige · ERVV / MJP (§ 32a StPO)",
		senderReturnLine,
		recipientLines: [authority.name, ...authority.postalAddress],
		metaTitle: "Verfahrens- und Vorgangsdaten",
		metaRows: [
			["Datum", germanDateTime(dossier.generatedAt)],
			["Kampagnen-ID", dossier.campaignId],
			["Aktenzeichen", params.caseReference?.trim() ? params.caseReference.trim() : "neu (Erstverfahren)"],
			["Unser Zeichen", caseTag],
			["Umfang", `${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"} · ${dossier.infrastructure.length} Anbieter`],
			["Übermittlung", "Mein Justizpostfach (MJP / EGVP) · § 32a Abs. 4 Nr. 4 StPO"],
			["Beweis-ZIP", publicEvidenceUrl(dossier.campaignId)],
		],
		docBadge: isSupplement ? "NACHTRAG ZUR STRAFANZEIGE" : "STRAFANZEIGE GEGEN UNBEKANNT",
		docBadgeTone: isSupplement ? "amber" : "blue",
		title,
		subtitle: subject,
	});

	// --- Executive KPI Strip ---
	const rangeSub = `${germanDate(dossier.firstSeenAt)} – ${germanDate(dossier.lastSeenAt)}`;
	drawKpiStrip(builder, [
		{
			label: "Phishing-Seiten",
			value: String(dossier.sites.length),
			subtext: isSupplement
				? `${focusSites.length} neu im Nachtrag`
				: dossier.impersonates.length
					? truncateText(dossier.impersonates.slice(0, 2).join(", "), 22)
					: "Kampagnen-Seiten",
			tone: "red",
		},
		{
			label: "Zeitraum",
			value: durationLabel(dossier.firstSeenAt, dossier.lastSeenAt),
			subtext: rangeSub,
			tone: "navy",
		},
		{
			label: "DE- / EU-Server",
			value: `${deNodes.length} DE · ${euNodes.length} EU`,
			subtext: deNodes.length > 0 ? "Inland (§§ 95, 100j StPO)" : "EU / Drittstaaten",
			tone: deNodes.length > 0 ? "emerald" : "blue",
		},
		{
			label: "Meldungen",
			value: `${stats.totalReports} / ${stats.inboundReplies}`,
			subtext: `${stats.confirmed} bestätigt · ${stats.inboundReplies} Antw.`,
			tone: stats.inboundReplies > 0 || stats.confirmed > 0 ? "blue" : "amber",
		},
		{
			label: "Indikatoren",
			value: String(strictLinkingCount || linkingIndicators.length),
			subtext: `verbindend (${dossier.indicators.length} gesamt)`,
			tone: "slate",
		},
	]);

	// --- Prominent DE-Infrastructure Callout ---
	if (deNodes.length > 0) {
		const deLines = deNodes.map((node) => {
			const holder = nodeHolder(node, "de");
			const extraResources = node.resources.filter((r) => !holder.includes(r));
			const parts = [
				`${ROLE_LABEL[node.role].de}: ${holder}`,
				extraResources.length ? extraResources.join(", ") : undefined,
				node.contacts.length ? `Abuse: ${node.contacts.join(", ")}` : undefined,
			].filter(Boolean);
			return `• ${parts.join(" · ")}`;
		});
		builder.drawCalloutBox(
			`Schwerpunkt Inland: Deutsche Server-/Anbieter-Infrastruktur (${deNodes.length} ${deNodes.length === 1 ? "Anbieter" : "Anbieter"} in DE)`,
			[
				"Diese Phishing-Kampagne nutzt Infrastruktur in Deutschland. Es wird angeregt, unverzüglich Bestands-, Vertrags-, Zahlungs- und Zugriffsdaten gemäß §§ 95, 100j StPO beim jeweiligen deutschen Anbieter zu erheben und zu prüfen, ob der Server durch die Täter angemietet oder ein Kundenserver durch unbefugte Dritte kompromittiert (Intruder) wurde:",
				...deLines,
			],
			"emerald",
		);
	}

	// --- Formal Opening ---
	builder.drawParagraph("Sehr geehrte Damen und Herren,", { font: "bold", size: 9.2, spaceAfter: 5 });
	if (isSupplement) {
		const refPhrase = params.caseReference?.trim()
			? `zu dem dortigen Verfahren (Az. ${params.caseReference.trim()})`
			: `zu unserer Strafanzeige vom ${params.complaintSentAt ? germanDate(params.complaintSentAt) : "(Erstübermittlung)"}`;
		builder.drawParagraph(
			`${refPhrase} übermitteln wir für ${SERVICE} diesen Nachtrag zu ${focusSites.length === 1 ? "einer weiteren Website" : `${focusSites.length} weiteren Websites`} derselben Phishing-Kampagne. Die Kampagne umfasst damit insgesamt ${dossier.sites.length} gerichtsfest gesicherte Websites. Anzeigeerstatter und Ansprechpartner bleibt der Unterzeichnende.`,
			{ size: 9 },
		);
	} else {
		builder.drawParagraph(
			`hiermit erstatten wir für ${SERVICE} Strafanzeige gegen Unbekannt wegen des Verdachts des Computerbetrugs und seiner Vorbereitung (§ 263a Abs. 1 und 3 StGB), der Fälschung beweiserheblicher Daten (§ 269 StGB), des Ausspähens und Abfangens von Daten (§§ 202a, 202b StGB) sowie aller weiteren in Betracht kommenden Straftaten. Anzeigeerstatter und persönlicher Ansprechpartner für Rückfragen ist der Unterzeichnende.`,
			{ size: 9 },
		);
	}

	// --- Visualizations: Attack Flow + Campaign Chronology ---
	drawAttackFlowDiagram(builder, dossier);
	drawCampaignTimeline(builder, milestones);

	// --- Section 1: Sachverhalt & Methodik ---
	builder.drawSectionHeading("1", "Sachverhalt und Untersuchungsmethodik");
	builder.drawParagraph(
		`${SERVICE} nimmt Hinweise zu Phishing-Websites entgegen, sichert die aufgerufenen Seiten forensisch mit Zeitstempel und meldet sie den beteiligten Hostern, Registraren und CDN-Anbietern zur Sperrung. Die in dieser Kampagne zusammengefassten Websites werden aufgrund der nachfolgend dokumentierten technischen Merkmale denselben Tätern zugerechnet. ${buildCampaignNarrative(dossier, focusSites)}`,
		{ size: 9 },
	);
	builder.drawCalloutBox(
		"Hinweis zur Beweiserhebung (ausschließlich synthetische Testdaten)",
		[
			"Bei der technischen Prüfung und dem interaktiven Durchlaufen der Phishing-Formulare wurden ausschließlich synthetische, eigens erzeugte Testwerte eingegeben. Personenbezogene Daten realer Geschädigter wurden weder abgerufen noch verwendet. Sämtliche einzelnen Eingabeschritte und beobachteten Datenabflüsse sind in Anlage 02 dokumentiert.",
		],
		"blue",
	);
	builder.drawParagraph(`Laufend aktualisierte Kampagnen-Übersicht (inkl. aktuellem Sperrstatus): ${publicCampaignUrl(dossier.campaignId)}`, {
		font: "mono",
		size: 8,
		color: COLORS.navyMid,
	});

	// --- Section 2: Verbindende Merkmale ---
	builder.drawSectionHeading(
		"2",
		isSupplement ? "Merkmale, die die neuen Websites mit der Kampagne verbinden" : "Verbindende Merkmale und Tatzusammenhang",
		"Technische Indikatoren, die die Websites derselben Tätergruppierung zuordnen (vollständige Liste inkl. Prüfsummen in Anlage 02).",
	);
	const displayIndicators = isSupplement
		? linkingIndicators.filter((ind) => ind.sites.some((url) => focusSites.some((s) => s.url === url)))
		: linkingIndicators;
	const indList = displayIndicators.length ? displayIndicators : linkingIndicators;

	if (!indList.length) {
		builder.drawParagraph("Die Zuordnung erfolgt über Infrastruktur- und Inhaltsmerkmale (Details siehe Anlage 02).", {
			size: 8.8,
			color: COLORS.muted,
		});
	} else {
		builder.drawTable({
			columns: [
				{ header: "Kategorie", width: 112 },
				{ header: "Ermittlungsrelevanter Befund", width: 320 },
				{ header: "Seiten", width: 75, align: "right" },
			],
			rows: indList.slice(0, 12).map((ind): TableCellInput[] => [
				{
					badge: { label: ind.links ? "Verbindend" : "Infrastruktur", tone: ind.links ? "blue" : "slate" },
					text: indicatorCategoryLabel(ind.kind),
					font: "bold",
					size: 7.6,
				},
				{
					text: describeIndicator(ind),
					size: 8,
				},
				{
					text: `${ind.sites.length} ${ind.sites.length === 1 ? "Seite" : "Seiten"}`,
					font: "bold",
					size: 8,
				},
			]),
		});
	}

	// --- Section 3: Betroffene Websites (Kurzübersicht) ---
	const maxInlineSites = 15;
	builder.drawSectionHeading(
		"3",
		isSupplement ? `Neu erfasste Websites (${focusSites.length})` : `Betroffene Websites (${focusSites.length})`,
		`Kurzübersicht der Kampagnen-Domains. Vollständige Bildschirmfotos, Schritt-für-Schritt-Eingabeprotokolle und SHA-256-Prüfsummen siehe ${sitesAnnexName}.`,
	);

	builder.drawTable({
		compact: true,
		columns: [
			{ header: "#", width: 22 },
			{ header: "Host & URL", width: 175 },
			{ header: "Erfasst / Registriert", width: 96 },
			{ header: "Marke & Datenabfluss", width: 124 },
			{ header: "Meldestatus", width: 90 },
		],
		rows: focusSites.slice(0, maxInlineSites).map((site, idx): TableCellInput[] => {
			const badge = siteStatusBadge(site);
			const destSummary = site.dataDestinations.length
				? `${site.dataDestinations.length} ${site.dataDestinations.length === 1 ? "Endpunkt" : "Endpunkte"} (${site.dataDestinations[0]!.method})`
				: "Keine Übertragung erfasst";
			const repliesCount = site.correspondence.filter((m) => m.direction === "inbound").length;
			const reportSub = `${site.reports.length} Meld.${repliesCount ? ` · ${repliesCount} Antw.` : ""}`;
			return [
				{ text: String(idx + 1), font: "bold" },
				{
					text: site.host,
					font: "bold",
					subtext: truncateText(site.url, 68),
					subFont: "mono",
					subSize: 6.6,
				},
				{
					text: germanDateTimeShort(site.firstSeenAt),
					subtext: site.registeredAt ? `Reg.: ${germanDate(site.registeredAt)}` : site.registrar ? truncateText(site.registrar, 20) : "–",
				},
				{
					text: site.impersonates.length ? site.impersonates.join(", ") : "Phishing-Seite",
					font: "bold",
					subtext: destSummary,
				},
				{
					badge,
					subtext: reportSub,
				},
			];
		}),
	});
	if (focusSites.length > maxInlineSites) {
		builder.drawParagraph(
			`… sowie ${focusSites.length - maxInlineSites} weitere Websites vollständig dokumentiert in ${sitesAnnexName}.`,
			{ size: 8.3, color: COLORS.muted, font: "italic" },
		);
	}

	// --- Section 4: Stand der Anbieter-Meldungen & Rückmeldungen ---
	builder.drawSectionHeading(
		"4",
		"Stand der Anbieter-Meldungen und Rückmeldungen",
		`Zusammenfassung der kontaktierten Anbieter und erhaltenen Antworten. Vollständige Chronologie (wer wann gemeldet wurde und wer wann geantwortet hat) siehe ${providersAnnexName}.`,
	);

	if (!providerRows.length) {
		builder.drawParagraph("Es wurden bislang noch keine Anbieter-Meldungen dokumentiert.", { size: 8.8, color: COLORS.muted });
	} else {
		const pendingPhrase =
			stats.pending === 1 ? "1 Antwort steht noch aus" : `${stats.pending} Antworten stehen noch aus`;
		const originPhrase =
			stats.originDisclosures === 1
				? " (darunter 1 Origin-Server-Offenlegung)"
				: stats.originDisclosures > 1
					? ` (darunter ${stats.originDisclosures} Origin-Server-Offenlegungen)`
					: "";
		const replyPhrase =
			stats.inboundReplies === 1
				? "Es liegt 1 dokumentierte Anbieter-Rückmeldung vor"
				: `Es liegen ${stats.inboundReplies} dokumentierte Anbieter-Rückmeldungen vor`;
		builder.drawParagraph(
			`Insgesamt wurden ${stats.totalReports} ${stats.totalReports === 1 ? "Missbrauchsmeldung" : "Missbrauchsmeldungen"} an ${stats.uniqueProviders} Anbieter abgesetzt. Davon wurden ${stats.confirmed} bestätigt bzw. gesperrt, ${pendingPhrase}. ${replyPhrase}${originPhrase}.`,
			{ size: 8.8 },
		);
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Anbieter", width: 135 },
				{ header: "Kanal & Kontakt", width: 118 },
				{ header: "Seiten", width: 40, align: "right" },
				{ header: "Status", width: 88 },
				{ header: "Tickets & Rückmeldungen", width: 126 },
			],
			rows: providerRows.slice(0, 10).map((row): TableCellInput[] => {
				const notes: string[] = [];
				if (row.tickets.length) notes.push(`Ticket: ${row.tickets.slice(0, 2).join(", ")}`);
				if (row.replyCount > 0) notes.push(`${row.replyCount} ${row.replyCount === 1 ? "Antwort" : "Antworten"}`);
				if (row.hasOriginDisclosure) notes.push("Origin offengelegt");
				return [
					{ text: row.provider, font: "bold" },
					{
						text: row.channels.join(", "),
						subtext: row.contacts.length ? row.contacts.slice(0, 2).join(", ") : "–",
						subFont: "mono",
						subSize: 6.5,
					},
					{ text: String(row.siteCount), font: "bold" },
					{
						badge: { label: row.latestStatus, tone: statusBucketTone(row.latestBucket) },
					},
					{
						text: notes.length ? notes.join(" · ") : "Keine Rückmeldung",
						size: 7.4,
						color: row.hasOriginDisclosure ? COLORS.emeraldText : COLORS.text,
					},
				];
			}),
		});
	}

	// --- Section 5: Ermittlungsansätze & Datensicherung nach Staaten ---
	const groupedInfra = sortInfrastructureDeFirst(dossier.infrastructure);
	builder.drawSectionHeading(
		"5",
		"Ermittlungsansätze und Datensicherung nach Staaten",
		`Anbieter sind nach dem Sitzstaat der datenhaltenden Gesellschaft geordnet (Deutschland vorangestellt). Detaillierte Herausgabe-Adressaten und Rechtsgrundlagen siehe ${providersAnnexName}.`,
	);
	builder.drawParagraph(
		"Nach einer Sperrung löschen Hosting- und Domain-Anbieter Konto-, Zahlungs- und Zugriffsdaten erfahrungsgemäß oft binnen weniger Tage. Wir haben die Anbieter um Aufbewahrung gebeten, können eine Datensicherung jedoch nicht rechtlich erzwingen. Eine rasche behördliche Sicherung bzw. Abfrage wird daher angeregt.",
		{ size: 8.8 },
	);

	if (groupedInfra.length) {
		const infraTableRows: TableCellInput[][] = [];
		for (const { code, nodes } of groupedInfra) {
			const countryLabel = code ? `${countryName(code).de} (${code})` : "Staat nicht ermittelt";
			const badgeTone: BadgeTone = code === "DE" ? "emerald" : code && isEuMemberState(code) ? "blue" : "slate";
			const routes = code ? countryRoutes(code) : [];
			const isBudapest = routes.some((r) => r.de.includes("Vertragsstaat der Budapest-Konvention"));
			const legalShort =
				code === "DE"
					? "§§ 95, 100j StPO"
					: code && isEuMemberState(code)
						? "VO (EU) 2023/1543 (e-Evidence)"
						: isBudapest
							? "Art. 29 Budapest / 24/7 BKA"
							: code
								? "Rechtshilfeweg prüfen"
								: "Ermittlung erforderlich";
			for (const node of nodes) {
				infraTableRows.push([
					{
						badge: { label: code === "DE" ? "DE · Inland" : code && isEuMemberState(code) ? `EU · ${code}` : code || "Unbek.", tone: badgeTone },
						text: countryLabel,
						font: "bold",
						size: 7.6,
						subtext: legalShort,
						subSize: 6.6,
					},
					{
						text: nodeHolder(node, "de"),
						font: "bold",
						subtext: ROLE_LABEL[node.role].de,
					},
					{
						text: node.resources.length ? node.resources.join(", ") : "–",
						font: "mono",
						size: 7.2,
						subtext: node.contacts.length ? `Abuse: ${node.contacts.join(", ")}` : undefined,
						subFont: "mono",
						subSize: 6.5,
					},
				]);
			}
		}
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Staat & Instrument", width: 145 },
				{ header: "Anbieter & Rolle", width: 175 },
				{ header: "Ressourcen & Kontakt", width: 187 },
			],
			rows: infraTableRows,
		});
	}

	const annexes = countryAnnexes(dossier);
	if (annexes.length) {
		builder.drawParagraph(
			`Ausländische Anhänge im Beweis-ZIP: Für ${annexes.length === 1 ? "den ausländischen Staat" : `jeden der ${annexes.length} ausländischen Staaten`} liegt im ZIP-Archiv ein englischer Anhang (${annexes.map((a) => a.fileName).join(", ")}) mit vorausgefüllten Angaben für Sicherungsersuchen (Art. 29 Budapest-Konvention) bzw. Europäische Herausgabeanordnungen (VO (EU) 2023/1543) sowie zweisprachigem Straftatbestands-Wortlaut.`,
			{ size: 8.5, color: COLORS.muted },
		);
	}

	// --- Section 6: Beweismittel ---
	builder.drawSectionHeading("6", "Beweismittel und kryptografische Beweissicherung");
	builder.drawParagraph(
		"Für jede Website liegen ein vollständiger MHTML-Mitschnitt, Bildschirmfotos (inkl. eingeblendeter URL-Leiste und UTC-Zeitstempel), ein SHA-256-Prüfsummenmanifest über sämtliche Einzeldateien sowie ein qualifiziert verifizierbarer RFC-3161-Zeitstempel einer unabhängigen Zeitstempelstelle vor. Soweit unser Browser die Phishing-Formulare mit synthetischen Testwerten durchlaufen hat, dokumentiert ein ebenso zeitgestempeltes Besuchsprotokoll (visit-record.json, visit-protocol.txt) jede Eingabe sowie jede ausgelöste HTTP-Anfrage samt Serverantwort.",
		{ size: 8.8 },
	);
	builder.drawKeyValueBox(
		[
			["Beweisarchiv (ZIP)", publicEvidenceUrl(dossier.campaignId)],
			["Kampagnen-Status", publicCampaignUrl(dossier.campaignId)],
			["Inhalt des Archivs", "Original-MHTML, PNG-Screenshots, .eml-Anbieterkorrespondenz, RFC-3161-Token, analysis.txt (EN), Länder-Anhänge"],
			["Alternativer Versand", "Auf Wunsch stellen wir das vollständige Beweisarchiv jederzeit auch auf einem anderen Übermittlungsweg bereit."],
		],
		{ labelWidth: 118 },
	);

	// --- Section 7: Weiteres Vorgehen, Anlagen & Signatur ---
	builder.drawSectionHeading("7", "Weiteres Vorgehen, Anlagenverzeichnis und Signatur");
	builder.drawParagraph(
		`Wir bitten um Mitteilung des dortigen Aktenzeichens. Weitere im Zuge derselben Kampagne auftauchende Phishing-Websites übersenden wir gern als Nachtrag zu diesem Verfahren. Sollte Ihre Behörde (${authority.name}) örtlich oder sachlich nicht zuständig sein, bitten wir um Abgabe bzw. Weiterleitung an die zuständige Staatsanwaltschaft.`,
		{ size: 8.8 },
	);

	builder.drawTable({
		compact: true,
		columns: [
			{ header: "Anlage / Datei", width: 225 },
			{ header: "Inhalt", width: 282 },
		],
		rows: [
			[
				{ text: sitesAnnexName, font: "monoBold", size: 7.4 },
				{ text: "Eingebettete Bildschirmfotos der Phishing-Seiten, Schritt-für-Schritt-Eingabeprotokolle, Datenabflüsse, vollständige Seitenliste, SHA-256-Prüfsummen und Indikatoren." },
			],
			[
				{ text: providersAnnexName, font: "monoBold", size: 7.4 },
				{ text: "Chronologie aller Anbieter-Meldungen und Antworten, Visualisierungen nach Jurisdiktion & Meldestatus sowie Herausgabe-Adressaten (Deutschland vorangestellt)." },
			],
			[
				{ text: `evidence.zip (Online-Abruf)`, font: "monoBold", size: 7.4 },
				{ text: `Vollständiges kryptografisch zeitgestempeltes Beweisarchiv: ${publicEvidenceUrl(dossier.campaignId)}`, subFont: "mono" },
			],
		],
	});

	// Signature block (protected against page split)
	builder.ensureSpace(112);
	builder.spacer(4);
	builder.drawParagraph("Mit freundlichen Grüßen", { size: 9.2, spaceAfter: 10 });
	builder.drawParagraph(complainant.name, { font: "bold", size: 10.5, color: COLORS.navy, spaceAfter: 2 });
	builder.drawParagraph(SERVICE, { size: 9, color: COLORS.navyMid, spaceAfter: 2 });
	for (const line of complainant.addressLines) {
		builder.drawParagraph(line, { size: 8.8, spaceAfter: 1.5 });
	}
	if (complainant.phone) {
		builder.drawParagraph(`Telefon: ${complainant.phone}`, { size: 8.8, spaceAfter: 4 });
	}
	builder.spacer(4);
	builder.drawCalloutBox(
		"Elektronische Signatur & sicherer Übermittlungsweg (§ 32a StPO)",
		[
			"Einfach signiert (§ 32a Abs. 3, Abs. 4 Nr. 4 StPO) durch Übermittlung über Mein Justizpostfach (BundID / sicherer Übermittlungsweg).",
		],
		"slate",
	);

	const bytes = await builder.finish();
	return { kind: "complaint", fileName, mimeType: "application/pdf", bytes, sha256: sha256Hex(bytes) };
}
