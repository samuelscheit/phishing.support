import type { Dossier, DossierSite } from "../dossier";
import { germanDateTime } from "../render";

export type CampaignOffenceKind = "credential_phishing" | "payment_scam" | "malware" | "mixed";

export type CampaignOffenceProfile = {
	kind: CampaignOffenceKind;
	campaignNoun: string;
	siteNounSingular: string;
	siteNounPlural: string;
	kpiSiteLabel: string;
	stgbShort: string;
	stgbOpening: string;
	offenceHeadline: string;
	/** Plain-German description of what the pages do (never claiming fake login pages for payment/ad scams). */
	modusOperandi: (dossier: Dossier, focusSites: readonly DossierSite[]) => string;
};

const SCAM_QUOTE_PATTERN = /\b(upgrade|loyalty|cloud storage|unlimited|claim|reward|prize|winner|subscription|free trial|gewinn|abonne|abo|speicher|treueprogramm|paying|one time only|\$\d|\d+,\d+\s*(?:eur|€|pln|z[lł]))\b/i;
const LOGIN_FIELD_PATTERN = /\b(passwort|password|pin|tan|otp|einmalcode|login|anmeld|kennwort|benutzername|username)\b/i;

export function siteOffenceLabel(site: DossierSite): string {
	const verdict = site.verdict;
	if (!verdict) return "Betrügerische / schädliche Website";
	if (verdict.finding === "malware") return "Schadsoftware-Auslieferung (Malware)";
	if (verdict.basis === "credential_theft") return "Phishing – Abgreifen von Zugangsdaten";
	if (verdict.basis === "payment_fraud" || verdict.finding === "fraud" || verdict.finding === "scam" || verdict.finding === "deceptive_funnel") {
		if (verdict.quote && SCAM_QUOTE_PATTERN.test(verdict.quote)) {
			return "Online-Betrug – vorgetäuschtes Angebot / Zahlungs- bzw. Abofalle";
		}
		return "Online-Betrug – Zahlungs- bzw. Kartendatenbetrug";
	}
	return "Phishing- / Betrugsseite";
}

/**
 * Classifies the actual offence committed by a campaign based on its real verdicts,
 * requested form fields, indicators, and verbatim quotes — ensuring a payment/ad/subscription
 * scam is described accurately as Betrug / Abofalle rather than fake login credential phishing.
 */
export function classifyCampaignOffence(dossier: Dossier): CampaignOffenceProfile {
	const verdicts = dossier.sites.map((s) => s.verdict).filter((v): v is NonNullable<DossierSite["verdict"]> => Boolean(v));
	const quotes = verdicts.map((v) => v.quote ?? "").filter(Boolean);
	const allVerdictFields = verdicts.flatMap((v) => v.fields);

	const hasMalware =
		verdicts.some((v) => v.finding === "malware") ||
		dossier.indicators.some((i) => i.kind === "delivery_command");

	const hasExplicitCredentialVerdict = verdicts.some((v) => v.basis === "credential_theft");
	const hasExplicitPaymentVerdict = verdicts.some(
		(v) => v.basis === "payment_fraud" || v.finding === "fraud" || v.finding === "scam" || v.finding === "deceptive_funnel",
	);

	const hasCredentialTheft =
		hasExplicitCredentialVerdict ||
		dossier.requestedFields.includes("password") ||
		allVerdictFields.some((f) => LOGIN_FIELD_PATTERN.test(f)) ||
		(!hasExplicitPaymentVerdict && dossier.requestedFields.includes("oneTimeCode"));

	const hasPaymentFraud =
		hasExplicitPaymentVerdict ||
		dossier.requestedFields.includes("cardNumber") ||
		dossier.indicators.some((i) => i.kind === "payment_receiver") ||
		(!hasCredentialTheft && quotes.some((q) => SCAM_QUOTE_PATTERN.test(q)));

	if (hasMalware && !hasCredentialTheft && !hasPaymentFraud) {
		return {
			kind: "malware",
			campaignNoun: "Schadsoftware-Kampagne",
			siteNounSingular: "Schadsoftware-Website",
			siteNounPlural: "Schadsoftware-Websites",
			kpiSiteLabel: "Schadsoftware-Seiten",
			stgbShort: "§§ 263a, 202a, 303a, 303b StGB",
			stgbOpening: "des Computerbetrugs (§ 263a StGB), des Ausspähens von Daten (§ 202a StGB) sowie der Datenveränderung und Computersabotage (§§ 303a, 303b StGB)",
			offenceHeadline: "Verbreitung von Schadsoftware (Malware)",
			modusOperandi: (d, sites) => buildNarrative(d, sites, "malware"),
		};
	}

	if (hasPaymentFraud && !hasCredentialTheft) {
		return {
			kind: "payment_scam",
			campaignNoun: "Online-Betrugs- und Abofallen-Kampagne",
			siteNounSingular: "Betrugs-Website",
			siteNounPlural: "Betrugs-Websites",
			kpiSiteLabel: "Betrugs-Seiten",
			stgbShort: "§§ 263, 263a, 269 StGB",
			stgbOpening: "des Betrugs (§ 263 StGB), des Computerbetrugs und seiner Vorbereitung (§ 263a Abs. 1 und 3 StGB) sowie der Fälschung beweiserheblicher Daten (§ 269 StGB)",
			offenceHeadline: "Online-Betrug / betrügerische Werbung (Zahlungs- bzw. Abofalle)",
			modusOperandi: (d, sites) => buildNarrative(d, sites, "payment_scam"),
		};
	}

	if (hasCredentialTheft && hasPaymentFraud) {
		return {
			kind: "mixed",
			campaignNoun: "Phishing- und Online-Betrugskampagne",
			siteNounSingular: "Phishing-/Betrugs-Website",
			siteNounPlural: "Phishing-/Betrugs-Websites",
			kpiSiteLabel: "Betroffene Seiten",
			stgbShort: "§§ 263, 263a, 269, 202a, 202b StGB",
			stgbOpening: "des Betrugs (§ 263 StGB), des Computerbetrugs und seiner Vorbereitung (§ 263a Abs. 1 und 3 StGB), der Fälschung beweiserheblicher Daten (§ 269 StGB) sowie des Ausspähens und Abfangens von Daten (§§ 202a, 202b StGB)",
			offenceHeadline: "Phishing (Zugangsdaten-Diebstahl) und Zahlungsbetrug",
			modusOperandi: (d, sites) => buildNarrative(d, sites, "mixed"),
		};
	}

	return {
		kind: "credential_phishing",
		campaignNoun: "Phishing-Kampagne",
		siteNounSingular: "Phishing-Website",
		siteNounPlural: "Phishing-Websites",
		kpiSiteLabel: "Phishing-Seiten",
		stgbShort: "§§ 263a, 269, 202a, 202b StGB",
		stgbOpening: "des Computerbetrugs und seiner Vorbereitung (§ 263a Abs. 1 und 3 StGB), der Fälschung beweiserheblicher Daten (§ 269 StGB) sowie des Ausspähens und Abfangens von Daten (§§ 202a, 202b StGB)",
		offenceHeadline: "Phishing (unbefugtes Abgreifen von Zugangsdaten)",
		modusOperandi: (d, sites) => buildNarrative(d, sites, "credential_phishing"),
	};
}

