import { OperatorActionError } from "../abuse/approval/drafted_mail";
import { NATIONAL_CERTS } from "../abuse/escalation/recipients";
import { abuseCaseTag } from "../abuse/mail/correlation";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { draftCampaignMail, ensureCampaignReport, nextRouteKey } from "../campaign/mail";
import { campaignMispEvent, mispEventDocument } from "../campaign/misp";
import { loadPublicCampaign } from "../campaign/public_view";
import { CampaignRepository } from "../campaign/repository";
import { operatorServerRoles } from "../campaign/schema";
import { dossierAttachments } from "../referral/archive";
import { buildDossier, type Dossier, type DossierDependencies, type DossierSite } from "../referral/dossier";
import { isSiteReported, mailsCarrying, reportedMemberKeys, reportedMembers, reports, siteMemberKeys } from "../referral/routes";
import { DAY_MS } from "../util/date_time";
import { certBundDraft, MISP_ATTACHMENT, type EarlierShare } from "./certbund_draft";

/**
 * Sharing confirmed campaigns with CERT-Bund (BSI), the national CERT that
 * welcomed takedowns where a prosecutor had no jurisdiction
 * (docs/design/sharing-feeds.md 3.5). Every mail is a route of the campaign
 * report (`campaign/mail`) drafted for the operator's approval, never sent on
 * its own. What CERT-Bund got is counted by campaign member across every
 * campaign report (`reportedMembers`), as for brand and referral mails, so
 * merges and splits never send a site twice. Campaigns that matter most are
 * drafted automatically when `CERT_BUND_SHARING_ENABLED` is `true`; any
 * campaign by the button on its operator page.
 */

const CERT_BUND = NATIONAL_CERTS.DE!;
const REGISTRY_KEY = "share:certbund";

/** A campaign is drafted automatically from this many sites on. */
const CERT_BUND_MIN_SITES = 3;
/** Automatic supplements go at most this often; the operator's button is not held back. */
export const CERT_BUND_SUPPLEMENT_INTERVAL_MS = 7 * DAY_MS;
/** Linking comes in bursts; the draft waits until the campaign has settled and been described. */
const SHARE_AFTER_MS = 15 * 60_000;

export type SharingMailKind = "sharing_report" | "sharing_supplement";

export function sharingMailKind(route: Pick<AbuseProviderRoute, "resolutionSnapshot">): SharingMailKind | undefined {
	const kind = route.resolutionSnapshot?.sharingMailKind;
	return kind === "sharing_report" || kind === "sharing_supplement" ? kind : undefined;
}

function certBundSharingEnabled(): boolean {
	return process.env.CERT_BUND_SHARING_ENABLED === "true";
}

/**
 * Why the campaign is worth CERT-Bund's attention on its own, or nothing:
 * enough sites to be an operation, a backend that receives the victims'
 * data, or a German page or German hosting.
 */
async function certBundRelevance(dossier: Dossier): Promise<string[]> {
	const facts = await CampaignRepository.listSiteFacts(dossier.sites.map((site) => ({ submissionId: BigInt(site.submissionId), reportId: BigInt(site.reportId) })));
	return [
		dossier.sites.length >= CERT_BUND_MIN_SITES && `${dossier.sites.length} sites`,
		dossier.indicators.some((indicator) => indicator.kind === "operator_server" && operatorServerRoles(indicator.evidence).includes("receives_data")) && "a backend receives the entered data",
		facts.some((fact) => fact.language === "de") && "German-language pages",
		dossier.indicators.some((indicator) => indicator.kind === "origin_ip" && String(indicator.evidence.country ?? "").toUpperCase() === "DE") && "hosted in Germany",
	].filter((reason): reason is string => Boolean(reason));
}

const sentAt = (route: AbuseProviderRoute) => typeof route.resolutionSnapshot.approvedAt === "string" ? route.resolutionSnapshot.approvedAt : route.createdAt.toISOString();

/** What CERT-Bund has of a campaign, and what a mail now would carry. */
type CertBundState = {
	campaignId: bigint;
	dossier: Dossier;
	summary?: string;
	/** Sites no mail to CERT-Bund carried, on any campaign report. */
	unshared: DossierSite[];
	/** Mails to CERT-Bund that carried sites of this campaign, oldest first; a draft waiting for approval included. */
	earlier: AbuseProviderRoute[];
};

