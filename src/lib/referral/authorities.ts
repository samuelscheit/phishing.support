import type { InfrastructureNode } from "./infrastructure";

export type GermanStateCode =
	| "BW"
	| "BY"
	| "BE"
	| "BB"
	| "HB"
	| "HH"
	| "HE"
	| "MV"
	| "NI"
	| "NW"
	| "RP"
	| "SL"
	| "SN"
	| "ST"
	| "SH"
	| "TH";

export type AuthorityChannel = "mjp" | "email";

export type MjpSafeSearchQuery = {
	surname?: string;
	city?: string;
	organization?: string;
	federalState?: string;
};

/**
 * Authorities a campaign can be referred to. Each entry is checked against
 * the authority's own publication; `source` names it.
 */
export type Authority = {
	id: string;
	name: string;
	/** Direct e-mail address where the authority accepts informal e-mail referrals; empty string for MJP-only authorities. */
	email: string;
	postalAddress: string[];
	kind: "prosecutor" | "police";
	land: GermanStateCode;
	landName: string;
	/** Primary electronic intake channel (`mjp` for EGVP/Mein Justizpostfach, `email` for legacy Bavarian mail intake). */
	channel: AuthorityChannel;
	/** Whether the legacy e-mail referral flow is enabled for this authority. */
	supportsEmail?: boolean;
	/** Default SAFE directory lookup criteria in Mein Justizpostfach. */
	mjpSearchQuery: MjpSafeSearchQuery;
	/** Why and when to choose it, shown when a referral is prepared. */
	scope: string;
	source: string;
};

