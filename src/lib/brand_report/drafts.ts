import { publishableCampaignText } from "../campaign/summary";
import { SIGNATURE } from "../abuse/host_move/notice";
import { publicCampaignUrl, publicEvidenceUrl } from "../campaign/urls";
import { describeIndicatorEnglish, fieldLabel, indicatorsCsv, pageQuote, siteLineEnglish, sitesCsv } from "../referral/archive_text";
import type { Dossier, DossierIndicator, DossierSite } from "../referral/dossier";
import { utc } from "../referral/format";
import { plural, record, text } from "../util/values";
import type { BrandOwner } from "./directory";

/**
 * The mails to a brand owner about a campaign imitating it, in English
 * (the language of the brands' intake mailboxes). Short enough for a fraud
 * analyst to triage in half a minute: what the sites do, what ties them to
 * the campaign, its sites, and where the full evidence is. Every fact comes
 * from the dossier; the brand gets only the sites that imitate it.
 */

/** Sites listed in a mail body; the attached sites.csv always has all of them. */
const MAX_SITES_IN_MAIL = 25;

export type BrandMailKind = "brand_report" | "brand_supplement";
export type BrandDraft = { subject: string; body: string };

export type BrandDraftContext = {
	dossier: Dossier;
	owner: Pick<BrandOwner, "name">;
	/** The campaign's sites that imitate this brand. */
	brandSites: readonly DossierSite[];
	/** The campaign's public summary, when one was written. */
	summary?: string | null;
	/** The case tag every mail of the campaign report carries, e.g. `PS-0a1b2c3d`. */
	caseTag: string;
};

const day = (iso: string) => iso.slice(0, 10);

/** The indicators that tie the given sites to the campaign. */
function linkingIndicators(dossier: Dossier, sites: readonly DossierSite[]): DossierIndicator[] {
	const urls = new Set(sites.map((site) => site.url));
	return dossier.indicators.filter((indicator) => indicator.links && indicator.sites.some((url) => urls.has(url)));
}

/** The longest campaign summary a mail repeats. */
const MAX_SUMMARY_LENGTH = 1_000;

/** Indicators listed in a mail body; the attached indicators.csv has all of them. */
const MAX_INDICATORS_IN_MAIL = 15;

function indicatorLines(indicators: readonly DossierIndicator[]): string[] {
	const listed = indicators.slice(0, MAX_INDICATORS_IN_MAIL).map((indicator) => `- ${describeIndicatorEnglish(indicator)}`);
	const rest = indicators.length - listed.length;
	return rest > 0 ? [...listed, `- … and ${rest} more in the attached indicators.csv.`] : listed;
}

function siteLines(sites: readonly DossierSite[]): string[] {
	const listed = sites.slice(0, MAX_SITES_IN_MAIL).map(siteLineEnglish);
	const rest = sites.length - listed.length;
	return rest > 0 ? [...listed, `… and ${rest} more in the attached sites.csv.`] : listed;
}

/** What the sites do, from the campaign's public summary or else from the dossier. */
function summaryLines(context: BrandDraftContext, sites: readonly DossierSite[]): string[] {
	const fields = [...new Set(sites.flatMap((site) => site.dataDestinations.flatMap((destination) => destination.fields)))];
	const seen = sites.map((site) => site.firstSeenAt).sort();
	const when = sites.length === 1
		? `We confirmed the site on ${utc(seen[0]!)}.`
		: `We confirmed the ${sites.length} sites between ${utc(seen[0]!)} and ${utc(seen.at(-1)!)}.`;
	const asks = fields.length ? ` They ask visitors for: ${fields.map(fieldLabel).join(", ")}.` : "";
	// The summary is a model's, written from the pages' text: cleaned like a page's quote.
	const summary = context.summary ? pageQuote(context.summary, MAX_SUMMARY_LENGTH) : "";
	return [summary && publishableCampaignText(summary) ? `${summary} ${when}${asks}` : `${when}${asks}`];
}

/**
 * The kit sends what visitors type straight to the brand's own servers, from
 * the phishing origin: the brand can see and block those requests, which
 * nobody else can.
 */
function brandOwnedLines(sites: readonly DossierSite[]): string[] {
	const relays = sites.flatMap((site) => site.dataDestinations.filter((destination) => destination.brandOwned).map((destination) => ({ site, destination })));
	if (!relays.length) return [];
	return [
		"The pages send what visitors type straight to your own servers",
		"Your servers receive these requests from the phishing pages, with their Origin and Referer headers, so you can see and block them:",
		...relays.map(({ site, destination }) => `- ${destination.method} ${destination.url} from ${new URL(site.url).origin} (${destination.fields.map(fieldLabel).join(", ")})`),
		"",
	];
}

/** Bot and webhook tokens the pages published, which the mail must not invite anyone to use. */
function hasPublishedTokens(indicators: readonly DossierIndicator[]): boolean {
	return indicators.some((indicator) => text(record(indicator.evidence.telegram).token) || text(record(indicator.evidence.discord).token));
}

