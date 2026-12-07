import { publicCampaignUrl, publicEvidenceUrl } from "../../campaign/urls";
import { serviceIdentity } from "../../network/service_identity";
import { thirdPartyServiceOf } from "../../network/third_party_services";
import { sha256Hex } from "../../util/hash";
import { countryAnnexes } from "../annex";
import { countryName, countryRoutes, isEuMemberState } from "../countries";
import type { Dossier, DossierSite } from "../dossier";
import { nodeHolder, ROLE_LABEL, type InfrastructureNode } from "../infrastructure";
import { describeIndicator, germanDate, germanDateTime } from "../render";
import { drawAttackFlowDiagram, drawCampaignTimeline, drawKpiStrip } from "./charts";
import { DossierPdfBuilder, type TableCellInput } from "./layout";
import { classifyCampaignOffence, siteOffenceLabel } from "./offence";
import { COLORS, type BadgeTone } from "./theme";
import {
	buildCampaignMilestones,
	buildProviderTimeline,
	computeReportingStats,
	extractOriginDisclosures,
	filterAndDeduplicateSiteReports,
	filterRelevantIndicators,
	filterRelevantInfrastructure,
	filterSiteCorrespondence,
	summarizeByProvider,
} from "./timeline";
import {
	formatUrlForReader,
	germanDateTimeShort,
	indicatorCategoryLabel,
	mjpPdfFilename,
	reportStatusBucket,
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
	const reports = filterAndDeduplicateSiteReports(site);
	if (!reports.length) return { label: "Offen", tone: "amber" };
	const buckets = reports.map((r) => reportStatusBucket(r.status));
	if (buckets.includes("confirmed")) return { label: "Bestätigt", tone: "emerald" };
	if (buckets.includes("submitted")) return { label: "Übermittelt", tone: "blue" };
	if (buckets.includes("pending")) return { label: "Antwort offen", tone: "amber" };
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

export async function generateComplaintPdf(params: MjpPdfParams): Promise<GeneratedMjpPdf> {
	const { dossier, complainant, authority, caseTag } = params;
	const isSupplement = params.mode === "supplement";
	const focusSites = isSupplement && params.newSites?.length ? params.newSites : dossier.sites;
	const fileName = mjpPdfFilename("complaint", dossier.campaignId, isSupplement);
	const sitesAnnexName = mjpPdfFilename("sites_indicators", dossier.campaignId);
	const providersAnnexName = mjpPdfFilename("providers_preservation", dossier.campaignId);

	const offence = classifyCampaignOffence(dossier);
	const infra = filterRelevantInfrastructure(dossier.infrastructure);
	const indicators = filterRelevantIndicators(dossier.indicators);
	const timeline = await buildProviderTimeline(dossier, params.loadMail);
	const stats = computeReportingStats(dossier, timeline);
	const milestones = buildCampaignMilestones(dossier, timeline);
	const providerRows = summarizeByProvider(dossier, timeline);
	const originDisclosures = extractOriginDisclosures(dossier, timeline);

	const deNodes = infra.filter((n) => n.country === "DE" || n.serverCountry === "DE");
	const euNodes = infra.filter((n) => n.country && n.country !== "DE" && isEuMemberState(n.country));
	const linkingIndicators = indicators.filter((i) => i.links || i.kind === "origin_ip");
	const strictLinkingCount = indicators.filter((i) => i.links).length;

	const title = isSupplement ? "Nachtrag zur Strafanzeige gegen Unbekannt" : "Strafanzeige gegen Unbekannt";
	const brandTag = dossier.impersonates.length ? ` (${dossier.impersonates.slice(0, 3).join(", ")})` : "";
	const subject = isSupplement
		? `Nachtrag${params.caseReference ? ` zu Az. ${params.caseReference}` : ""} – ${focusSites.length} ${focusSites.length === 1 ? "weitere Website" : "weitere Websites"} der ${offence.campaignNoun} ${dossier.campaignId}${brandTag} [${caseTag}]`
		: `${offence.campaignNoun} ${dossier.campaignId} mit ${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"}${brandTag} – Verdacht ${offence.stgbShort} [${caseTag}]`;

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
		brandSubtitle: "Elektronische Strafanzeige · Mein Justizpostfach (§ 32a StPO)",
		senderReturnLine,
		recipientLines: [authority.name, ...authority.postalAddress],
		metaTitle: "Verfahrens- und Vorgangsdaten",
		metaRows: [
			["Datum", germanDateTime(dossier.generatedAt)],
			["Kampagnen-ID", dossier.campaignId],
			["Aktenzeichen", params.caseReference?.trim() ? params.caseReference.trim() : "neu (Erstverfahren)"],
			["Unser Zeichen", caseTag],
			["Umfang", `${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"} · ${infra.length} datenhaltende Anbieter`],
			["Übermittlung", "Mein Justizpostfach (MJP / EGVP) · § 32a Abs. 4 Nr. 4 StPO"],
			["Beweisarchiv", publicEvidenceUrl(dossier.campaignId)],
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
			label: offence.kpiSiteLabel,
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
			label: "DE- / EU-Anbieter",
			value: `${deNodes.length} DE · ${euNodes.length} EU`,
			subtext: deNodes.length > 0 ? "Inland (§§ 95, 100j StPO)" : euNodes.length > 0 ? "EU (VO 2023/1543)" : "Drittstaaten / BKA 24/7",
			tone: deNodes.length > 0 ? "emerald" : "blue",
		},
		{
			label: "Anbieter-Meldungen",
			value: `${stats.totalReports} / ${stats.inboundReplies}`,
			subtext: `${stats.confirmed} bestätigt · ${stats.inboundReplies} Antw.`,
			tone: stats.inboundReplies > 0 || stats.confirmed > 0 ? "blue" : "amber",
		},
		{
			label: "Verbindungen",
			value: String(strictLinkingCount || linkingIndicators.length),
			subtext: `Merkmale (${indicators.length} gesamt)`,
			tone: "slate",
		},
	]);

	// --- Prosecutor Executive Brief on Page 1: Answers all 5 core questions immediately ---
	const jurisdictionSummary =
		deNodes.length > 0
			? `Inländische Infrastruktur in Deutschland (${deNodes.map((n) => nodeHolder(n, "de")).slice(0, 2).join(", ")}); unmittelbarer Ermittlungsansatz im Inland (§ 9 StGB, §§ 95, 100j StPO).`
			: euNodes.length > 0
				? `Datenhaltende Anbieter in der EU (${euNodes.map((n) => `${nodeHolder(n, "de")} [${n.country}]`).slice(0, 2).join(", ")}); direkte Europäische Herausgabeanordnung nach VO (EU) 2023/1543 möglich. Bei fehlender örtlicher Zuständigkeit wird um Weiterleitung an die zuständige Staatsanwaltschaft gebeten.`
				: `International betriebene Online-Kampagne mit Zugriffsmöglichkeit aus Deutschland; Eil-Datensicherung über die 24/7-Kontaktstelle des BKA (Art. 29 Budapest-Konvention). Sollte eine andere Staatsanwaltschaft zuständig sein, wird um Abgabe gebeten.`;

	const topDe = deNodes[0];
	const topEu = euNodes[0];
	const topAny = infra.find((n) => n.role === "hosting" || n.role === "operator_server") ?? infra[0];
	const primaryOrigin = originDisclosures[0];

	let firstLeadLine: string;
	if (topDe) {
		const extraRes = topDe.resources.length ? ` (${topDe.resources.slice(0, 2).join(", ")})` : "";
		firstLeadLine = `Unverzügliche Bestands-, Vertrags-, Zahlungs- und Zugriffsdatenabfrage gem. §§ 95, 100j StPO bei ${nodeHolder(topDe, "de")}${extraRes} sowie Prüfung, ob der Server durch Täter angemietet oder ein Kundenserver kompromittiert (Intruder) wurde.`;
	} else if (primaryOrigin) {
		firstLeadLine = `${primaryOrigin.sentenceDe} Empfohlene Maßnahme: rasche Datensicherung bzw. Auskunftsersuchen beim Origin-Hoster und Domain-Registrar (Details und Adressaten siehe Abschnitt 5 und ${providersAnnexName}).`;
	} else if (topEu) {
		firstLeadLine = `Europäische Herausgabeanordnung (VO (EU) 2023/1543) direkt an ${nodeHolder(topEu, "de")} (${countryName(topEu.country!).de}) zur Sicherung von Konto-, Zahlungs- und Zugriffsdaten (vollständige Adressatenliste in ${providersAnnexName}).`;
	} else if (topAny) {
		const ccLabel = topAny.country ? ` (${countryName(topAny.country).de})` : "";
		firstLeadLine = `Eil-Datensicherung über die 24/7-Kontaktstelle des BKA (Art. 29 Budapest-Konvention) bzw. Rechtshilfe bei ${nodeHolder(topAny, "de")}${ccLabel} (Konto-, Zahlungs- und Zugriffsdaten; vollständige Übersicht in ${providersAnnexName}).`;
	} else {
		firstLeadLine = `Ermittlung der Anbieter- und Registrierungsdaten anhand der in Anlage 02 und Anlage 03 dokumentierten Domains und IP-Adressen.`;
	}

	const summaryBullets: string[] = [
		`1. Tatvorwurf: ${offence.offenceHeadline} (${offence.stgbShort}) über ${dossier.sites.length} zusammengehörige ${dossier.sites.length === 1 ? "Website" : "Websites"}.`,
		`2. Zuständigkeit: ${jurisdictionSummary}`,
		`3. Nächster Ermittlungsansatz: ${firstLeadLine}`,
		`4. Beweislage: Vollständige Seitenmitschnitte, Bildschirmfotos mit Adresse und Uhrzeit, digitale Fingerabdrücke (SHA-256 zur Unveränderlichkeit), unabhängige Zeitstempel (Standard RFC 3161) und Original-Anbieterkorrespondenz (.eml). Es wurden ausschließlich synthetische Testwerte eingegeben (keine Opferdaten).`,
		`5. Zeuge & Ansprechpartner: ${complainant.name}, ${complainant.addressLines.join(", ")}${complainant.phone ? `, Tel. ${complainant.phone}` : ""} (steht für Rückfragen und als Zeuge zur Verfügung).`,
	];

	builder.drawCalloutBox(
		deNodes.length > 0
			? `Auf einen Blick für die Staatsanwaltschaft · Schwerpunkt Inland (${deNodes.length} ${deNodes.length === 1 ? "deutscher Anbieter" : "deutsche Anbieter"})`
			: "Auf einen Blick für die Staatsanwaltschaft (Zusammenfassung)",
		summaryBullets,
		deNodes.length > 0 ? "emerald" : "blue",
	);

	// --- Formal Opening ---
	builder.drawParagraph("Sehr geehrte Damen und Herren,", { font: "bold", size: 9.2, spaceAfter: 5 });
	if (isSupplement) {
		const refPhrase = params.caseReference?.trim()
			? `zu dem dortigen Verfahren (Az. ${params.caseReference.trim()})`
			: `zu unserer Strafanzeige vom ${params.complaintSentAt ? germanDate(params.complaintSentAt) : "(Erstübermittlung)"}`;
		builder.drawParagraph(
			`${refPhrase} übermitteln wir für das Hinweisportal ${SERVICE} diesen Nachtrag zu ${focusSites.length === 1 ? "einer weiteren Website" : `${focusSites.length} weiteren Websites`} derselben ${offence.campaignNoun}. Die Kampagne umfasst damit insgesamt ${dossier.sites.length} beweissicher dokumentierte Websites. Anzeigeerstatter und Ansprechpartner bleibt der Unterzeichnende.`,
			{ size: 9 },
		);
	} else {
		builder.drawParagraph(
			`hiermit erstatten wir für das Hinweisportal ${SERVICE} Strafanzeige gegen Unbekannt wegen des Verdachts ${offence.stgbOpening} sowie aller weiteren in Betracht kommenden Straftaten. Anzeigeerstatter, Zeuge und persönlicher Ansprechpartner für Rückfragen ist der Unterzeichnende.`,
			{ size: 9 },
		);
	}

	// --- Visualizations: Attack Flow + Campaign Chronology ---
	drawAttackFlowDiagram(builder, dossier, originDisclosures);
	drawCampaignTimeline(builder, milestones);

	// --- Section 1: Sachverhalt & Methodik ---
	builder.drawSectionHeading("1", "Sachverhalt und Untersuchungsmethodik");
	builder.drawParagraph(
		`${SERVICE} nimmt Hinweise zu betrügerischen und schädlichen Websites entgegen, sichert die aufgerufenen Seiten unveränderbar mit digitalem Zeitstempel und meldet sie den beteiligten Serverbetreibern (Hostern), Domain-Registraren und vorgeschalteten Schutzdiensten (CDN/Proxy) zur Sperrung. Die in dieser Kampagne zusammengefassten Websites werden aufgrund der nachfolgend dokumentierten technischen Übereinstimmungen denselben Tätern zugerechnet. ${offence.modusOperandi(dossier, focusSites)}`,
		{ size: 9 },
	);
	builder.drawCalloutBox(
		"Hinweis zur Beweiserhebung (ausschließlich synthetische Testwerte – keine Opferdaten)",
		[
			"Bei der technischen Prüfung der Websites wurden ausschließlich eigens erzeugte, fiktive Testwerte (sogenannte synthetische Testdaten) eingegeben. Personenbezogene Daten realer Geschädigter wurden weder abgerufen noch verwendet. Ein exemplarischer, bebilderter Ablauf Schritt für Schritt ist in Anlage 02 dokumentiert.",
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
		"Technische Übereinstimmungen, die belegen, dass die Websites derselben Tätergruppierung zuzurechnen sind (vollständige Liste mit Kennungen in Anlage 02).",
	);
	const displayIndicators = isSupplement
		? linkingIndicators.filter((ind) => ind.sites.some((url) => focusSites.some((s) => s.url === url)))
		: linkingIndicators;
	const indList = displayIndicators.length ? displayIndicators : linkingIndicators;

	if (!indList.length) {
		builder.drawParagraph("Die Zuordnung erfolgt über gemeinsame Server-, Domain- und Inhaltsmerkmale (Details siehe Anlage 02).", {
			size: 8.8,
			color: COLORS.muted,
		});
	} else {
		builder.drawTable({
			columns: [
				{ header: "Art des Merkmals", width: 118 },
				{ header: "Ermittlungsrelevanter Befund", width: 314 },
				{ header: "Seiten", width: 75, align: "right" },
			],
			rows: indList.slice(0, 12).map((ind): TableCellInput[] => [
				{
					badge: { label: ind.links ? "Verbindend" : "Infrastruktur", tone: ind.links ? "blue" : "slate" },
					text: indicatorCategoryLabel(ind.kind),
					font: "bold",
					size: 7.5,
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
		`Kurzübersicht der Kampagnen-Domains. Exemplarischer, bebilderter Ablauf sowie vollständige Liste mit Prüfsummen siehe ${sitesAnnexName}.`,
	);

	builder.drawTable({
		compact: true,
		columns: [
			{ header: "#", width: 22 },
			{ header: "Domain & Webadresse", width: 175 },
			{ header: "Erfasst / Registriert", width: 96 },
			{ header: "Befund & Datenabfluss", width: 124 },
			{ header: "Meldestatus", width: 90 },
		],
		rows: focusSites.slice(0, maxInlineSites).map((site, idx): TableCellInput[] => {
			const badge = siteStatusBadge(site);
			const cleanReports = filterAndDeduplicateSiteReports(site);
			const cleanReplies = filterSiteCorrespondence(site).filter((m) => m.direction === "inbound").length;
			const realDests = site.dataDestinations.filter((d) => {
				if (d.brandOwned) return false;
				try {
					return !thirdPartyServiceOf(new URL(d.url).hostname);
				} catch {
					return true;
				}
			});
			const destSummary = realDests.length
				? `${realDests.length} ${realDests.length === 1 ? "Datenempfänger" : "Datenempfänger"}`
				: offence.kind === "payment_scam"
					? "Weiterleitung / Abo-Köder"
					: "Keine Übertragung erfasst";
			const reportSub = `${cleanReports.length} Meld.${cleanReplies ? ` · ${cleanReplies} Antw.` : ""}`;
			return [
				{ text: String(idx + 1), font: "bold" },
				{
					text: site.host,
					font: "bold",
					subtext: formatUrlForReader(site.url, 62),
					subFont: "mono",
					subSize: 6.5,
				},
				{
					text: germanDateTimeShort(site.firstSeenAt),
					subtext: site.registeredAt ? `Reg.: ${germanDate(site.registeredAt)}` : site.registrar ? truncateText(site.registrar, 20) : "–",
				},
				{
					text: site.impersonates.length ? `Marke: ${site.impersonates.join(", ")}` : truncateText(siteOffenceLabel(site), 24),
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
			`… sowie ${focusSites.length - maxInlineSites} weitere Websites vollständig aufgelistet in ${sitesAnnexName}.`,
			{ size: 8.3, color: COLORS.muted, font: "italic" },
		);
	}

	// --- Section 4: Stand der Anbieter-Meldungen & Rückmeldungen (ohne Blocklisten!) ---
	builder.drawSectionHeading(
		"4",
		"Stand der Meldungen an datenhaltende Anbieter",
		`Aufgeführt sind ausschließlich Infrastruktur-, Hosting-, Domain- und Plattformanbieter, bei denen Täter- oder Kundendaten gespeichert sein können (reine Warn- und Sperrlisten sind ausgeblendet). Vollständige Chronologie siehe ${providersAnnexName}.`,
	);

	if (originDisclosures.length > 0) {
		builder.drawCalloutBox(
			"Ermittelte Serverbetreiber (Origin-Hoster) hinter vorgeschaltetem Schutzdienst",
			[
				"Vorgeschaltete Schutzdienste (CDN/Proxy wie Cloudflare) leiten den Datenverkehr lediglich weiter und verbergen die eigentliche Server-Adresse. Im vorliegenden Fall wurde die tatsächliche Server-Infrastruktur wie folgt ermittelt:",
				...originDisclosures.map((link) => `• ${link.sentenceDe}`),
			],
			"emerald",
		);
	}

	if (!providerRows.length) {
		builder.drawParagraph("Es wurden bislang noch keine Meldungen an Infrastruktur-Anbieter dokumentiert.", { size: 8.8, color: COLORS.muted });
	} else {
		const pendingPhrase =
			stats.pending === 1 ? "1 Antwort steht noch aus" : `${stats.pending} Antworten stehen noch aus`;
		const originPhrase =
			originDisclosures.length === 1
				? " (darunter 1 nachgewiesener Origin-Server hinter einem Schutzdienst)"
				: originDisclosures.length > 1
					? ` (darunter ${originDisclosures.length} nachgewiesene Origin-Server hinter Schutzdiensten)`
					: "";
		const replyPhrase =
			stats.inboundReplies === 1
				? "Es liegt 1 dokumentierte Anbieter-Rückmeldung vor"
				: `Es liegen ${stats.inboundReplies} dokumentierte Anbieter-Rückmeldungen vor`;
		builder.drawParagraph(
			`Insgesamt wurden ${stats.totalReports} ${stats.totalReports === 1 ? "Missbrauchsmeldung" : "Missbrauchsmeldungen"} an ${stats.uniqueProviders} datenhaltende Anbieter übermittelt. Davon wurden ${stats.confirmed} bestätigt bzw. gesperrt, ${pendingPhrase}. ${replyPhrase}${originPhrase}.`,
			{ size: 8.8 },
		);
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Anbieter", width: 132 },
				{ header: "Meldeweg & Kontakt", width: 130 },
				{ header: "Seiten", width: 36, align: "right" },
				{ header: "Status", width: 88 },
				{ header: "Vorgangs-IDs & Rückmeldungen", width: 121 },
			],
			rows: providerRows.slice(0, 10).map((row): TableCellInput[] => {
				const notes: string[] = [];
				if (row.tickets.length) notes.push(`Ticket: ${row.tickets.slice(0, 2).join(", ")}`);
				if (row.replyCount > 0) notes.push(`${row.replyCount} ${row.replyCount === 1 ? "Antwort" : "Antworten"}`);
				if (row.hasOriginDisclosure) notes.push("Origin-Hoster benannt");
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
	const groupedInfra = sortInfrastructureDeFirst(infra);
	builder.drawSectionHeading(
		"5",
		"Ermittlungsansätze und Datensicherung nach Staaten",
		`Anbieter sind nach dem Sitzstaat der datenhaltenden Gesellschaft geordnet (Deutschland vorangestellt, dann EU-Mitgliedstaaten, dann Drittstaaten). Detaillierte Herausgabe-Adressaten siehe ${providersAnnexName}.`,
	);
	builder.drawParagraph(
		"Nach einer Sperrung löschen Hosting- und Domain-Anbieter Konto-, Zahlungs- und Zugriffsdaten erfahrungsgemäß häufig binnen weniger Tage. Wir haben die Anbieter um Aufbewahrung gebeten, können eine Datensicherung jedoch nicht rechtlich erzwingen. Eine rasche behördliche Sicherung bzw. Abfrage wird daher angeregt.",
		{ size: 8.8 },
	);

	if (groupedInfra.length) {
		const infraTableRows: TableCellInput[][] = [];
		for (const { code, nodes } of groupedInfra) {
			const countryLabel = code ? `${countryName(code).de} (${code})` : "Sitzstaat noch nicht ermittelt";
			const badgeTone: BadgeTone = code === "DE" ? "emerald" : code && isEuMemberState(code) ? "blue" : "slate";
			const routes = code ? countryRoutes(code) : [];
			const isBudapest = routes.some((r) => r.de.includes("Vertragsstaat der Budapest-Konvention"));
			const legalShort =
				code === "DE"
					? "§§ 95, 100j StPO"
					: code && isEuMemberState(code)
						? "Europäische Herausgabeanordnung (VO (EU) 2023/1543)"
						: isBudapest
							? "Art. 29 Budapest-Konv. (24/7 BKA)"
							: code
								? "Rechtshilfeweg prüfen"
								: "Sitzstaat zu prüfen";
			for (const node of nodes) {
				const originNote = node.originProvenance
					? node.originProvenance.method === "disclosed"
						? ` · Origin laut ${node.originProvenance.proxy}`
						: ` · Origin hinter ${node.originProvenance.proxy}`
					: "";
				infraTableRows.push([
					{
						badge: { label: code === "DE" ? "DE · Inland" : code && isEuMemberState(code) ? `EU · ${code}` : code || "Offen", tone: badgeTone },
						text: countryLabel,
						font: "bold",
						size: 7.5,
						subtext: legalShort,
						subSize: 6.4,
					},
					{
						text: nodeHolder(node, "de"),
						font: "bold",
						subtext: `${ROLE_LABEL[node.role].de}${originNote}`,
					},
					{
						text: node.resources.length ? node.resources.join(", ") : "–",
						font: "mono",
						size: 7.1,
						subtext: node.contacts.length ? `Kontakt: ${node.contacts.join(", ")}` : undefined,
						subFont: "mono",
						subSize: 6.4,
					},
				]);
			}
		}
		builder.drawTable({
			compact: true,
			columns: [
				{ header: "Staat & Rechtsgrundlage", width: 148 },
				{ header: "Anbieter & Funktion", width: 175 },
				{ header: "Kennungen (IP/ASN) & Kontakt", width: 184 },
			],
			rows: infraTableRows,
		});
	}

	const annexes = countryAnnexes(dossier);
	if (annexes.length) {
		builder.drawParagraph(
			`Vorbereitete Auslands-Anhänge im Beweisarchiv: Für ${annexes.length === 1 ? "den ausländischen Staat" : `jeden der ${annexes.length} ausländischen Staaten`} liegt im ZIP-Archiv ein englischer Anhang (${annexes.map((a) => a.fileName).join(", ")}) mit vorausgefüllten Angaben für Eil-Sicherungsersuchen (Art. 29 Budapest-Konvention) bzw. Europäische Herausgabeanordnungen (VO (EU) 2023/1543) sowie zweisprachigem Wortlaut der deutschen Straftatbestände.`,
			{ size: 8.5, color: COLORS.muted },
		);
	}

	// --- Section 6: Beweismittel ---
	builder.drawSectionHeading("6", "Beweismittel und fälschungssichere Beweissicherung");
	builder.drawParagraph(
		"Für jede Website liegen ein vollständiger Seitenmitschnitt (MHTML-Format), Bildschirmfotos (mit eingeblendeter Webadresse und UTC-Uhrzeit), ein Verzeichnis aller SHA-256-Prüfsummen (eindeutige digitale Fingerabdrücke zum Nachweis der Unveränderlichkeit) sowie ein qualifiziert prüfbarer digitaler Zeitstempel einer unabhängigen Zeitstempelstelle (Standard RFC 3161) vor. Sämtliche ausgetauschten E-Mails mit den beteiligten Anbietern sind im unveränderten Originalformat (.eml) archiviert.",
		{ size: 8.8 },
	);
	builder.drawKeyValueBox(
		[
			["Beweisarchiv (ZIP)", publicEvidenceUrl(dossier.campaignId)],
			["Aktueller Status", publicCampaignUrl(dossier.campaignId)],
			["Inhalt des Archivs", "Original-Seitenmitschnitte (MHTML), Bildschirmfotos (PNG), Anbieter-E-Mails (.eml), RFC-3161-Zeitstempel, Auslands-Anhänge (EN)"],
			["Alternativer Versand", "Auf Wunsch stellen wir das vollständige Beweisarchiv jederzeit auch auf einem anderen Übermittlungsweg (z. B. Datenträger) bereit."],
		],
		{ labelWidth: 118 },
	);

	// --- Section 7: Weiteres Vorgehen, Anlagen & Signatur ---
	builder.drawSectionHeading("7", "Weiteres Vorgehen, Anlagenverzeichnis und Signatur");
	builder.drawParagraph(
		`Wir bitten um Mitteilung des dortigen Aktenzeichens. Weitere im Zuge derselben Kampagne auftauchende Websites übersenden wir gern als Nachtrag zu diesem Verfahren. Sollte Ihre Behörde (${authority.name}) örtlich oder sachlich nicht zuständig sein, bitten wir um Abgabe bzw. Weiterleitung an die zuständige Staatsanwaltschaft.`,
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
				{ text: "Exemplarischer, bebilderter Tatablauf (1 repräsentative Website Schritt für Schritt), kompakte Übersicht aller weiteren Websites, SHA-256-Prüfsummen und verbindende Merkmale." },
			],
			[
				{ text: providersAnnexName, font: "monoBold", size: 7.4 },
				{ text: "Chronologie aller Meldungen an datenhaltende Anbieter und deren Rückmeldungen (inkl. Origin-Hoster-Benennungen), Übersicht nach Staaten und Herausgabe-Adressaten (Deutschland vorangestellt)." },
			],
			[
				{ text: "evidence.zip (Online-Abruf)", font: "monoBold", size: 7.4 },
				{ text: `Vollständiges, mit digitalem Zeitstempel (RFC 3161) gesichertes Beweisarchiv: ${publicEvidenceUrl(dossier.campaignId)}`, subFont: "mono" },
			],
		],
	});

	// Signature block (protected against page split)
	builder.ensureSpace(112);
	builder.spacer(4);
	builder.drawParagraph("Mit freundlichen Grüßen", { size: 9.2, spaceAfter: 10 });
	builder.drawParagraph(complainant.name, { font: "bold", size: 10.5, color: COLORS.navy, spaceAfter: 2 });
	builder.drawParagraph(`${SERVICE} (Anzeigeerstatter und Zeuge)`, { size: 9, color: COLORS.navyMid, spaceAfter: 2 });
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