export const AUTHORITIES: readonly Authority[] = [
	{
		id: "by-zcb",
		name: "Generalstaatsanwaltschaft Bamberg – Zentralstelle Cybercrime Bayern (ZCB)",
		email: "cybercrime@gensta-ba.bayern.de",
		postalAddress: ["Wörthstr. 7", "96052 Bamberg"],
		kind: "prosecutor",
		land: "BY",
		landName: "Bayern",
		channel: "email",
		supportsEmail: true,
		mjpSearchQuery: { surname: "Generalstaatsanwaltschaft Bamberg", city: "Bamberg" },
		scope: "Bayernweit zuständig für herausgehobene Cybercrime-Verfahren; nimmt nach eigener Broschüre Mitteilungen formlos per E-Mail an und ist per MJP/EGVP erreichbar. Erste Wahl für Kampagnen mit bayerischem Bezug (z. B. Hetzner, Contabo) oder vielen Seiten.",
		source: "https://www.justiz.bayern.de/media/pdf/broschueren/cybercrime_-_hilfe_f%C3%BCr_betroffene_unternehmen_stand_januar_2025.pdf",
	},
	{
		id: "by-zac",
		name: "Bayerisches Landeskriminalamt – Zentrale Ansprechstelle Cybercrime (ZAC)",
		email: "zac@polizei.bayern.de",
		postalAddress: ["Maillingerstr. 15", "80636 München"],
		kind: "police",
		land: "BY",
		landName: "Bayern",
		channel: "email",
		supportsEmail: true,
		mjpSearchQuery: { surname: "Bayerisches Landeskriminalamt", city: "München" },
		scope: "Polizeiliche Ansprechstelle für Cybercrime in Bayern, vorrangig für Unternehmen und Behörden.",
		source: "https://www.justiz.bayern.de/media/pdf/broschueren/cybercrime_-_hilfe_f%C3%BCr_betroffene_unternehmen_stand_januar_2025.pdf",
	},
	{
		id: "by-sta-muenchen-1",
		name: "Staatsanwaltschaft München I",
		email: "poststelle@sta-m1.bayern.de",
		postalAddress: ["Linprunstraße 25", "80335 München"],
		kind: "prosecutor",
		land: "BY",
		landName: "Bayern",
		channel: "mjp",
		supportsEmail: true,
		mjpSearchQuery: { surname: "Staatsanwaltschaft München I", city: "München" },
		scope: "Örtlich zuständig für den Wohnsitz des Anzeigeerstatters (Landkreis München). Für elektronische Anzeigen vorrangig über Mein Justizpostfach (MJP/EGVP) ansprechen.",
		source: "https://www.justiz.bayern.de/gerichte-und-behoerden/staatsanwaltschaft/muenchen-1/kontakt.php",
	},
	{
		id: "he-zit",
		name: "Generalstaatsanwaltschaft Frankfurt am Main – Zentralstelle zur Bekämpfung der Internetkriminalität (ZIT)",
		email: "",
		postalAddress: ["Zeil 42", "60313 Frankfurt am Main"],
		kind: "prosecutor",
		land: "HE",
		landName: "Hessen",
		channel: "mjp",
		mjpSearchQuery: { surname: "Generalstaatsanwaltschaft Frankfurt", city: "Frankfurt" },
		scope: "Hessische Zentralstelle und bundesweit bedeutende Cybercrime-Schwerpunktbehörde (u. a. Rechenzentrumsstandort Frankfurt / DE-CIX); ideal für Kampagnen mit deutschen Servern oder bundesweiter Bedeutung.",
		source: "https://www.bka.de/DE/Presse/Listenseite_Pressemitteilungen/2023/Presse2023/230405_Cyberkriminelle.html",
	},
	{
		id: "nw-zac",
		name: "Staatsanwaltschaft Köln – Zentral- und Ansprechstelle Cybercrime Nordrhein-Westfalen (ZAC NRW)",
		email: "",
		postalAddress: ["Am Justizzentrum 13", "50939 Köln"],
		kind: "prosecutor",
		land: "NW",
		landName: "Nordrhein-Westfalen",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Köln", city: "Köln" },
		scope: "Landesweite Zentralstelle Cybercrime für Nordrhein-Westfalen bei herausgehobenen Verfahren und NRW-Serverstandorten (u. a. Düsseldorf, Köln).",
		source: "https://de.wikipedia.org/wiki/Zentrale_Ansprechstelle_Cybercrime",
	},
	{
		id: "bw-ccz",
		name: "Generalstaatsanwaltschaft Karlsruhe – Cybercrime-Zentrum Baden-Württemberg (CCZ)",
		email: "",
		postalAddress: ["Hoffstraße 10", "76133 Karlsruhe"],
		kind: "prosecutor",
		land: "BW",
		landName: "Baden-Württemberg",
		channel: "mjp",
		mjpSearchQuery: { surname: "Generalstaatsanwaltschaft Karlsruhe", city: "Karlsruhe" },
		scope: "Landesweites Cybercrime-Zentrum für Baden-Württemberg (seit 01.01.2024), u. a. bei Hostern/Anbietern in Karlsruhe (IONOS/1&1, netcup) und BW.",
		source: "https://generalstaatsanwaltschaft-karlsruhe.justiz-bw.de/pb/,Lde/1222140",
	},
	{
		id: "be-sta-257",
		name: "Staatsanwaltschaft Berlin – Abteilung 257 (Cybercrime)",
		email: "",
		postalAddress: ["Turmstraße 91", "10559 Berlin"],
		kind: "prosecutor",
		land: "BE",
		landName: "Berlin",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Berlin", city: "Berlin" },
		scope: "Schwerpunktabteilung 257 für organisierte Cyberkriminalität in Berlin (u. a. bei Berliner Anbietern wie STRATO).",
		source: "https://www.berlin.de/staatsanwaltschaft/aufgaben/organisierte-kriminalitaet/",
	},
	{
		id: "ni-zcn",
		name: "Generalstaatsanwaltschaft Oldenburg – Zentralstelle Cybercrime Niedersachsen (ZCN)",
		email: "",
		postalAddress: ["Kollegienwall 29", "49074 Osnabrück"],
		kind: "prosecutor",
		land: "NI",
		landName: "Niedersachsen",
		channel: "mjp",
		mjpSearchQuery: { surname: "Generalstaatsanwaltschaft Oldenburg", city: "Oldenburg" },
		scope: "Landesweit zuständige Zentralstelle Cybercrime Niedersachsen bei der GenStA Oldenburg (Sitz Osnabrück, seit 01.06.2026).",
		source: "https://www.mj.niedersachsen.de/startseite/aktuelles/presseinformationen/neue-landesweit-zustandige-cybercrime-zentralstelle-fur-niedersachsen-251762.html",
	},
	{
		id: "rp-lzc",
		name: "Generalstaatsanwaltschaft Koblenz – Landeszentralstelle Cybercrime (LZC)",
		email: "",
		postalAddress: ["Deinhardpassage 1", "56068 Koblenz"],
		kind: "prosecutor",
		land: "RP",
		landName: "Rheinland-Pfalz",
		channel: "mjp",
		mjpSearchQuery: { surname: "Generalstaatsanwaltschaft Koblenz", city: "Koblenz" },
		scope: "Landeszentralstelle Cybercrime Rheinland-Pfalz bei der Generalstaatsanwaltschaft Koblenz.",
		source: "https://gstko.justiz.rlp.de/zentrale-stellen/landeszentralstelle-cybercrime-lzc",
	},
	{
		id: "sl-sta-sb",
		name: "Staatsanwaltschaft Saarbrücken – Abteilung XII (Cybercrime)",
		email: "",
		postalAddress: ["Zähringerstraße 12", "66119 Saarbrücken"],
		kind: "prosecutor",
		land: "SL",
		landName: "Saarland",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Saarbrücken", city: "Saarbrücken" },
		scope: "Abteilung XII (Cybercrime) der Staatsanwaltschaft Saarbrücken für das Saarland.",
		source: "https://www.saarland.de/mdj/DE/pressemitteilungen/2021/pm_33_2021_staatsanwaltschaft_cyberkriminalit%C3%A4t.html",
	},
	{
		id: "hh-sta",
		name: "Staatsanwaltschaft Hamburg – Abteilungen 72/74 (Computersachen)",
		email: "",
		postalAddress: ["Kaiser-Wilhelm-Straße 100", "20355 Hamburg"],
		kind: "prosecutor",
		land: "HH",
		landName: "Hamburg",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Hamburg", city: "Hamburg" },
		scope: "Spezialabteilungen 72/74 (Computersachen) der Staatsanwaltschaft Hamburg.",
		source: "https://justiz.hamburg.de/resource/blob/641742/e4bea4e4c4dec8793701fff274bcd10f/organisation-organigramm-gensta-hh-2023-do-data.pdf",
	},
	{
		id: "hb-sta",
		name: "Staatsanwaltschaft Bremen – Sonderdezernate Cybercrime",
		email: "",
		postalAddress: ["Ostertorstraße 10", "28195 Bremen"],
		kind: "prosecutor",
		land: "HB",
		landName: "Bremen",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Bremen", city: "Bremen" },
		scope: "Sonderdezernate der Staatsanwaltschaft Bremen für §§ 202a, 263a, 269, 303a/b StGB.",
		source: "https://www.staatsanwaltschaft.bremen.de/sixcms/media.php/13/GVP+StA+Bremen+Komplettfassung.pdf",
	},
	{
		id: "bb-sta-cottbus",
		name: "Staatsanwaltschaft Cottbus – Schwerpunkt Computerkriminalität",
		email: "",
		postalAddress: ["Am Spreeufer 1", "03044 Cottbus"],
		kind: "prosecutor",
		land: "BB",
		landName: "Brandenburg",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Cottbus", city: "Cottbus" },
		scope: "Schwerpunktstaatsanwaltschaft für Computerkriminalität in Brandenburg; über Mein Justizpostfach erreichbar.",
		source: "https://staatsanwaltschaften.brandenburg.de/sta/de/e-justiz/elektronischer-rechtsverkehr/",
	},
	{
		id: "mv-sta-rostock",
		name: "Staatsanwaltschaft Rostock – Schwerpunktstaatsanwaltschaft Cybercrime",
		email: "",
		postalAddress: ["August-Bebel-Straße 15-20", "18055 Rostock"],
		kind: "prosecutor",
		land: "MV",
		landName: "Mecklenburg-Vorpommern",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Rostock", city: "Rostock" },
		scope: "Schwerpunktstaatsanwaltschaft Rostock (Abteilung Cybercrime) für Mecklenburg-Vorpommern.",
		source: "https://www.all-about-security.de/cyberangriff-auf-planet-ic-webseiten-von-kommunen-und-unternehmen-in-mecklenburg-vorpommern-nicht-erreichbar/",
	},
	{
		id: "sn-zcs",
		name: "Generalstaatsanwaltschaft Dresden – Zentralstelle Cybercrime Sachsen (ZCS)",
		email: "",
		postalAddress: ["Lothringer Straße 1", "01069 Dresden"],
		kind: "prosecutor",
		land: "SN",
		landName: "Sachsen",
		channel: "mjp",
		mjpSearchQuery: { surname: "Generalstaatsanwaltschaft Dresden", city: "Dresden" },
		scope: "Zentralstelle Cybercrime Sachsen (ZCS) bei der GenStA Dresden (u. a. bei sächsischen Rechenzentren wie Falkenstein).",
		source: "https://www.revosax.sachsen.de/vorschrift/20199-VwV-Zentralstelle-Cybercrime-Sachsen",
	},
	{
		id: "st-sta-halle",
		name: "Staatsanwaltschaft Halle (Saale)",
		email: "",
		postalAddress: ["Thüringer Straße 16", "06112 Halle (Saale)"],
		kind: "prosecutor",
		land: "ST",
		landName: "Sachsen-Anhalt",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Halle", city: "Halle" },
		scope: "Staatsanwaltschaft in Sachsen-Anhalt (keine gesonderte staatsanwaltschaftliche Cybercrime-Zentralstelle; Anzeigen werden nach § 158 StPO entgegengenommen bzw. weitergeleitet).",
		source: "https://sta-hal.sachsen-anhalt.de/zustaendigkeit",
	},
	{
		id: "sh-sta-itzehoe",
		name: "Staatsanwaltschaft Itzehoe – Schwerpunktabteilung Cybercrime",
		email: "",
		postalAddress: ["Bergstraße 5", "25524 Itzehoe"],
		kind: "prosecutor",
		land: "SH",
		landName: "Schleswig-Holstein",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Itzehoe", city: "Itzehoe" },
		scope: "Landesweite Schwerpunktabteilung Cybercrime bei der Staatsanwaltschaft Itzehoe für Schleswig-Holstein.",
		source: "https://www.schleswig-holstein.de/DE/landesregierung/ministerien-behoerden/STA/Staatsanwaltschaften/Itzehoe/_documents/Staatsanwaltschaft_Itzehoe",
	},
	{
		id: "th-sta-muehlhausen",
		name: "Staatsanwaltschaft Mühlhausen – Schwerpunktstaatsanwaltschaft IT-Kriminalität",
		email: "",
		postalAddress: ["Untermarkt 17", "99974 Mühlhausen"],
		kind: "prosecutor",
		land: "TH",
		landName: "Thüringen",
		channel: "mjp",
		mjpSearchQuery: { surname: "Staatsanwaltschaft Mühlhausen", city: "Mühlhausen" },
		scope: "Landesweite Schwerpunktstaatsanwaltschaft für IT-Kriminalität in Thüringen.",
		source: "https://staatsanwaltschaften.thueringen.de/die-thueringer-staatsanwaltschaften",
	},
];