function evidenceLines(dossier: Dossier, indicators: readonly DossierIndicator[]): string[] {
	return [
		"Evidence",
		`Every site, with its takedown state, is on the campaign page: ${publicCampaignUrl(dossier.campaignId)}`,
		`The full evidence is one ZIP archive: ${publicEvidenceUrl(dossier.campaignId)}`,
		"For each site it holds an MHTML capture, screenshots with address and time stamped in, the record of our visit (every value our browser typed and every request that carried it, with the server's answer), a manifest of SHA-256 hashes with an RFC 3161 timestamp from an independent authority, an analysis of why the page is phishing, and our correspondence with the providers.",
		"Attached: sites.csv (every site above with its evidence hashes) and indicators.csv (everything that links the sites).",
		...(hasPublishedTokens(indicators) ? ["", "We have not used the bot and webhook tokens the pages published; using them may itself be an offence. They identify the accounts for a request by law enforcement."] : []),
	];
}

function othersLine(context: BrandDraftContext): string[] {
	const others = context.dossier.sites.length - context.brandSites.length;
	return others > 0 ? ["", `The campaign page lists ${plural(others, "more site", "more sites")} imitating other brands.`] : [];
}

const greeting = (owner: Pick<BrandOwner, "name">) => `Hello ${owner.name} anti-phishing team,`;

const ask = [
	"Please use this for your takedown and fraud processes. If another address or format suits you better, tell us and we will use it. Replies to this mail reach us directly.",
];

/** The first mail to a brand about a campaign: every site of it that imitates the brand. */
export function brandReportDraft(context: BrandDraftContext): BrandDraft {
	const sites = context.brandSites;
	const indicators = linkingIndicators(context.dossier, sites);
	const seen = sites.map((site) => site.firstSeenAt).sort();
	const span = day(seen[0]!) === day(seen.at(-1)!) ? day(seen[0]!) : `${day(seen[0]!)} to ${day(seen.at(-1)!)}`;
	return {
		subject: `Phishing campaign impersonating ${context.owner.name}: ${plural(sites.length, "site", "sites")}, ${span} [${context.caseTag}]`,
		body: [
			greeting(context.owner),
			"",
			`phishing.support is a free service that confirms reported phishing sites and has hosters and registrars take them down. Our browser enters only synthetic values, never a real person's data. The ${sites.length === 1 ? "site below imitates" : `${sites.length} sites below imitate`} ${context.owner.name}. We write to you because you know the people they target, and your fraud team can act on the campaign as a whole.`,
			"",
			...summaryLines(context, sites),
			...othersLine(context),
			"",
			...(indicators.length ? ["Technical matches are leads and do not establish common control.", ...indicatorLines(indicators), ""] : []),
			...brandOwnedLines(sites),
			sites.length === 1 ? "The site" : "The sites",
			...siteLines(sites),
			"",
			...evidenceLines(context.dossier, indicators),
			"",
			...ask,
			"",
			...SIGNATURE,
		].join("\n"),
	};
}

/** New sites of a campaign already reported to the brand: only those, referring to the first mail. */
export function brandSupplementDraft(context: BrandDraftContext & { newSites: readonly DossierSite[]; firstReportedAt: string }): BrandDraft {
	const sites = context.newSites;
	const indicators = linkingIndicators(context.dossier, sites);
	return {
		subject: `Update to our report of ${day(context.firstReportedAt)}: ${plural(sites.length, "more site", "more sites")} of the phishing campaign impersonating ${context.owner.name} [${context.caseTag}]`,
		body: [
			greeting(context.owner),
			"",
			`On ${day(context.firstReportedAt)} we reported a phishing campaign imitating ${context.owner.name} to you. Since then we confirmed ${sites.length === 1 ? "one more site" : `${sites.length} more sites`} in this campaign. It now includes ${plural(context.brandSites.length, "site", "sites")} imitating ${context.owner.name}.`,
			"",
			...summaryLines(context, sites),
			"",
			...(indicators.length ? ["What ties the new sites to the campaign", "Technical matches are leads and do not establish common control.", ...indicatorLines(indicators), ""] : []),
			...brandOwnedLines(sites),
			sites.length === 1 ? "The new site" : "The new sites",
			...siteLines(sites),
			"",
			...evidenceLines(context.dossier, indicators),
			"",
			...ask,
			"",
			...SIGNATURE,
		].join("\n"),
	};
}

/**
 * The two tables a brand mail carries: its sites, and the indicators that
 * touch them, each naming only the brand's sites; another brand's sites
 * never reach it.
 */
export function brandAttachments(dossier: Dossier, sites: readonly DossierSite[]): Array<{ name: string; mimeType: string; content: Buffer }> {
	const urls = new Set(sites.map((site) => site.url));
	const indicators = dossier.indicators
		.filter((indicator) => indicator.sites.some((url) => urls.has(url)))
		.map((indicator) => ({ ...indicator, sites: indicator.sites.filter((url) => urls.has(url)) }));
	return [
		{ name: "sites.csv", mimeType: "text/csv", content: Buffer.from(sitesCsv(sites), "utf8") },
		{ name: "indicators.csv", mimeType: "text/csv", content: Buffer.from(indicatorsCsv(indicators, sites), "utf8") },
	];
}
