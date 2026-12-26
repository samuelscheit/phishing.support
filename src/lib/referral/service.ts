import { confirmedMjpFiling } from "./mjp/history";
import { abuseCaseTag } from "../abuse/mail/correlation";
import { getDb } from "../db";
import { assertFilingSelection, filingCoverage, planFiling, ReferralError, type CaseReferenceSource } from "./filing";
export { ReferralError, unreportedSites } from "./filing";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { draftCampaignMail, ensureCampaignReport, nextRouteKey } from "../campaign/mail";
import { CampaignRepository } from "../campaign/repository";
import { authorityById, type Authority } from "./authorities";
import type { ApprovedFiling } from "./mjp/schema";
import { MjpRepository } from "./mjp/repository";
import { dossierAttachments } from "./archive";
import { configuredComplainant, type Complainant } from "./complainant";
import { buildReferralDossier, type DossierDependencies } from "./dossier";
import { complaintDraft, preservationNoticeDraft, supplementDraft } from "./drafts";
import {
	authorityIdOf,
	authorityRegistryKey,
	isAuthorityRoute,
	isPreservationRoute,
	preservationRegistryKey,
	LIVE_STATUSES,
} from "./routes";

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
function draftRoute(params: Omit<Parameters<typeof draftCampaignMail>[0], "snapshot" | "memberKeys"> & (
	| { kind: "complaint" | "supplement"; filingSites: ApprovedFiling["sites"]; parentFiling?: string; caseReference?: string | null; caseReferenceSource?: CaseReferenceSource }
	| { kind: "preservation_notice"; memberKeys: string[] }
)): Promise<AbuseProviderRoute> {
	if (params.kind === "preservation_notice") return draftCampaignMail({ ...params, snapshot: { referralMailKind: params.kind } });
	const { kind, filingSites, parentFiling, caseReference, caseReferenceSource, ...mail } = params;
	const { siteCount, memberKeys } = filingCoverage(filingSites);
	return draftCampaignMail({
		...mail,
		memberKeys,
		snapshot: {
			referralMailKind: kind,
			filingSites,
			parentFiling,
			siteCount,
			...(caseReferenceSource ? { caseReferenceSource, inheritedCaseReference: caseReference ?? null } : {}),
		},
	});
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
	const { selection } = planFiling(await getDb(), current, authority, "complaint", dossier.sites);
	const draft = complaintDraft({ dossier, complainant, authority, caseTag: abuseCaseTag(reportId) });
	return draftRoute({
		reportId,
		targetId,
		routeKey: nextRouteKey(routes, authorityRegistryKey(authority.id)),
		registryKey: authorityRegistryKey(authority.id),
		recipient: authority.email,
		recipientLabel: authority.name,
		kind: "complaint",
		beforeStore: (tx) => assertFilingSelection(tx, { campaignId: current, authorityId, kind: "complaint", sites: selection }),
		draft,
		filingSites: selection,
		provenance: { source: "authority_registry", authorityId: authority.id, authoritySource: authority.source },
		attachments: dossierAttachments(dossier),
	});
}

/** Draft a supplement with the sites the authority has not received yet. */
export async function prepareSupplement(campaignId: bigint, authorityId: string, dependencies: ReferralDependencies = {}): Promise<AbuseProviderRoute> {
	const authority = requireAuthority(authorityId);
	if (!authority.email) throw new ReferralError(`${authority.name} accepts referrals via Mein Justizpostfach (MJP), not e-mail.`);
	const complainant = (dependencies.complainant ?? configuredComplainant)();
	const current = await currentCampaign(campaignId);
	const { reportId, targetId } = await ensureCampaignReport(current);
	const routes = await referralRoutes(reportId);
	const dossier = await buildReferralDossier(current, dependencies.dossier);
	const { newSites, selection, parentFiling, caseReference, complaintSentAt } = planFiling(await getDb(), current, authority, "supplement", dossier.sites);
	const draft = supplementDraft({
		dossier,
		complainant,
		authority,
		caseTag: abuseCaseTag(reportId),
		newSites,
		...(caseReference ? { caseReference } : {}),
		complaintSentAt,
	});
	return draftRoute({
		reportId,
		targetId,
		routeKey: nextRouteKey(routes, authorityRegistryKey(authority.id)),
		registryKey: authorityRegistryKey(authority.id),
		recipient: authority.email,
		recipientLabel: authority.name,
		kind: "supplement",
		beforeStore: (tx) => assertFilingSelection(tx, {
			campaignId: current,
			authorityId,
			kind: "supplement",
			sites: selection,
			parentFiling,
			caseReference: caseReference ?? null,
			caseReferenceSource: "inherited",
		}),
		parentFiling,
		caseReference: caseReference ?? null,
		caseReferenceSource: "inherited",
		draft,
		filingSites: selection,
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
			.filter((sub) => confirmedMjpFiling(sub) && Boolean(sub.caseReference))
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