/** Authorities supporting the legacy Bavarian e-mail referral flow. */
export const EMAIL_AUTHORITIES: readonly Authority[] = AUTHORITIES.filter((authority) => authority.supportsEmail);

/** Authorities reachable via Mein Justizpostfach (all prosecutors across all 16 Länder). */
export const MJP_AUTHORITIES: readonly Authority[] = AUTHORITIES.filter((authority) => authority.kind === "prosecutor");

export function authorityById(id: string): Authority | undefined {
	return AUTHORITIES.find((authority) => authority.id === id);
}

/** True when an infrastructure node sits in Germany (company seat, server location, or RIR delegation). */
export function isGermanInfrastructureNode(node: Pick<InfrastructureNode, "country" | "serverCountry" | "networkCountry">): boolean {
	return node.country === "DE" || node.serverCountry === "DE" || node.networkCountry === "DE";
}

export function germanInfrastructureNodes(infrastructure: readonly InfrastructureNode[]): InfrastructureNode[] {
	return infrastructure.filter(isGermanInfrastructureNode);
}

/**
 * Extracts all German (`DE`) infrastructure nodes from a dossier, combining
 * explicit `dossier.infrastructure` entries with `origin_ip` indicators whose
 * recorded country is `DE` (so DE servers show up even before live RIPEstat lookups).
 */
