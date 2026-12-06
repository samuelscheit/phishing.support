import { AbuseRepository } from "../abuse/repository";
import { approvalDraftOf } from "../abuse/persistence/approvals";
import { CampaignRepository } from "../campaign/repository";
import {
	AUTHORITIES,
	authorityById,
	germanInfrastructureFromDossier,
	suggestGermanAuthorities,
	type AuthorityChannel,
	type GermanStateCode,
	type MjpSafeSearchQuery,
	type SuggestedAuthority,
} from "./authorities";
import { buildDossier, type Dossier } from "./dossier";
import type { InfrastructureNode } from "./infrastructure";
import { MjpRepository, toSubmissionView, type MjpSessionPublicView, type MjpSubmissionView } from "./mjp/repository";
import { describeIndicatorEnglish } from "./archive_text";
import { authorityIdOf, authorityRegistryKey, isAuthorityRoute, referralMailKind, reportedMemberKeys, reportedMembers } from "./routes";
import { unreportedSites } from "./service";
import { brandMailKind } from "../brand_report/routes";
import { campaignBrandsView, type CampaignBrandsView } from "../brand_report/overview";
import { certBundSharingView, sharingMailKind } from "../sharing/certbund";

export type ReferralMailView = {
	routeId: string;
	kind: string;
	recipient: string;
	recipientLabel: string;
	authorityId?: string;
	status: string;
	caseReference?: string;
	subject?: string;
	body?: string;
	siteCount: number;
	createdAt: string;
	updatedAt: string;
	approvedAt?: string;
	attachments: Array<{ id: string; name: string }>;
	messages: Array<{ id: string; direction: string; kind: string; status: string; from?: string; subject?: string; text?: string; classification?: string; occurredAt: string }>;
	/** File numbers the latest authority reply named when it named several; the operator chooses. */
	caseReferenceCandidates: string[];
};

export type CampaignOverview = {
	campaignId: string;
	/** Human-readable campaign title when generated. */
	title?: string;
	/** The referral report, when one was opened; its attachments are served under it. */
	reportId?: string;
	mergedInto?: string;
	dossier: Dossier;
	indicators: Array<{ kind: string; value: string; links: boolean; siteCount: number; description: string }>;
	mails: ReferralMailView[];
	authorities: Array<{
		id: string;
		name: string;
		email: string;
		land: GermanStateCode;
		landName: string;
		kind: "prosecutor" | "police";
		channel: AuthorityChannel;
		supportsEmail: boolean;
		mjpSearchQuery: MjpSafeSearchQuery;
		scope: string;
		source: string;
		hasComplaint: boolean;
		hasDraftAwaitingApproval: boolean;
		unreportedSiteCount: number;
		caseReference?: string;
	}>;
	/** Who the campaign can be shared with; empty for a merged campaign, whose sites now live in the one it merged into. */
	sharing: Array<{ id: string; name: string; email: string; source: string; hasSent: boolean; hasDraftAwaitingApproval: boolean; unsharedSiteCount: number; lastSentAt?: string; automaticBecause: string[] }>;
	canPreparePreservation: boolean;
	/** Whether any detected infrastructure sits in Germany (DE). */
	hasGermanInfrastructure: boolean;
	germanInfrastructure: InfrastructureNode[];
	suggestedAuthorities: SuggestedAuthority[];
	/** Sanitized MJP session state (never includes raw cookies). */
	mjpSession: MjpSessionPublicView;
	/** Mein Justizpostfach filings (queued, sent, manual, or failed) for this campaign. */
	mjpSubmissions: MjpSubmissionView[];
	/** The brands the campaign imitates, with their mails, and those the directory has no channel for. */
	brandOwners: CampaignBrandsView;
};