async function certBundState(campaignId: bigint, dossier?: Dossier, dependencies: DossierDependencies = {}): Promise<CertBundState> {
	const current = await CampaignRepository.currentCampaignId(campaignId);
	if (current === undefined) throw new OperatorActionError(`Campaign ${campaignId.toString()} does not exist.`);
	const [built, campaign, routes] = await Promise.all([
		dossier ?? buildDossier(current, dependencies),
		CampaignRepository.getCampaign(current),
		AbuseRepository.listCampaignRoutesByRegistryKey(REGISTRY_KEY),
	]);
	const shared = await reportedMembers(REGISTRY_KEY, routes);
	return {
		campaignId: current,
		dossier: built,
		...(campaign?.summary ? { summary: campaign.summary } : {}),
		unshared: built.sites.filter((site) => !isSiteReported(site, shared)),
		earlier: mailsCarrying(routes, new Set(built.sites.flatMap(siteMemberKeys))),
	};
}

const awaiting = (state: CertBundState) => state.earlier.some((route) => route.status === "awaiting_approval");
const sent = (state: CertBundState) => state.earlier.filter((route) => route.status !== "awaiting_approval");

/** The mails CERT-Bund got about the campaign, one per campaign report, by its case tag. */
function earlierShares(routes: readonly AbuseProviderRoute[]): EarlierShare[] {
	const byReport = new Map<bigint, AbuseProviderRoute[]>();
	for (const route of routes) byReport.set(route.reportId, [...byReport.get(route.reportId) ?? [], route]);
	return [...byReport].map(([reportId, mails]) => ({
		caseTag: abuseCaseTag(reportId),
		sentAt: sentAt(mails[0]!),
		siteCount: new Set(mails.flatMap(reportedMemberKeys)).size,
	}));
}

/** The campaign's two tables, and its MISP event as the public feed serves it (TLP:CLEAR, no tokens). */
async function certBundAttachments(campaignId: bigint, dossier: Dossier) {
	const source = await loadPublicCampaign(campaignId);
	return [
		...dossierAttachments(dossier),
		...(source ? [{ name: MISP_ATTACHMENT, mimeType: "application/json", content: Buffer.from(mispEventDocument(campaignMispEvent(source)), "utf8") }] : []),
	];
}

/**
 * Draft CERT-Bund's next mail about the campaign: the first one, or a
 * supplement with the sites it has not got, citing the earlier mails. At
 * most one waits for approval.
 */
async function draftFromState(state: CertBundState): Promise<AbuseProviderRoute> {
	if (!state.dossier.sites.length) throw new OperatorActionError("The campaign has no sites.");
	if (awaiting(state)) throw new OperatorActionError(`A mail to ${CERT_BUND.name} about this campaign still waits for approval; approve or discard it first.`);
	if (!state.unshared.length) throw new OperatorActionError(`${CERT_BUND.name} has received every site of this campaign.`);
	const { reportId, targetId } = await ensureCampaignReport(state.campaignId);
	const earlier = earlierShares(sent(state));
	const kind: SharingMailKind = earlier.length ? "sharing_supplement" : "sharing_report";
	return draftCampaignMail({
		reportId,
		targetId,
		routeKey: nextRouteKey(await AbuseRepository.listRoutes(reportId), REGISTRY_KEY),
		registryKey: REGISTRY_KEY,
		recipient: CERT_BUND.email,
		recipientLabel: CERT_BUND.name,
		draft: certBundDraft({ dossier: state.dossier, ...(state.summary ? { summary: state.summary } : {}), sites: state.unshared, caseTag: abuseCaseTag(reportId), earlier }),
		memberKeys: state.unshared.map((site) => site.key),
		provenance: { source: "campaign_sharing", recipient: "certbund", recipientSource: CERT_BUND.source },
		snapshot: { sharingMailKind: kind },
		attachments: await certBundAttachments(state.campaignId, state.dossier),
	});
}

/** The operator's button: draft the mail now, whatever the threshold and the week. */
export async function draftCertBundMail(campaignId: bigint, dependencies: DossierDependencies = {}): Promise<AbuseProviderRoute> {
	return draftFromState(await certBundState(campaignId, undefined, dependencies));
}