export function germanInfrastructureFromDossier(dossier: {
	infrastructure: readonly InfrastructureNode[];
	indicators: ReadonlyArray<{ kind: string; value: string; evidence: Record<string, unknown>; sites: string[] }>;
}): InfrastructureNode[] {
	const nodes = germanInfrastructureNodes(dossier.infrastructure);
	const coveredResources = new Set(nodes.flatMap((n) => n.resources));
	for (const indicator of dossier.indicators) {
		if (indicator.kind !== "origin_ip") continue;
		const country = typeof indicator.evidence.country === "string" ? indicator.evidence.country.toUpperCase() : undefined;
		if (country !== "DE" || coveredResources.has(indicator.value)) continue;
		const asns = Array.isArray(indicator.evidence.asns)
			? indicator.evidence.asns
					.filter((a): a is { asn?: number; name?: string } => Boolean(a && typeof a === "object"))
					.map((a) => ({ asn: a.asn, name: a.name }))
			: [];
		const asnName = asns.find((a) => a.name)?.name;
		const asnCode = asns.find((a) => typeof a.asn === "number")?.asn;
		const resources = [indicator.value, ...(asnCode !== undefined ? [`AS${asnCode}`] : [])];
		nodes.push({
			role: "hosting",
			name: asnName ?? `Server ${indicator.value}`,
			country: "DE",
			serverCountry: "DE",
			networkCountry: "DE",
			resources,
			contacts: [],
			sites: indicator.sites,
		});
		coveredResources.add(indicator.value);
	}
	return nodes;
}

