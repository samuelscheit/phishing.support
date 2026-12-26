import { publishableCampaignText } from "../campaign/summary";
import { SIGNATURE } from "../abuse/host_move/notice";
import { publicCampaignUrl, publicEvidenceUrl } from "../campaign/urls";
import { serviceIdentity } from "../network/service_identity";
import { describeIndicatorWithoutSecrets, fieldLabel, indicatorSecrets, siteLineEnglish } from "../referral/archive_text";
import type { Dossier, DossierIndicator, DossierSite } from "../referral/dossier";
import { utc } from "../referral/format";
import { plural } from "../util/values";

/** Sites listed in the body; the attached sites.csv always has all of them. */
export const MAX_SITES_IN_MAIL = 25;

/** The campaign's MISP event, the document the public feed serves. */
export const MISP_ATTACHMENT = "misp-event.json";

/** A mail CERT-Bund got earlier about sites of the campaign, by its campaign report's case tag. */
export type EarlierShare = { caseTag: string; sentAt: string; siteCount: number };

type CertBundDraftContext = {
	dossier: Dossier;
	/** The campaign's public summary, once written. */
	summary?: string;
	/** The sites this mail carries: those CERT-Bund has not got. */
	sites: readonly DossierSite[];
	/** The case tag the mail and its replies carry. */
	caseTag: string;
	/** Earlier mails with sites of this campaign, oldest first; a mail after one is a supplement. */
	earlier: readonly EarlierShare[];
};

/** The TLP 2.0 definitions the markings refer to. */
const TLP_DEFINITIONS = "https://www.first.org/tlp/";

/**
 * The mail that shares a campaign with CERT-Bund, in English. Its parts are
 * marked by TLP 2.0: everything is TLP:GREEN except the tokens the kits
 * published, which are TLP:AMBER; a mail with tokens says so in its subject.
 */
export function certBundDraft(context: CertBundDraftContext): { subject: string; body: string } {
	const { dossier, sites, caseTag } = context;
	const urls = new Set(sites.map((site) => site.url));
	const indicators = dossier.indicators.filter((indicator) => (indicator.links || indicator.kind === "origin_ip") && indicator.sites.some((url) => urls.has(url)));
	const secrets = tokenLines(dossier.indicators.filter((indicator) => indicator.sites.some((url) => urls.has(url))));
	const tlp = secrets.length ? "TLP:AMBER" : "TLP:GREEN";
	const brands = dossier.impersonates.length ? ` impersonating ${dossier.impersonates.slice(0, 3).join(", ")}` : "";
	const subject = !context.earlier.length
		? `[${tlp}] Phishing campaign ${dossier.campaignId}${brands}: ${plural(sites.length, "site", "sites")} [${caseTag}]`
		: `[${tlp}] Update on phishing campaign ${dossier.campaignId}: ${plural(sites.length, "new site", "new sites")} [${caseTag}]`;
	const body = [
		secrets.length
			? `This message contains TLP:GREEN and TLP:AMBER information; each section is marked (TLP 2.0, ${TLP_DEFINITIONS}).`
			: `This message is TLP:GREEN (TLP 2.0, ${TLP_DEFINITIONS}).`,
		"",
		"Hello CERT-Bund team,",
		"",
		...section("TLP:GREEN", "Who we are and why we write", [
			`We are ${serviceIdentity.name} (${serviceIdentity.url}), a free service that takes reports of phishing sites, confirms each site by entering synthetic data only, and reports it to the hosting providers, registrars and CDNs that can take it down. We never enter, retrieve or use real victims' data.`,
			"A German public prosecutor's office told us it has no jurisdiction over phishing campaigns without a victim in its district, but that takedowns are welcome. We therefore share the campaigns we confirm with you. Please use this for warnings, pass it to partner CERTs where the infrastructure is, or help get the sites taken down. Replies to this mail reach us directly.",
			...earlierLines(context),
		]),
		...section("TLP:GREEN", "Campaign", [
			...(context.summary && publishableCampaignText(context.summary) ? [context.summary] : []),
			summaryLine(context),
			`Public campaign page, updated as sites go down: ${publicCampaignUrl(dossier.campaignId)}`,
			`Evidence archive (per site: MHTML capture, screenshots, visit record, RFC 3161-timestamped manifest, our provider correspondence): ${publicEvidenceUrl(dossier.campaignId)}`,
		]),
		...(indicators.length ? section("TLP:GREEN", !context.earlier.length ? "What links the sites" : "What links the new sites to the campaign", indicators.map((indicator) => `- ${describeIndicatorWithoutSecrets(indicator)}`)) : []),
		...section("TLP:GREEN", !context.earlier.length ? "Sites" : "New sites", siteList(sites)),
		...(secrets.length ? section("TLP:AMBER", "Tokens the pages published", [
			"The kits published these credentials in their page code. They grant access to the accounts the entered data is sent to, and identify those accounts for a request by law enforcement or the platform. We have never used these tokens; using them may itself be an offence (Section 202a StGB). Please share them only within your organisation and with partners who need them to act.",
			...secrets,
			"End of TLP:AMBER.",
		]) : []),
		`Attachments (${tlp}): sites.csv (every site of the campaign, with its takedown reports and evidence hashes) and indicators.csv (every indicator with the sites that show it)${secrets.length ? "; they contain the tokens above" : ""}.`,
		`Attachment (TLP:CLEAR): ${MISP_ATTACHMENT}, the campaign as a MISP event, without tokens; our public feed serves the same event.`,
		"",
		...SIGNATURE,
	].join("\n");
	return { subject, body };
}

