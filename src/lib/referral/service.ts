import { abuseCaseTag } from "../abuse/mail/correlation";
import { OperatorActionError } from "../abuse/approval/drafted_mail";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { draftCampaignMail, ensureCampaignReport, nextRouteKey } from "../campaign/mail";
import { CampaignRepository } from "../campaign/repository";
import { authorityById, type Authority } from "./authorities";
import { MjpRepository } from "./mjp/repository";
import { dossierAttachments } from "./archive";
import { configuredComplainant, type Complainant } from "./complainant";
import { buildReferralDossier, type Dossier, type DossierDependencies } from "./dossier";
import { complaintDraft, preservationNoticeDraft, supplementDraft } from "./drafts";
import {
	authorityIdOf,
	authorityRegistryKey,
	isAuthorityRoute,
	isPreservationRoute,
	isSiteReported,
	preservationRegistryKey,
	LIVE_STATUSES,
	referralMailKind,
	reportedMembers,
	SENT_STATUSES,
	type ReferralMailKind,
} from "./routes";

export class ReferralError extends OperatorActionError {
	constructor(message: string) {
		super(message);
		this.name = "ReferralError";
	}
}

export type ReferralDependencies = {
	dossier?: DossierDependencies;
	complainant?: () => Complainant;
};

async function currentCampaign(campaignId: bigint): Promise<bigint> {
	const current = await CampaignRepository.currentCampaignId(campaignId);
	if (current === undefined) throw new ReferralError(`Campaign ${campaignId.toString()} does not exist.`);
	return current;
}

function requireAuthority(authorityId: string): Authority {
	const authority = authorityById(authorityId);
	if (!authority) throw new ReferralError(`Unknown authority ${authorityId}.`);
	return authority;
}

async function referralRoutes(reportId: bigint): Promise<AbuseProviderRoute[]> {
	return (await AbuseRepository.listRoutes(reportId)).filter((route) => isAuthorityRoute(route) || isPreservationRoute(route));
}

/** Store one referral mail as a route of the campaign report that waits for approval. */
function draftRoute(params: Omit<Parameters<typeof draftCampaignMail>[0], "snapshot"> & { kind: ReferralMailKind }): Promise<AbuseProviderRoute> {
	const { kind, ...mail } = params;
	return draftCampaignMail({ ...mail, snapshot: { referralMailKind: kind } });
}

/** Draft the criminal complaint of a campaign to one authority. */
export async function prepareComplaint(campaignId: bigint, authorityId: string, dependencies: ReferralDependencies = {}): Promise<AbuseProviderRoute> {
	const authority = requireAuthority(authorityId);
	if (!authority.email) throw new ReferralError(`${authority.name} accepts referrals via Mein Justizpostfach (MJP), not e-mail.`);
	const complainant = (dependencies.complainant ?? configuredComplainant)();
	const current = await currentCampaign(campaignId);
	const dossier = await buildReferralDossier(current, dependencies.dossier);
	if (!dossier.sites.length) throw new ReferralError("The campaign has no sites.");
	const { reportId, targetId } = await ensureCampaignReport(current);
	const routes = await referralRoutes(reportId);
	if (routes.some((route) => authorityIdOf(route) === authority.id && referralMailKind(route) === "complaint" && LIVE_STATUSES.has(route.status))) {
		throw new ReferralError(`A complaint to ${authority.name} is already drafted or sent; send new sites as a supplement.`);
	}
	const draft = complaintDraft({ dossier, complainant, authority, caseTag: abuseCaseTag(reportId) });
	return draftRoute({
		reportId,
		targetId,
		routeKey: nextRouteKey(routes, authorityRegistryKey(authority.id)),
		registryKey: authorityRegistryKey(authority.id),
		recipient: authority.email,
		recipientLabel: authority.name,
		kind: "complaint",
		draft,
		memberKeys: dossier.sites.map((site) => site.key),
		provenance: { source: "authority_registry", authorityId: authority.id, authoritySource: authority.source },
		attachments: dossierAttachments(dossier),
	});
}

/** The authority's file number for this campaign, newest first. */
function caseReferenceFor(routes: readonly AbuseProviderRoute[], authorityId: string): string | undefined {
	return routes
		.filter((route) => authorityIdOf(route) === authorityId && route.caseReference)
		.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]?.caseReference ?? undefined;
}

/** Sites of the campaign that are not among the `reported` members (`reportedMembers`). */
export function unreportedSites(dossier: Dossier, reported: ReadonlySet<string>) {
	return dossier.sites.filter((site) => !isSiteReported(site, reported));
}