export function hasGermanInfrastructure(infrastructure: readonly InfrastructureNode[]): boolean {
	return infrastructure.some(isGermanInfrastructureNode);
}

export type SuggestedAuthority = {
	authorityId: string;
	reason: string;
};

const PROVIDER_STATE_HINTS: ReadonlyArray<{ pattern: RegExp; authorityId: string; reason: string }> = [
	{ pattern: /\b(hetzner|contabo|internetx|m-net|noris|plus\.line|manitu)\b/i, authorityId: "by-zcb", reason: "Deutscher Hoster/Anbieter mit Sitz in Bayern (ZCB)" },
	{ pattern: /\b(frankfurt|hessen|accelerated|firstcolo|globalways|de-cix|serverius-fra|velia|netdirekt|leaseweb.*de)\b/i, authorityId: "he-zit", reason: "Infrastruktur am Rechenzentrumsstandort Frankfurt/Hessen (ZIT)" },
	{ pattern: /\b(ionos|1&1|1und1|netcup|karlsruhe|stuttgart|dogado|all-inkl)\b/i, authorityId: "bw-ccz", reason: "Anbieter mit Bezug zu Baden-Württemberg (CCZ)" },
	{ pattern: /\b(strato|berlin|vserver\.site|berlikomm)\b/i, authorityId: "be-sta-257", reason: "Anbieter mit Sitz in Berlin (StA Berlin Abt. 257)" },
	{ pattern: /\b(myloc|host\s*europe|plusserver|düsseldorf|duesseldorf|köln|koeln|webtropia|aixit|telekom)\b/i, authorityId: "nw-zac", reason: "Anbieter/Infrastruktur in Nordrhein-Westfalen (ZAC NRW)" },
	{ pattern: /\b(falkenstein|dresden|leipzig|sachsen|all-inkl)\b/i, authorityId: "sn-zcs", reason: "Rechenzentrumsstandort in Sachsen (ZCS)" },
	{ pattern: /\b(hamburg|artfiles|iphh)\b/i, authorityId: "hh-sta", reason: "Anbieter mit Sitz in Hamburg (StA Hamburg Abt. 72/74)" },
	{ pattern: /\b(hannover|oldenburg|osnabrück|osnabrueck|niedersachsen|keyweb)\b/i, authorityId: "ni-zcn", reason: "Anbieter/Standort in Niedersachsen (ZCN)" },
];

/**
 * Suggests the best-fitting German prosecutorial authorities for a campaign,
 * prioritizing state Zentralstellen matching detected DE hosters plus ZIT Hessen,
 * ZCB Bayern, and StA München I.
 */
export function suggestGermanAuthorities(infrastructure: readonly InfrastructureNode[]): SuggestedAuthority[] {
	const deNodes = germanInfrastructureNodes(infrastructure);
	const suggestions: SuggestedAuthority[] = [];
	const seen = new Set<string>();
	const add = (authorityId: string, reason: string) => {
		if (seen.has(authorityId) || !authorityById(authorityId)) return;
		seen.add(authorityId);
		suggestions.push({ authorityId, reason });
	};

	if (deNodes.length > 0) {
		const haystack = deNodes
			.flatMap((node) => [node.name, node.lead?.holder.de, node.lead?.holder.en, ...node.contacts, ...node.resources])
			.filter(Boolean)
			.join(" ");
		for (const hint of PROVIDER_STATE_HINTS) {
			if (hint.pattern.test(haystack)) add(hint.authorityId, hint.reason);
		}
		add("he-zit", "Bundesweit führende Cybercrime-Zentralstelle (ZIT Frankfurt) für deutsche Server-Infrastruktur");
		add("by-zcb", "Zentralstelle Cybercrime Bayern (ZCB) für herausgehobene Kampagnen");
		add("by-sta-muenchen-1", "Örtliche Staatsanwaltschaft am Wohnsitz des Anzeigeerstatters (Landkreis München)");
	} else {
		add("by-sta-muenchen-1", "Örtliche Staatsanwaltschaft am Wohnsitz des Anzeigeerstatters (Landkreis München)");
		add("by-zcb", "Zentralstelle Cybercrime Bayern (ZCB) zur Prüfung der Übernahme");
		add("he-zit", "ZIT Frankfurt (überregionale Cybercrime-Zentralstelle)");
	}

	return suggestions;
}
