import type { Bilingual } from "./countries";

/**
 * What an investigator needs to know about one provider's records: which
 * company holds them (often not the one in the server's country), where it
 * sits, and what the provider itself publishes about access and deletion.
 * The legal instruments follow from the holder's country (countries.ts).
 * Sources: each provider's own page, collected in docs/research/.
 */
export type ProviderLead = {
	/** The company that holds the customer records, as investigators address it. */
	holder: Bilingual;
	/** ISO country of that company. */
	country: string;
	/** Provider-specific facts: what data exists, its contact for authorities, how long it keeps it. */
	facts: Bilingual;
	source?: string;
};

const LEADS: ReadonlyArray<{ pattern: RegExp } & ProviderLead> = [
	{
		pattern: /cloudflare/i,
		holder: { de: "Cloudflare, Inc.", en: "Cloudflare, Inc." },
		country: "US",
		facts: {
			de: "CDN/Proxy, kein Hoster der Inhalte. Hält Kundenkonto, Zahlungsdaten und den Ursprungsserver (Origin) des Kontos; Behördenkontakt lawenforcement@cloudflare.com. Ob Cloudflare einen EU-Adressaten nach der E-Evidence-Verordnung benannt hat, ist nicht geprüft.",
			en: "CDN/proxy, not the host of the content. Holds the account, its payment data and the account's origin server; law-enforcement contact lawenforcement@cloudflare.com. Whether Cloudflare designated an EU addressee under the e-Evidence Regulation is unverified.",
		},
		source: "https://www.cloudflare.com/trust-hub/law-enforcement/",
	},
	{
		// The registrar entity, before the hosting brand below.
		pattern: /hostinger operations/i,
		holder: { de: "HOSTINGER operations, UAB (Registrar)", en: "HOSTINGER operations, UAB (registrar)" },
		country: "LT",
		facts: {
			de: "Registrar; Registrierungsdaten nach ICANN-Vertrag bis 2 Jahre nach Ende der Registrierung.",
			en: "Registrar; under its ICANN contract it keeps registration data up to 2 years after a registration ends.",
		},
		source: "https://www.hostinger.com/legal/abuse-policy",
	},
	{
		pattern: /hostinger/i,
		holder: { de: "Hostinger International Ltd, Larnaka (Vertragspartner für Kunden in der EU)", en: "Hostinger International Ltd, Larnaca (contracting party for customers in the EU)" },
		country: "CY",
		facts: {
			de: "Infrastruktur und Betrieb in Litauen, Vertragspartner je nach Kundenland: Zypern (EU), Hostinger UK Ltd (Großbritannien), HOSTINGER PTE LTD (Singapur). Nimmt Herausgabe- und Sicherungsanordnungen an; löscht Kundendaten 30 Tage nach Vertragsende, Kontodaten nach einer Sperrung wegen Missbrauchs nach bis zu 1 Jahr.",
			en: "Infrastructure and operations in Lithuania; the contracting party depends on the customer's country: Cyprus (EU), Hostinger UK Ltd (UK), HOSTINGER PTE LTD (Singapore). Accepts production and preservation orders; deletes customer data 30 days after the contract ends, account data after an abuse suspension after up to a year.",
		},
		source: "https://www.hostinger.com/legal/universal-terms-of-service-agreement",
	},
	{
		pattern: /digitalocean/i,
		holder: { de: "DigitalOcean, LLC", en: "DigitalOcean, LLC" },
		country: "US",
		facts: {
			de: "Sichert Kontodaten auf Ersuchen 90 Tage (einmal verlängerbar); Serverinhalte (Droplets) werden beim Löschen sofort vernichtet.",
			en: "Preserves account data for 90 days on request (renewable once); server content (droplets) is destroyed immediately on deletion.",
		},
		source: "https://www.digitalocean.com/legal/law-enforcement-guidelines",
	},
	{
		pattern: /github/i,
		holder: { de: "GitHub, Inc.", en: "GitHub, Inc." },
		country: "US",
		facts: { de: "Sichert Daten auf förmliches Ersuchen einer Strafverfolgungsbehörde 90 Tage.", en: "Preserves data for 90 days on a formal law-enforcement request." },
		source: "https://docs.github.com/en/site-policy/other-site-policies/guidelines-for-legal-requests-of-user-data",
	},
	{
		pattern: /google|firebase|blogspot/i,
		holder: { de: "Google LLC", en: "Google LLC" },
		country: "US",
		facts: { de: "Sicherungs- und Herausgabeersuchen über das Law Enforcement Request System (LERS).", en: "Preservation and disclosure requests through the Law Enforcement Request System (LERS)." },
		source: "https://lers.google.com/",
	},
	{
		pattern: /namecheap/i,
		holder: { de: "Namecheap, Inc.", en: "Namecheap, Inc." },
		country: "US",
		facts: {
			de: "Registrar. Registrierungs- und Zahlungsdaten über legal@namecheap.com; ausländische Behörden nach eigener Angabe über Rechtshilfe. Registrierungsdaten bis 2 Jahre nach Ende der Registrierung (ICANN-Vertrag).",
			en: "Registrar. Registration and payment data through legal@namecheap.com; foreign agencies through mutual legal assistance, as it states. Registration data up to 2 years after a registration ends (ICANN contract).",
		},
		source: "https://www.namecheap.com/legal/general/domain-registration-data-disclosure-policy-guide/",
	},
	{
		pattern: /hetzner/i,
		holder: { de: "Hetzner Online GmbH", en: "Hetzner Online GmbH" },
		country: "DE",
		facts: { de: "Beantwortet nur Ersuchen deutscher (für Helsinki finnischer) Behörden.", en: "Answers only German authorities (Finnish ones for Helsinki)." },
		source: "https://docs.hetzner.com/general/company-and-policy/data-protection-at-hetzner/",
	},
	{
		pattern: /ovh/i,
		holder: { de: "OVH SAS, Roubaix", en: "OVH SAS, Roubaix" },
		country: "FR",
		facts: { de: "Ersuchen über die Rechtsabteilung in Roubaix.", en: "Requests through its legal department in Roubaix." },
		source: "https://us.ovhcloud.com/legal/faqs/legal-law-enforcement/",
	},
	{
		pattern: /render/i,
		holder: { de: "Render Services, Inc.", en: "Render Services, Inc." },
		country: "US",
		facts: { de: "Hoster der Seiten (onrender.com); hält Konto-, Zahlungs- und Zugriffsdaten. Die Subdomain unter onrender.com identifiziert das Kundenkonto.", en: "Hosts the pages (onrender.com); holds account, payment and access-log data. The onrender.com subdomain identifies the customer account." },
	},
	{
		pattern: /\b20i\b/i,
		holder: { de: "20i Ltd", en: "20i Ltd" },
		country: "GB",
		facts: { de: "Bewahrt Hosting-Daten nur 30 Tage, Sicherungskopien 12 Monate auf.", en: "Keeps web-hosting data for only 30 days, backups for 12 months." },
		source: "https://www.20i.com/legal/20i-ltd-privacy-policy",
	},
	{
		pattern: /alibaba|aliyun/i,
		holder: { de: "Alibaba Cloud (Singapore) Private Limited bzw. die EU-Gesellschaft für Kunden in der EU", en: "Alibaba Cloud (Singapore) Private Limited, or the EU entity for customers in the EU" },
		country: "SG",
		facts: { de: "Die internationale Alibaba Cloud ist meist keine chinesische Infrastruktur im Rechtssinn; Vertragspartner zuerst prüfen. Ist es eine EU-Gesellschaft, greift die Europäische Herausgabeanordnung.", en: "Alibaba Cloud International is usually not Chinese infrastructure in law; check the contracting entity first. If it is an EU entity, a European Production Order applies." },
		source: "https://www.alibabacloud.com/help/faq-detail/42427.htm",
	},
	{
		pattern: /eranet/i,
		holder: { de: "Eranet International Limited (Registrar)", en: "Eranet International Limited (registrar)" },
		country: "HK",
		facts: { de: "Registrar mit Sitz in Hongkong; es gilt Hongkonger, nicht chinesisches Recht.", en: "Registrar based in Hong Kong; Hong Kong law applies, not PRC law." },
		source: "https://www.iana.org/assignments/registrar-ids/registrar-ids.xhtml",
	},
	{
		pattern: /tucows/i,
		holder: { de: "Tucows Domains Inc. (Registrar)", en: "Tucows Domains Inc. (registrar)" },
		country: "CA",
		facts: { de: "Registrar mit Sitz in Kanada.", en: "Registrar based in Canada." },
	},
	{
		pattern: /godaddy/i,
		holder: { de: "GoDaddy.com, LLC", en: "GoDaddy.com, LLC" },
		country: "US",
		facts: { de: "Registrar und Hoster mit Sitz in den USA.", en: "Registrar and host based in the USA." },
	},
	{
		pattern: /namesilo/i,
		holder: { de: "NameSilo, LLC (Registrar)", en: "NameSilo, LLC (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA.", en: "Registrar based in the USA." },
	},
	{
		pattern: /dynadot/i,
		holder: { de: "Dynadot Inc (Registrar)", en: "Dynadot Inc (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA.", en: "Registrar based in the USA." },
	},
	{
		pattern: /gname/i,
		holder: { de: "Gname.com Pte. Ltd. (Registrar)", en: "Gname.com Pte. Ltd. (registrar)" },
		country: "SG",
		facts: { de: "Registrar mit Sitz in Singapur.", en: "Registrar based in Singapore." },
	},
	{
		pattern: /publicdomainregistry|\bPDR Ltd/i,
		holder: { de: "PDR Ltd. d/b/a PublicDomainRegistry.com (Registrar)", en: "PDR Ltd. d/b/a PublicDomainRegistry.com (registrar)" },
		country: "IN",
		facts: { de: "Registrar mit Sitz in Indien.", en: "Registrar based in India." },
	},
	{
		pattern: /registrar\.eu|hosting concepts|realtime register/i,
		holder: { de: "Hosting Concepts B.V. d/b/a Registrar.eu (Registrar)", en: "Hosting Concepts B.V. d/b/a Registrar.eu (registrar)" },
		country: "NL",
		facts: { de: "Registrar mit Sitz in den Niederlanden (Realtime-Register-Gruppe).", en: "Registrar based in the Netherlands (Realtime Register group)." },
	},
	{
		pattern: /squarespace/i,
		holder: { de: "Squarespace Domains LLC / Squarespace Domains II LLC (Registrar)", en: "Squarespace Domains LLC / Squarespace Domains II LLC (registrar)" },
		country: "US",
		facts: {
			de: "Registrar mit Sitz in den USA (New York); EU-Vertreter für DSA/Behördenanfragen ist Squarespace Ireland Ltd., Dublin (IE). Hält Registrierungs-, Konto- und Zahlungsdaten.",
			en: "Registrar based in the USA (New York); EU representative is Squarespace Ireland Ltd., Dublin (IE). Holds registration, account and payment data.",
		},
		source: "https://www.squarespace.com/terms-of-service",
	},
	{
		pattern: /safenames/i,
		holder: { de: "SafeNames Ltd. (Registrar)", en: "SafeNames Ltd. (registrar)" },
		country: "GB",
		facts: {
			de: "Registrar mit Sitz in Großbritannien (Milton Keynes). Hält Registrierungs- und Abrechnungsdaten nach ICANN-Vertrag bis 2 Jahre nach Ende der Registrierung.",
			en: "Registrar based in the United Kingdom (Milton Keynes). Keeps registration and billing data up to 2 years after a registration ends under its ICANN contract.",
		},
	},
	{
		pattern: /everflow/i,
		holder: { de: "Everflow Technologies Inc.", en: "Everflow Technologies Inc." },
		country: "US",
		facts: {
			de: "Affiliate-Tracking-Plattform mit Sitz in den USA (Kalifornien). Hält Partnerkonten (Affiliate-IDs), Abrechnungs- und Auszahlungsdaten sowie Zugriffsprotokolle zu den Weiterleitungs-Kampagnen.",
			en: "Affiliate tracking platform based in the USA (California). Holds affiliate account records, payout details and click/campaign logs.",
		},
	},
	{
		pattern: /\bgetcake\.com\b|\bCAKE\b/i,
		holder: { de: "Accelerize Inc. / CAKE (Affiliate-Plattform)", en: "Accelerize Inc. / CAKE (affiliate platform)" },
		country: "US",
		facts: {
			de: "Affiliate-Tracking-Plattform mit Sitz in den USA. Hält Kontodaten und Kampagnen-Zuordnungen der werbenden Partner.",
			en: "Affiliate tracking platform based in the USA. Holds advertiser and affiliate account records.",
		},
	},
	{
		pattern: /amazon registrar/i,
		holder: { de: "Amazon Registrar, Inc. (Registrar)", en: "Amazon Registrar, Inc. (registrar)" },
		country: "US",
		facts: {
			de: "Registrar der Amazon-Gruppe mit Sitz in den USA; Behördenanfragen über das Amazon Law Enforcement Portal.",
			en: "Registrar of the Amazon group based in the USA; law-enforcement requests through Amazon's Law Enforcement Portal.",
		},
	},
	{
		pattern: /\baws\b|amazonaws|support\.aws\.com|amazon\.com|AMAZON-|AMAZO-|AMZ-EC2/i,
		holder: { de: "Amazon Web Services, Inc. (AWS)", en: "Amazon Web Services, Inc. (AWS)" },
		country: "US",
		facts: {
			de: "Cloud-Anbieter mit Hauptsitz in den USA (für EU-Kunden ggf. AWS EMEA SARL, Luxemburg). Hält Konto-, Zahlungs-, IP- und Zugriffsdaten; Behördenanfragen über das Amazon Law Enforcement Portal.",
			en: "Cloud provider headquartered in the USA (AWS EMEA SARL, Luxembourg for EU customers). Holds account, payment, IP and access logs; law-enforcement requests via Amazon's Law Enforcement Portal.",
		},
		source: "https://aws.amazon.com/compliance/law-enforcement-information-requests/",
	},
	{
		pattern: /microsoft|\bmsft\b|azure\.com/i,
		holder: { de: "Microsoft Corporation", en: "Microsoft Corporation" },
		country: "US",
		facts: {
			de: "Cloud- und Plattformanbieter mit Hauptsitz in den USA (EU-Gesellschaft: Microsoft Ireland Operations Ltd., Dublin). Behördenersuchen über das Microsoft Law Enforcement Request Portal.",
			en: "Cloud and platform provider headquartered in the USA (EU entity: Microsoft Ireland Operations Ltd., Dublin). Law-enforcement requests via Microsoft's Law Enforcement Request Portal.",
		},
	},
	{
		pattern: /vercel/i,
		holder: { de: "Vercel Inc.", en: "Vercel Inc." },
		country: "US",
		facts: {
			de: "Web-Hosting-Plattform mit Sitz in den USA (San Francisco). Hält Kundenkonto-, Git-/Deployment-, Zahlungs- und Zugriffsdaten.",
			en: "Web hosting platform based in the USA (San Francisco). Holds account, deployment, payment and access data.",
		},
	},
	{
		pattern: /contabo/i,
		holder: { de: "Contabo GmbH", en: "Contabo GmbH" },
		country: "DE",
		facts: {
			de: "Deutscher Server-Hoster mit Sitz in München. Hält Bestands-, Vertrags-, Zahlungs- und Zugriffsdaten; direkte Auskunft nach §§ 95, 100j StPO.",
			en: "German server hoster based in Munich. Holds subscriber, contract, payment and access data.",
		},
	},
	{
		pattern: /\bionos\b|1and1/i,
		holder: { de: "IONOS SE", en: "IONOS SE" },
		country: "DE",
		facts: {
			de: "Deutscher Hoster und Registrar mit Sitz in Montabaur. Hält Bestands-, Vertrags-, Zahlungs- und Zugriffsdaten; direkte Auskunft nach §§ 95, 100j StPO.",
			en: "German hoster and registrar based in Montabaur. Holds subscriber, contract, payment and access data.",
		},
	},
	{
		pattern: /\bstrato\b/i,
		holder: { de: "STRATO AG", en: "STRATO AG" },
		country: "DE",
		facts: {
			de: "Deutscher Hoster und Registrar mit Sitz in Berlin. Hält Bestands-, Vertrags- und Zahlungsdaten; direkte Auskunft nach §§ 95, 100j StPO.",
			en: "German hoster and registrar based in Berlin.",
		},
	},
	{
		pattern: /all-inkl/i,
		holder: { de: "ALL-INKL.COM – Neue Medien Münnich", en: "ALL-INKL.COM – Neue Medien Münnich" },
		country: "DE",
		facts: {
			de: "Deutscher Hoster mit Sitz in Friedersdorf (Sachsen). Direkte Auskunft nach §§ 95, 100j StPO.",
			en: "German hoster based in Friedersdorf, Saxony.",
		},
	},
	{
		pattern: /informaten/i,
		holder: { de: "Alec Putzmann trading as Informaten GbR", en: "Alec Putzmann trading as Informaten GbR" },
		country: "DE",
		facts: {
			de: "Deutscher Netzbetreiber/Hoster. Direkte Auskunft nach §§ 95, 100j StPO.",
			en: "German network operator/hoster.",
		},
	},
	{
		pattern: /bunnycdn|bunny\.net|bunnyway/i,
		holder: { de: "BunnyWay d.o.o. (bunny.net)", en: "BunnyWay d.o.o. (bunny.net)" },
		country: "SI",
		facts: {
			de: "CDN- und Edge-Anbieter mit Sitz in Slowenien (EU). Hält Kundenkonto-, Zahlungs- und Origin-Server-Daten; Europäische Herausgabeanordnung (VO (EU) 2023/1543) anwendbar.",
			en: "CDN and edge provider based in Slovenia (EU). Holds account, payment and origin server records.",
		},
	},
	{
		pattern: /gransy|regtons|subreg\.cz/i,
		holder: { de: "Gransy, s.r.o. (Registrar)", en: "Gransy, s.r.o. (registrar)" },
		country: "CZ",
		facts: {
			de: "Registrar mit Sitz in Tschechien (EU). Europäische Herausgabeanordnung (VO (EU) 2023/1543) direkt anwendbar.",
			en: "Registrar based in Czechia (EU).",
		},
	},
	{
		pattern: /metaregistrar|mydomainprovider\.com/i,
		holder: { de: "Metaregistrar B.V. (Registrar)", en: "Metaregistrar B.V. (registrar)" },
		country: "NL",
		facts: {
			de: "Registrar mit Sitz in den Niederlanden (EU). Europäische Herausgabeanordnung (VO (EU) 2023/1543) direkt anwendbar.",
			en: "Registrar based in the Netherlands (EU).",
		},
	},
	{
		pattern: /register\s*s\.?p\.?a\.?|register\.it/i,
		holder: { de: "Register S.p.A. (Registrar)", en: "Register S.p.A. (registrar)" },
		country: "IT",
		facts: {
			de: "Registrar mit Sitz in Italien (EU). Europäische Herausgabeanordnung (VO (EU) 2023/1543) direkt anwendbar.",
			en: "Registrar based in Italy (EU).",
		},
	},
	{
		pattern: /namesrs/i,
		holder: { de: "Name SRS AB (Registrar)", en: "Name SRS AB (registrar)" },
		country: "SE",
		facts: {
			de: "Registrar mit Sitz in Schweden (EU). Europäische Herausgabeanordnung (VO (EU) 2023/1543) direkt anwendbar.",
			en: "Registrar based in Sweden (EU).",
		},
	},
	{
		pattern: /centralnic canada/i,
		holder: { de: "CentralNic Canada Inc. (Registrar)", en: "CentralNic Canada Inc. (registrar)" },
		country: "CA",
		facts: { de: "Registrar mit Sitz in Kanada.", en: "Registrar based in Canada." },
	},
	{
		pattern: /key-systems llc/i,
		holder: { de: "Key-Systems LLC (Registrar)", en: "Key-Systems LLC (registrar)" },
		country: "US",
		facts: { de: "US-Registrar der CentralNic/Team-Internet-Gruppe (deutsche Schwestergesellschaft: Key-Systems GmbH, St. Ingbert).", en: "US registrar of the CentralNic/Team Internet group." },
	},
	{
		pattern: /key-systems/i,
		holder: { de: "Key-Systems GmbH (Registrar)", en: "Key-Systems GmbH (registrar)" },
		country: "DE",
		facts: { de: "Deutscher Registrar mit Sitz in St. Ingbert (Saarland). Direkte Auskunft nach §§ 95, 100j StPO.", en: "German registrar based in St. Ingbert." },
	},
	{
		pattern: /spaceship/i,
		holder: { de: "Spaceship, Inc. (Registrar)", en: "Spaceship, Inc. (registrar)" },
		country: "US",
		facts: { de: "Registrar der Namecheap-Gruppe mit Sitz in den USA (Phoenix, AZ).", en: "Registrar of the Namecheap group based in the USA (Phoenix, AZ)." },
	},
	{
		pattern: /cosmotown|turingsign/i,
		holder: { de: "TuringSign Inc. d/b/a Cosmotown (Registrar)", en: "TuringSign Inc. d/b/a Cosmotown (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA (Kalifornien).", en: "Registrar based in the USA (California)." },
	},
	{
		pattern: /global domain group|globaldomaingroup/i,
		holder: { de: "Global Domain Group LLC (Registrar)", en: "Global Domain Group LLC (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA (San Mateo, CA; verbunden mit Dynadot).", en: "Registrar based in the USA (San Mateo, CA; associated with Dynadot)." },
	},
	{
		pattern: /\btonic\b|tonic\.to/i,
		holder: { de: "Tonic Corporation (.to-Registry / Registrar)", en: "Tonic Corporation (.to registry / registrar)" },
		country: "US",
		facts: { de: "Betreiber der .to-Domainregistrierung mit operativem Sitz in den USA (San Francisco, CA).", en: "Operator of .to domain registrations based in the USA (San Francisco, CA)." },
	},
	{
		pattern: /url solutions|pananames/i,
		holder: { de: "URL Solutions, Inc. d/b/a PanaNames (Registrar)", en: "URL Solutions, Inc. d/b/a PanaNames (registrar)" },
		country: "PA",
		facts: { de: "ICANN-akkreditierter Registrar mit Sitz in Panama-Stadt.", en: "ICANN-accredited registrar based in Panama City." },
	},
	{
		pattern: /\bname\.com\b|name_com/i,
		holder: { de: "Name.com, Inc. (Registrar)", en: "Name.com, Inc. (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA (Denver, CO; Identity-Digital-Gruppe).", en: "Registrar based in the USA (Denver, CO)." },
	},
	{
		pattern: /newfold|bluehost|hostgator|network solutions|register\.com|\bweb\.com\b/i,
		holder: { de: "Newfold Digital, Inc.", en: "Newfold Digital, Inc." },
		country: "US",
		facts: { de: "Hosting- und Registrar-Gruppe (u. a. Bluehost, HostGator, Network Solutions, Register.com, Web.com) mit Sitz in den USA.", en: "Hosting and registrar group based in the USA." },
	},
	{
		pattern: /markmonitor/i,
		holder: { de: "MarkMonitor Inc. (Registrar)", en: "MarkMonitor Inc. (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA.", en: "Registrar based in the USA." },
	},
	{
		pattern: /\benom\b/i,
		holder: { de: "eNom, LLC (Registrar)", en: "eNom, LLC (registrar)" },
		country: "US",
		facts: { de: "Registrar der Tucows-Gruppe mit Sitz in den USA.", en: "Registrar of the Tucows group based in the USA." },
	},
	{
		pattern: /\bsav\.com\b/i,
		holder: { de: "Sav.com, LLC (Registrar)", en: "Sav.com, LLC (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA (Chicago, IL).", en: "Registrar based in the USA (Chicago, IL)." },
	},
	{
		pattern: /namebright/i,
		holder: { de: "TurnCommerce, Inc. d/b/a NameBright.com (Registrar)", en: "TurnCommerce, Inc. d/b/a NameBright.com (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA.", en: "Registrar based in the USA." },
	},
	{
		pattern: /wildwestdomains|wild west domains/i,
		holder: { de: "Wild West Domains, LLC (Registrar)", en: "Wild West Domains, LLC (registrar)" },
		country: "US",
		facts: { de: "Registrar der GoDaddy-Gruppe mit Sitz in den USA.", en: "Registrar of the GoDaddy group based in the USA." },
	},
	{
		pattern: /domain-?it/i,
		holder: { de: "Domain-It!, Inc. (Registrar)", en: "Domain-It!, Inc. (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA.", en: "Registrar based in the USA." },
	},
	{
		pattern: /ownregistrar/i,
		holder: { de: "OwnRegistrar, Inc. (Registrar)", en: "OwnRegistrar, Inc. (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA.", en: "Registrar based in the USA." },
	},
	{
		pattern: /global asset domains|gadomains/i,
		holder: { de: "Global Asset Domains Inc. (Registrar)", en: "Global Asset Domains Inc. (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA.", en: "Registrar based in the USA." },
	},
	{
		pattern: /hello internet|hello\.co\b/i,
		holder: { de: "Hello Internet Corp (Registrar)", en: "Hello Internet Corp (registrar)" },
		country: "US",
		facts: { de: "Registrar mit Sitz in den USA.", en: "Registrar based in the USA." },
	},
	{
		pattern: /nicenic/i,
		holder: { de: "NICENIC International Group Co., Limited (Registrar)", en: "NICENIC International Group Co., Limited (registrar)" },
		country: "HK",
		facts: { de: "Registrar mit Sitz in Hongkong.", en: "Registrar based in Hong Kong." },
	},
	{
		pattern: /west263|hkdns\.hk/i,
		holder: { de: "West263 International Limited (Registrar)", en: "West263 International Limited (registrar)" },
		country: "HK",
		facts: { de: "Registrar mit Sitz in Hongkong.", en: "Registrar based in Hong Kong." },
	},
	{
		pattern: /juming/i,
		holder: { de: "Hefei Juming Network Technology Co., Ltd. (Registrar)", en: "Hefei Juming Network Technology Co., Ltd. (registrar)" },
		country: "CN",
		facts: { de: "Registrar mit Sitz in der VR China.", en: "Registrar based in the PRC." },
	},
	{
		pattern: /xin ?net|xinnet/i,
		holder: { de: "Xin Net Technology Corporation (Registrar)", en: "Xin Net Technology Corporation (registrar)" },
		country: "CN",
		facts: { de: "Registrar mit Sitz in der VR China.", en: "Registrar based in the PRC." },
	},
	{
		pattern: /tencent|烟台帝思普网络科技有限公司/i,
		holder: { de: "Tencent Cloud / Tencent Holdings", en: "Tencent Cloud / Tencent Holdings" },
		country: "CN",
		facts: { de: "Cloud-Anbieter und Registrar mit Hauptsitz in der VR China (für internationale Cloud-Kunden ggf. Tencent Cloud International Pte. Ltd., Singapur).", en: "Cloud provider and registrar headquartered in the PRC (Tencent Cloud International Pte. Ltd., Singapore for international cloud customers)." },
	},
	{
		pattern: /webnic|web commerce communications/i,
		holder: { de: "Web Commerce Communications Limited d/b/a WebNic.cc (Registrar)", en: "Web Commerce Communications Limited d/b/a WebNic.cc (registrar)" },
		country: "MY",
		facts: { de: "Registrar mit Sitz in Malaysia.", en: "Registrar based in Malaysia." },
	},
	{
		pattern: /namemart/i,
		holder: { de: "NameMart Pte. Ltd. (Registrar)", en: "NameMart Pte. Ltd. (registrar)" },
		country: "SG",
		facts: { de: "Registrar mit Sitz in Singapur.", en: "Registrar based in Singapore." },
	},
	{
		pattern: /instra|domain directors/i,
		holder: { de: "Domain Directors Pty Ltd trading as Instra (Registrar)", en: "Domain Directors Pty Ltd trading as Instra (registrar)" },
		country: "AU",
		facts: { de: "Registrar mit Sitz in Australien.", en: "Registrar based in Australia." },
	},
	{
		pattern: /gmo internet|onamae|internet\.gmo/i,
		holder: { de: "GMO Internet Group, Inc. d/b/a Onamae.com (Registrar)", en: "GMO Internet Group, Inc. d/b/a Onamae.com (registrar)" },
		country: "JP",
		facts: { de: "Registrar mit Sitz in Japan (Tokio).", en: "Registrar based in Japan (Tokyo)." },
	},
	{
		pattern: /internet\.bs/i,
		holder: { de: "Internet Domain Service BS Corp. (Registrar)", en: "Internet Domain Service BS Corp. (registrar)" },
		country: "BS",
		facts: { de: "Registrar mit Sitz auf den Bahamas.", en: "Registrar based in the Bahamas." },
	},
	{
		pattern: /cogent/i,
		holder: { de: "Cogent Communications, Inc.", en: "Cogent Communications, Inc." },
		country: "US",
		facts: { de: "Netzbetreiber/Transit-Anbieter mit Sitz in den USA.", en: "Network operator/transit provider based in the USA." },
	},
	{
		pattern: /sendgrid|twilio/i,
		holder: { de: "Twilio Inc. (SendGrid)", en: "Twilio Inc. (SendGrid)" },
		country: "US",
		facts: { de: "E-Mail- und Kommunikationsplattform mit Sitz in den USA.", en: "Email and communications platform based in the USA." },
	},
	{
		pattern: /squareup|weebly/i,
		holder: { de: "Block, Inc. (Square / Weebly)", en: "Block, Inc. (Square / Weebly)" },
		country: "US",
		facts: { de: "Hosting- und Zahlungsplattform (Weebly/Square) mit Sitz in den USA.", en: "Hosting and payment platform (Weebly/Square) based in the USA." },
	},
	{
		pattern: /shopify/i,
		holder: { de: "Shopify Inc.", en: "Shopify Inc." },
		country: "CA",
		facts: { de: "E-Commerce-Plattform mit Sitz in Kanada.", en: "E-commerce platform based in Canada." },
	},
	{
		pattern: /hostdime|dimenoc/i,
		holder: { de: "HostDime.com, Inc.", en: "HostDime.com, Inc." },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /liquidweb/i,
		holder: { de: "Liquid Web, LLC", en: "Liquid Web, LLC" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /inmotionhosting/i,
		holder: { de: "InMotion Hosting, Inc.", en: "InMotion Hosting, Inc." },
		country: "US",
		facts: { de: "Hoster mit Sitz in den USA.", en: "Hoster based in the USA." },
	},
	{
		pattern: /colocrossing/i,
		holder: { de: "Velocity Servers, Inc. d/b/a ColoCrossing", en: "Velocity Servers, Inc. d/b/a ColoCrossing" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /\bhe\.net\b|hurricane electric/i,
		holder: { de: "Hurricane Electric LLC", en: "Hurricane Electric LLC" },
		country: "US",
		facts: { de: "Netzbetreiber mit Sitz in den USA.", en: "Network operator based in the USA." },
	},
	{
		pattern: /\bgtt\.net\b|gtt communications/i,
		holder: { de: "GTT Communications, Inc.", en: "GTT Communications, Inc." },
		country: "US",
		facts: { de: "Netzbetreiber mit Sitz in den USA.", en: "Network operator based in the USA." },
	},
	{
		pattern: /charter\.net|charter communications/i,
		holder: { de: "Charter Communications, Inc.", en: "Charter Communications, Inc." },
		country: "US",
		facts: { de: "Internet- und Netzbetreiber mit Sitz in den USA.", en: "ISP and network operator based in the USA." },
	},
	{
		pattern: /netactuate/i,
		holder: { de: "NetActuate, Inc.", en: "NetActuate, Inc." },
		country: "US",
		facts: { de: "Infrastruktur- und Netzbetreiber mit Sitz in den USA.", en: "Infrastructure and network operator based in the USA." },
	},
	{
		pattern: /ioflood/i,
		holder: { de: "IOFLOOD (High Speed Web LLC)", en: "IOFLOOD (High Speed Web LLC)" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /horizoniq|singlehop/i,
		holder: { de: "HorizonIQ (ehem. SingleHop)", en: "HorizonIQ (formerly SingleHop)" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /databasemart/i,
		holder: { de: "Database Mart LLC", en: "Database Mart LLC" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /multacom/i,
		holder: { de: "Multacom Corporation", en: "Multacom Corporation" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /tier\.net|tiernet/i,
		holder: { de: "Tier.Net Technologies LLC", en: "Tier.Net Technologies LLC" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /sparkpost/i,
		holder: { de: "MessageBird / SparkPost", en: "MessageBird / SparkPost" },
		country: "US",
		facts: { de: "E-Mail-Infrastrukturanbieter mit Sitz in den USA.", en: "Email infrastructure provider based in the USA." },
	},
	{
		pattern: /medallia/i,
		holder: { de: "Medallia, Inc.", en: "Medallia, Inc." },
		country: "US",
		facts: { de: "Software- und Plattformanbieter mit Sitz in den USA.", en: "Software and platform provider based in the USA." },
	},
	{
		pattern: /zenlayer/i,
		holder: { de: "Zenlayer Inc.", en: "Zenlayer Inc." },
		country: "US",
		facts: { de: "Cloud- und Edge-Hoster mit Sitz in den USA.", en: "Cloud and edge hoster based in the USA." },
	},
	{
		pattern: /ultahost/i,
		holder: { de: "UltaHost, Inc.", en: "UltaHost, Inc." },
		country: "US",
		facts: { de: "Hoster und Registrar mit Sitz in den USA.", en: "Hoster and registrar based in the USA." },
	},
	{
		pattern: /incognet|as40663\.net/i,
		holder: { de: "IncogNet LLC", en: "IncogNet LLC" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /peg tech|petaexpress/i,
		holder: { de: "PEG TECH INC", en: "PEG TECH INC" },
		country: "US",
		facts: { de: "Server-Hoster mit Sitz in den USA.", en: "Server hoster based in the USA." },
	},
	{
		pattern: /frantech|buyvm/i,
		holder: { de: "FranTech Solutions (BuyVM)", en: "FranTech Solutions (BuyVM)" },
		country: "CA",
		facts: { de: "Server-Hoster mit Sitz in Kanada.", en: "Server hoster based in Canada." },
	},
	{
		pattern: /hostpapa/i,
		holder: { de: "HostPapa, Inc.", en: "HostPapa, Inc." },
		country: "CA",
		facts: { de: "Hoster mit Sitz in Kanada.", en: "Hoster based in Canada." },
	},
	{
		pattern: /\bfunio\b/i,
		holder: { de: "Funio Inc.", en: "Funio Inc." },
		country: "CA",
		facts: { de: "Hoster mit Sitz in Kanada.", en: "Hoster based in Canada." },
	},
	{
		pattern: /\btelus\b/i,
		holder: { de: "TELUS Communications Inc.", en: "TELUS Communications Inc." },
		country: "CA",
		facts: { de: "Telekommunikations- und Netzbetreiber mit Sitz in Kanada.", en: "Telecommunications and network operator based in Canada." },
	},
	{
		pattern: /datacamp\.co\.uk/i,
		holder: { de: "Datacamp Limited", en: "Datacamp Limited" },
		country: "GB",
		facts: { de: "Server- und CDN-Hoster mit Sitz in Großbritannien.", en: "Server and CDN hoster based in the UK." },
	},
	{
		pattern: /uk dedicated servers|ukservers\.com/i,
		holder: { de: "UK Dedicated Servers Limited", en: "UK Dedicated Servers Limited" },
		country: "GB",
		facts: { de: "Server-Hoster mit Sitz in Großbritannien.", en: "Server hoster based in the UK." },
	},
	{
		pattern: /servers tech fzco|vdsina/i,
		holder: { de: "SERVERS TECH FZCO (VDSina)", en: "SERVERS TECH FZCO (VDSina)" },
		country: "AE",
		facts: { de: "Server-Hoster mit Sitz in den Vereinigten Arabischen Emiraten (Dubai).", en: "Server hoster based in the UAE (Dubai)." },
	},
	{
		pattern: /wirenetchile/i,
		holder: { de: "Wirenet Chile", en: "Wirenet Chile" },
		country: "CL",
		facts: { de: "Netzbetreiber mit Sitz in Chile.", en: "Network operator based in Chile." },
	},
	{
		pattern: /telegram/i,
		holder: { de: "Telegram FZ-LLC", en: "Telegram FZ-LLC" },
		country: "AE",
		facts: {
			de: "Gibt seit 09/2024 IP-Adresse und Telefonnummer eines Kontos auf gerichtliche Anordnung heraus, die einen Tatverdächtigen benennt. Bot-ID, Bot-Name und Chat-ID unter den verbindenden Merkmalen identifizieren das empfangende Konto.",
			en: "Since 09/2024 discloses an account's IP address and phone number on a court order that names a suspect. The bot ID, bot name and chat ID under the linking indicators identify the receiving account.",
		},
	},
	{
		pattern: /discord/i,
		holder: { de: "Discord Inc.", en: "Discord Inc." },
		country: "US",
		facts: {
			de: "Sicherungs- und Herausgabeersuchen über das Behördenverfahren von Discord; Webhook-ID und Kanal-ID unter den verbindenden Merkmalen identifizieren den empfangenden Server.",
			en: "Preservation and disclosure requests through Discord's law-enforcement process; the webhook ID and channel ID under the linking indicators identify the receiving server.",
		},
	},
];

/** The lead for any name the case recorded for a provider (display name, mailbox, network name), if one is known. */
export function providerLead(...names: Array<string | undefined>): ProviderLead | undefined {
	const haystack = names.filter(Boolean).join(" ");
	const found = LEADS.find((lead) => lead.pattern.test(haystack));
	if (!found) return undefined;
	const { pattern: _pattern, ...lead } = found;
	return lead;
}