/** The CERT-Bund card of the operator's campaign page. */
export async function certBundSharingView(campaignId: bigint, dossier: Dossier) {
	const state = await certBundState(campaignId, dossier);
	const last = sent(state).at(-1);
	return {
		id: "certbund",
		name: CERT_BUND.name,
		email: CERT_BUND.email,
		source: CERT_BUND.source,
		hasSent: Boolean(last),
		hasDraftAwaitingApproval: awaiting(state),
		unsharedSiteCount: state.unshared.length,
		...(last ? { lastSentAt: sentAt(last) } : {}),
		automaticBecause: await certBundRelevance(dossier),
	};
}

export type CertBundAutoOutcome =
	| { action: "disabled" | "below_threshold" | "awaiting_approval" | "nothing_new" | "no_campaign" }
	| { action: "too_soon"; retryAt: string }
	| { action: "drafted"; route: AbuseProviderRoute; reasons: string[] };

function shareJobKey(campaignId: bigint): string {
	return `campaign-share:${campaignId.toString()}`;
}

/** Queue the automatic check of a campaign after linking changed it, when sharing is on. */
export async function queueCampaignSharing(campaignId: bigint, now = new Date()): Promise<void> {
	if (!certBundSharingEnabled()) return;
	await AbuseRepository.enqueueJob({
		jobType: "share_campaign",
		payload: { campaignId: campaignId.toString() },
		dedupeKey: shareJobKey(campaignId),
		nextAttemptAt: new Date(now.getTime() + SHARE_AFTER_MS),
	});
}

/**
 * Draft the campaign's next CERT-Bund mail if it meets the threshold, no
 * mail waits for approval, and the last one is a week old. A supplement
 * held back by the week is checked again when the week is over.
 */
export async function shareCampaignAutomatically(campaignId: bigint, options: { jobId?: bigint; now?: Date; dossier?: DossierDependencies } = {}): Promise<CertBundAutoOutcome> {
	if (!certBundSharingEnabled()) return { action: "disabled" };
	if (await CampaignRepository.currentCampaignId(campaignId) === undefined) return { action: "no_campaign" };
	const state = await certBundState(campaignId, undefined, options.dossier);
	if (!state.dossier.sites.length) return { action: "no_campaign" };
	const reasons = await certBundRelevance(state.dossier);
	if (!reasons.length) return { action: "below_threshold" };
	if (awaiting(state)) return { action: "awaiting_approval" };
	if (!state.unshared.length) return { action: "nothing_new" };
	const now = options.now ?? new Date();
	const last = state.earlier.at(-1);
	if (last && now.getTime() - last.createdAt.getTime() < CERT_BUND_SUPPLEMENT_INTERVAL_MS) {
		const retryAt = new Date(last.createdAt.getTime() + CERT_BUND_SUPPLEMENT_INTERVAL_MS);
		await AbuseRepository.enqueueJob({
			jobType: "share_campaign",
			payload: { campaignId: state.campaignId.toString() },
			dedupeKey: shareJobKey(state.campaignId),
			nextAttemptAt: retryAt,
			...(options.jobId === undefined ? {} : { successorOf: options.jobId }),
		});
		return { action: "too_soon", retryAt: retryAt.toISOString() };
	}
	return { action: "drafted", route: await draftFromState(state), reasons };
}

/**
 * The first mail that gave `email` the site of this site report, when that
 * mailbox is CERT-Bund's and the mail went out: a per-site mail to CERT-Bund
 * cites it by its case tag instead of repeating it.
 */
export async function sharedSiteMail(email: string, siteReportId: bigint): Promise<{ caseTag: string; sentAt: string } | undefined> {
	if (email.toLowerCase() !== CERT_BUND.email) return undefined;
	const suffix = `:${siteReportId.toString()}`;
	const route = (await AbuseRepository.listCampaignRoutesByRegistryKey(REGISTRY_KEY))
		.find((candidate) => reports(candidate) && candidate.status !== "awaiting_approval" && reportedMemberKeys(candidate).some((key) => key.endsWith(suffix)));
	return route ? { caseTag: abuseCaseTag(route.reportId), sentAt: sentAt(route) } : undefined;
}