function buildNarrative(dossier: Dossier, focusSites: readonly DossierSite[], kind: CampaignOffenceKind): string {
	const one = focusSites.length === 1;
	const sortedSeen = focusSites.map((s) => s.firstSeenAt).sort();
	const when = one
		? `Die betroffene Website wurde am ${germanDateTime(sortedSeen[0] ?? dossier.firstSeenAt)} gesichert.`
		: `Die ${focusSites.length} Websites wurden im Zeitraum vom ${germanDateTime(sortedSeen[0] ?? dossier.firstSeenAt)} bis ${germanDateTime(sortedSeen.at(-1) ?? dossier.lastSeenAt)} gesichert.`;

	const brandList = dossier.impersonates.join(", ");
	let actionDesc = "";

	if (kind === "payment_scam") {
		const brandClause = brandList
			? ` ${one ? "Sie täuscht" : "Sie täuschen"} unter unbefugter Verwendung der Marke ${brandList} irreführende Angebote (z. B. vorgetäuschte Speicher-Upgrades, Treueprogramme oder kostenpflichtige Aktionen) vor`
			: ` ${one ? "Sie wirbt" : "Sie werben"} mit irreführenden Angeboten (z. B. vorgetäuschten Gewinn-, Speicher- oder Treueaktionen)`;
		const dataClause = dossier.dataRequested.length
			? `, um Besucher zur Eingabe von ${dossier.dataRequested.join(", ")} zu verleiten.`
			: " und leiten Besucher auf nachgelagerte Zahlungs- bzw. Abo-Angebote weiter.";
		actionDesc = `${brandClause}${dataClause}`;
	} else if (kind === "malware") {
		const brandClause = brandList ? ` unter Missbrauch der Marke ${brandList}` : "";
		actionDesc = ` ${one ? "Die Website verleitet" : "Die Websites verleiten"} Besucher${brandClause} dazu, Schadsoftware herunterzuladen oder schädliche Befehle auf dem eigenen Endgerät auszuführen.`;
	} else {
		const brandClause = brandList
			? ` ${one ? "Sie ahmt" : "Sie ahmen"} dabei den Internetauftritt von ${brandList} täuschend echt nach.`
			: "";
		const dataClause = dossier.dataRequested.length
			? ` Besucher werden aufgefordert, dort ${dossier.dataRequested.join(", ")} einzugeben.`
			: "";
		actionDesc = `${brandClause}${dataClause}`;
	}

	return `${when}${actionDesc}`;
}