function section(tlp: string, title: string, lines: readonly string[]): string[] {
	return [`${tlp} | ${title}`, ...lines.flatMap((line, index) => index === 0 || line.startsWith("- ") || /^\d+\. /.test(line) ? [line] : ["", line]), ""];
}

/** The mails this one follows, also those sent under campaigns since merged into this one or split from it. */
function earlierLines(context: CertBundDraftContext): string[] {
	if (!context.earlier.length) return [];
	const mails = context.earlier.map((mail) => `[${mail.caseTag}] of ${utc(mail.sentAt)} (${plural(mail.siteCount, "site", "sites")})`).join(", ");
	return [`This updates our earlier ${context.earlier.length === 1 ? "mail" : "mails"} about this operator's sites, ${mails}, with the sites found since; it lists only the sites you have not received.`];
}

function summaryLine(context: CertBundDraftContext): string {
	const { dossier, sites } = context;
	const seen = sites.map((site) => site.firstSeenAt).sort();
	const when = sites.length === 1
		? `The site was first seen ${utc(seen[0]!)}.`
		: `The ${sites.length} sites were first seen between ${utc(seen[0]!)} and ${utc(seen.at(-1)!)}.`;
	const total = sites.length !== dossier.sites.length ? ` The campaign now has ${plural(dossier.sites.length, "site", "sites")}.` : "";
	const brands = dossier.impersonates.length ? ` They imitate ${dossier.impersonates.join(", ")}.` : "";
	const asks = dossier.requestedFields.length ? ` They ask visitors for: ${dossier.requestedFields.map(fieldLabel).join(", ")}.` : "";
	return `${when}${total}${brands}${asks}`;
}

function siteList(sites: readonly DossierSite[]): string[] {
	const listed = sites.slice(0, MAX_SITES_IN_MAIL).map(siteLineEnglish);
	const rest = sites.length - listed.length;
	return rest > 0 ? [...listed, `… and ${rest} more in the attached sites.csv.`] : listed;
}

/** One line per indicator whose kit published a token, naming the account it opens. */
function tokenLines(indicators: readonly DossierIndicator[]): string[] {
	return indicators.flatMap((indicator) => {
		const secrets = indicatorSecrets(indicator);
		if (!secrets.length) return [];
		const account = indicator.evidence.backendKind === "telegram_bot"
			? `Telegram bot ${indicator.value.replace(/^telegram-bot:/, "")}`
			: `Discord webhook ${indicator.value.replace(/^discord-webhook:/, "")}`;
		return [`- ${account}: ${secrets.map((secret) => `${secret.label} ${secret.value}`).join(", ")}`];
	});
}