/** Everything the campaign page shows, as plain JSON-safe values. */
export async function getCampaignOverview(campaignId: bigint): Promise<CampaignOverview | undefined> {
	const campaign = await CampaignRepository.getCampaign(campaignId);
	if (!campaign) return undefined;
	const dossier = await buildDossier(campaignId);
	const report = await AbuseRepository.getCampaignReport(campaignId);
	// Every route of the campaign report is a mail about the campaign: referrals, brand reports and sharing alike.
	const routes = report ? (await AbuseRepository.listRoutes(report.id)).filter((route) => approvalDraftOf(route)) : [];
	const messages = report ? await AbuseRepository.listMailForReport(report.id) : [];
	const events = report ? await AbuseRepository.listEvents(report.id) : [];
	const mails: ReferralMailView[] = [];
	for (const route of routes) {
		const draft = approvalDraftOf(route);
		const lastReply = events.filter((event) => event.routeId === route.id && event.eventType === "referral.reply_received").at(-1);
		const candidates = Array.isArray(lastReply?.data.caseReferenceCandidates) ? lastReply.data.caseReferenceCandidates.filter((value): value is string => typeof value === "string") : [];
		const attachments = await AbuseRepository.listRouteArtifacts(route.id, ["referral_attachment"]);
		mails.push({
			routeId: route.id.toString(),
			kind: referralMailKind(route) ?? brandMailKind(route) ?? sharingMailKind(route) ?? "mail",
			recipient: route.verifiedEmail ?? "",
			recipientLabel: route.providerDisplayName,
			...(authorityIdOf(route) ? { authorityId: authorityIdOf(route) } : {}),
			status: route.status,
			...(route.caseReference ? { caseReference: route.caseReference } : {}),
			...(draft ? { subject: draft.subject, body: draft.body } : {}),
			siteCount: reportedMemberKeys(route).length,
			createdAt: route.createdAt.toISOString(),
			updatedAt: route.updatedAt.toISOString(),
			...(typeof route.resolutionSnapshot.approvedAt === "string" ? { approvedAt: route.resolutionSnapshot.approvedAt } : {}),
			attachments: attachments.map((artifact) => ({ id: artifact.id.toString(), name: artifact.name })),
			messages: messages.filter((message) => message.routeId === route.id).map((message) => ({
				id: message.id.toString(),
				direction: message.direction,
				kind: message.kind,
				status: message.status,
				...(message.fromAddress ? { from: message.fromAddress } : {}),
				...(message.subject ? { subject: message.subject } : {}),
				...(message.direction === "inbound" && message.textBody ? { text: message.textBody.slice(0, 20_000) } : {}),
				...(message.classification ? { classification: message.classification } : {}),
				occurredAt: message.occurredAt.toISOString(),
			})),
			caseReferenceCandidates: route.caseReference ? [] : candidates,
		});
	}
	const indicators = dossier.indicators.map((indicator) => ({
		kind: indicator.kind,
		value: indicator.value,
		links: indicator.links,
		siteCount: indicator.sites.length,
		description: describeIndicatorEnglish(indicator),
	}));
	const [mjpSession, mjpRows] = await Promise.all([
		MjpRepository.getSessionPublic(),
		MjpRepository.listSubmissionsForCampaign(campaignId),
	]);
	const mjpSubmissions = mjpRows.map(toSubmissionView);
	const authorities = await Promise.all(AUTHORITIES.map(async (authority) => {
		const own = routes.filter((route) => authorityIdOf(route) === authority.id);
		const ownMjp = mjpRows.filter((sub) => sub.authorityId === authority.id);
		const caseReference = own.find((route) => route.caseReference)?.caseReference
			?? ownMjp.find((sub) => sub.caseReference)?.caseReference
			?? undefined;
		const reportedViaMail = await reportedMembers(authorityRegistryKey(authority.id));
		const reportedViaMjp = new Set(ownMjp.filter((sub) => sub.status === "sent").flatMap((sub) => sub.memberKeys ?? []));
		const reportedAll = new Set([...reportedViaMail, ...reportedViaMjp]);
		return {
			id: authority.id,
			name: authority.name,
			email: authority.email,
			land: authority.land,
			landName: authority.landName,
			kind: authority.kind,
			channel: authority.channel,
			supportsEmail: Boolean(authority.supportsEmail),
			mjpSearchQuery: authority.mjpSearchQuery,
			scope: authority.scope,
			source: authority.source,
			hasComplaint: own.some((route) => referralMailKind(route) === "complaint" && !["discarded"].includes(route.status))
				|| ownMjp.some((sub) => sub.kind === "complaint" && sub.status !== "failed"),
			hasDraftAwaitingApproval: own.some((route) => route.status === "awaiting_approval"),
			unreportedSiteCount: unreportedSites(dossier, reportedAll).length,
			...(caseReference ? { caseReference } : {}),
		};
	}));
	const sharing = campaign.mergedInto ? [] : [await certBundSharingView(campaign.id, dossier)];
	const germanInfra = germanInfrastructureFromDossier(dossier);
	const suggestionInput = [...germanInfra, ...dossier.infrastructure];
	return {
		campaignId: campaign.id.toString(),
		...(campaign.title ? { title: campaign.title } : {}),
		...(report ? { reportId: report.id.toString() } : {}),
		...(campaign.mergedInto ? { mergedInto: campaign.mergedInto.toString() } : {}),
		dossier,
		indicators,
		mails: mails.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
		authorities,
		sharing,
		canPreparePreservation:
			routes.some((route) => isAuthorityRoute(route) && Boolean(route.caseReference) && Boolean(authorityById(authorityIdOf(route) ?? "")))
			|| mjpRows.some((sub) => Boolean(sub.caseReference) && Boolean(authorityById(sub.authorityId))),
		hasGermanInfrastructure: germanInfra.length > 0,
		germanInfrastructure: germanInfra,
		suggestedAuthorities: suggestGermanAuthorities(suggestionInput),
		mjpSession,
		mjpSubmissions,
		brandOwners: await campaignBrandsView(dossier),
	};
}