/** Draft a supplement with the sites the authority has not received yet. */
export async function prepareSupplement(campaignId: bigint, authorityId: string, dependencies: ReferralDependencies = {}): Promise<AbuseProviderRoute> {
	const authority = requireAuthority(authorityId);
	if (!authority.email) throw new ReferralError(`${authority.name} accepts referrals via Mein Justizpostfach (MJP), not e-mail.`);
	const complainant = (dependencies.complainant ?? configuredComplainant)();
	const current = await currentCampaign(campaignId);
	const { reportId, targetId } = await ensureCampaignReport(current);
	const routes = await referralRoutes(reportId);
	const complaint = routes.find((route) => authorityIdOf(route) === authority.id && referralMailKind(route) === "complaint" && SENT_STATUSES.has(route.status));
	if (!complaint) throw new ReferralError(`No complaint to ${authority.name} was sent yet.`);
	if (routes.some((route) => authorityIdOf(route) === authority.id && route.status === "awaiting_approval")) {
		throw new ReferralError(`A mail to ${authority.name} still waits for approval; approve or discard it first.`);
	}
	const dossier = await buildReferralDossier(current, dependencies.dossier);
	const newSites = unreportedSites(dossier, await reportedMembers(authorityRegistryKey(authority.id)));
	if (!newSites.length) throw new ReferralError(`${authority.name} has received every site of this campaign.`);
	const caseReference = caseReferenceFor(routes, authority.id);
	const draft = supplementDraft({
		dossier,
		complainant,
		authority,
		caseTag: abuseCaseTag(reportId),
		newSites,
		...(caseReference ? { caseReference } : {}),
		complaintSentAt: (typeof complaint.resolutionSnapshot.approvedAt === "string" ? complaint.resolutionSnapshot.approvedAt : complaint.updatedAt.toISOString()),
	});
	return draftRoute({
		reportId,
		targetId,
		routeKey: nextRouteKey(routes, authorityRegistryKey(authority.id)),
		registryKey: authorityRegistryKey(authority.id),
		recipient: authority.email,
		recipientLabel: authority.name,
		kind: "supplement",
		draft,
		memberKeys: newSites.map((site) => site.key),
		provenance: { source: "authority_registry", authorityId: authority.id, authoritySource: authority.source },
		attachments: dossierAttachments(dossier),
	});
}

/**
 * Once an authority has given the case a file number, draft one preservation
 * notice per provider mailbox the campaign's sites were reported to. A
 * provider reached only through a web form has no mailbox to answer; its
 * lead is in the dossier for the authority instead.
 */
export async function preparePreservationNotices(campaignId: bigint, dependencies: ReferralDependencies = {}): Promise<AbuseProviderRoute[]> {
	const complainant = (dependencies.complainant ?? configuredComplainant)();
	const current = await currentCampaign(campaignId);
	const { reportId, targetId } = await ensureCampaignReport(current);
	const [routes, mjpSubs] = await Promise.all([referralRoutes(reportId), MjpRepository.listSubmissionsForCampaign(current)]);
	const refCandidates: Array<{ authorityId: string; caseReference: string; updatedAt: number }> = [
		...routes
			.filter((route) => isAuthorityRoute(route) && Boolean(route.caseReference) && Boolean(authorityIdOf(route)))
			.map((route) => ({ authorityId: authorityIdOf(route)!, caseReference: route.caseReference!, updatedAt: route.updatedAt.getTime() })),
		...mjpSubs
			.filter((sub) => Boolean(sub.caseReference))
			.map((sub) => ({ authorityId: sub.authorityId, caseReference: sub.caseReference!, updatedAt: sub.updatedAt.getTime() })),
	].sort((a, b) => b.updatedAt - a.updatedAt);
	const withReference = refCandidates[0];
	if (!withReference?.caseReference) throw new ReferralError("No authority has given this campaign a file number yet.");
	const authority = requireAuthority(withReference.authorityId);
	const dossier = await buildReferralDossier(current, dependencies.dossier);
	const byRecipient = new Map<string, { label: string; sites: typeof dossier.sites }>();
	for (const site of dossier.sites) {
		for (const report of site.reports) {
			if (report.channel !== "email" || !report.contact || !report.reportedAt) continue;
			const recipient = report.contact.toLowerCase();
			const entry = byRecipient.get(recipient) ?? { label: report.provider, sites: [] };
			if (!entry.sites.includes(site)) entry.sites.push(site);
			byRecipient.set(recipient, entry);
		}
	}
	const drafted: AbuseProviderRoute[] = [];
	for (const [recipient, { label, sites }] of byRecipient) {
		const registryKey = preservationRegistryKey(recipient);
		if (routes.some((route) => route.providerRegistryKey === registryKey && LIVE_STATUSES.has(route.status))) continue;
		const draft = preservationNoticeDraft({ recipient, recipientLabel: label, authority, caseReference: withReference.caseReference, sites, complainant, caseTag: abuseCaseTag(reportId) });
		drafted.push(await draftRoute({
			reportId,
			targetId,
			routeKey: nextRouteKey(routes, registryKey),
			registryKey,
			recipient,
			recipientLabel: label,
			kind: "preservation_notice",
			draft,
			memberKeys: sites.map((site) => site.key),
			provenance: { source: "campaign_takedown_reports", authorityId: authority.id, caseReference: withReference.caseReference },
			attachments: [],
		}));
	}
	if (!drafted.length) throw new ReferralError("Every provider mailbox of this campaign already has a preservation notice, or none was reported by mail.");
	return drafted;
}

/** Set an authority's file number by hand, e.g. from a letter that came by post. */
export async function setReferralCaseReference(routeId: bigint, caseReference: string | null): Promise<void> {
	const route = await AbuseRepository.getRoute(routeId);
	if (!route || !isAuthorityRoute(route)) throw new ReferralError("Only a mail to an authority has a file number.");
	if (caseReference !== null && !/^[\p{L}\p{N} ./()-]{3,60}$/u.test(caseReference.trim())) throw new ReferralError("A file number has 3 to 60 letters, digits, spaces and . / ( ) -.");
	await AbuseRepository.setCaseReference(route.id, caseReference, "operator");
}
