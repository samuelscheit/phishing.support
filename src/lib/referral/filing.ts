import { confirmedMjpFiling } from "./mjp/history";
import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { OperatorActionError } from "../abuse/approval/operator_error";
import { abuseProviderRoutes, abuseReports, jobs } from "../abuse/schema";
import { getDb, type DbExecutor } from "../db";
import { groupMembersBySite, memberKey } from "../campaign/members";
import { CampaignRepository } from "../campaign/repository";
import { AUTHORITIES, authorityById, type Authority } from "./authorities";
import type { Dossier, DossierSite } from "./dossier";
import { stillInCampaign } from "./membership";
import { mjpSubmissions, type ApprovedFiling, type MjpSubmissionKind } from "./mjp/schema";
import { authorityIdOf, authorityRegistryKey, referralMailKind, reportedMemberKeys, reports, siteMemberKeys } from "./routes";

export class ReferralError extends OperatorActionError {
	constructor(message: string) {
		super(message);
		this.name = "ReferralError";
	}
}

export type CaseReferenceSource = "inherited" | "override";

type Site = Pick<DossierSite, "key" | "memberKeys">;
type FilingId = { channel: "email" | "mjp"; id: bigint };
type Filing = {
	key: string;
	parentFiling?: string;
	authorityId: string;
	campaignId: bigint;
	kind: MjpSubmissionKind;
	memberKeys: string[];
	phase: "draft" | "pending" | "filed";
	caseReference: string | null;
	updatedAt: Date;
	filedAt?: string;
};

function reportTokenOfMemberKey(key: string): string | undefined {
	const sep = key.indexOf(":");
	if (sep <= 0 || sep === key.length - 1 || key.indexOf(":", sep + 1) !== -1) return undefined;
	const submissionId = key.slice(0, sep);
	const reportId = key.slice(sep + 1);
	if (!/^\d+$/.test(submissionId) || !/^\d+$/.test(reportId)) return undefined;
	return `report:${reportId}`;
}

function observationTokens(keys: Iterable<string>): Set<string> {
	const tokens = new Set<string>();
	for (const key of keys) {
		tokens.add(key);
		const reportToken = reportTokenOfMemberKey(key);
		if (reportToken) tokens.add(reportToken);
	}
	return tokens;
}

function keyMatchesTokens(key: string, tokens: ReadonlySet<string>): boolean {
	if (tokens.has(key)) return true;
	const reportToken = reportTokenOfMemberKey(key);
	return reportToken !== undefined && tokens.has(reportToken);
}

function isSiteCovered(site: Site, reportedTokens: ReadonlySet<string>): boolean {
	return siteMemberKeys(site).some((key) => keyMatchesTokens(key, reportedTokens));
}

/**
 * One history for email, the MJP outbox and manual filings. A member can move
 * to a different campaign, so scope by recipient before matching member keys.
 * No document bytes or evidence need to be loaded here.
 */
function history(db: DbExecutor, authorityIds: string[], exclude?: FilingId): Filing[] {
	const routes = db.select({
		id: abuseProviderRoutes.id,
		status: abuseProviderRoutes.status,
		providerRegistryKey: abuseProviderRoutes.providerRegistryKey,
		resolutionSnapshot: abuseProviderRoutes.resolutionSnapshot,
		campaignId: abuseReports.campaignId,
		caseReference: abuseProviderRoutes.caseReference,
		updatedAt: abuseProviderRoutes.updatedAt,
	}).from(abuseProviderRoutes).innerJoin(abuseReports, eq(abuseReports.id, abuseProviderRoutes.reportId))
		.where(and(isNotNull(abuseReports.campaignId), inArray(abuseProviderRoutes.providerRegistryKey, authorityIds.map(authorityRegistryKey)))).all();
	const bounced = routes.filter((route) => route.status === "delivery_failed").map((route) => route.id);
	const resending = new Set(bounced.length ? db.select({ id: jobs.routeId }).from(jobs)
		.where(and(eq(jobs.jobType, "send_email"), inArray(jobs.status, ["queued", "running"]), inArray(jobs.routeId, bounced)))
		.all().flatMap(({ id }) => id === null ? [] : [id]) : []);
	const entries: Filing[] = [];
	for (const route of routes) {
		if (exclude?.channel === "email" && exclude.id === route.id) continue;
		const kind = referralMailKind(route);
		if (!route.campaignId || !kind || kind === "preservation_notice" || !reports(route, resending)) continue;
		const phase = route.status === "awaiting_approval" ? "draft"
			: ["submitted", "awaiting_provider_reply", "acknowledged", "provider_rejected"].includes(route.status) ? "filed" : "pending";
		entries.push({
			key: `email:${route.id}`,
			...(typeof route.resolutionSnapshot.parentFiling === "string" ? { parentFiling: route.resolutionSnapshot.parentFiling } : {}),
			authorityId: authorityIdOf(route)!, campaignId: route.campaignId, kind, memberKeys: reportedMemberKeys(route),
			phase, caseReference: route.caseReference, updatedAt: route.updatedAt,
			...(typeof route.resolutionSnapshot.approvedAt === "string" ? { filedAt: route.resolutionSnapshot.approvedAt } : {}),
		});
	}
	const rows = db.select({
		id: mjpSubmissions.id, receiptMeta: mjpSubmissions.receiptMeta, authorityId: mjpSubmissions.authorityId, campaignId: mjpSubmissions.campaignId, kind: mjpSubmissions.kind,
		memberKeys: mjpSubmissions.memberKeys, caseReference: mjpSubmissions.caseReference, updatedAt: mjpSubmissions.updatedAt,
		status: mjpSubmissions.status, messageUuid: mjpSubmissions.messageUuid, remoteStatus: mjpSubmissions.remoteStatus, sentAt: mjpSubmissions.sentAt,
	}).from(mjpSubmissions).where(inArray(mjpSubmissions.authorityId, authorityIds)).all();
	for (const row of rows) {
		if (exclude?.channel === "mjp" && exclude.id === row.id) continue;
		if (row.status !== "sent" && row.status !== "queued" && row.status !== "sending"
			&& !(row.status === "failed" && row.messageUuid && row.remoteStatus !== "FAILED")) continue;
		entries.push({
			...row, key: `mjp:${row.id}`,
			...(typeof row.receiptMeta?.parentFiling === "string" ? { parentFiling: row.receiptMeta.parentFiling } : {}),
			phase: confirmedMjpFiling(row) ? "filed" : "pending",
			...(row.sentAt ? { filedAt: row.sentAt.toISOString() } : {}),
		});
	}
	return entries.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

export function unreportedSites<T extends Site>(dossier: { sites: readonly T[] }, reported: ReadonlySet<string>) {
	const reportedTokens = observationTokens(reported);
	return dossier.sites.filter((site) => !isSiteCovered(site, reportedTokens));
}

function coverage<T extends Site>(records: Filing[], campaignId: bigint, sites: readonly T[]) {
	const keys = observationTokens(sites.flatMap((site) => siteMemberKeys(site)));
	const relevant = records.filter((row) => row.campaignId === campaignId || row.memberKeys.some((key) => keyMatchesTokens(key, keys)));
	// A split can leave a supplement as the only direct match. Follow the
	// recorded complaint across channels, never treating a previous site as new.
	const parentKeys = new Set(relevant.flatMap((row) => row.parentFiling ? [row.parentFiling] : []));
	const parents = records.filter((row) => row.kind === "complaint" && row.phase === "filed" && parentKeys.has(row.key));
	const filed = relevant.filter((row) => row.phase === "filed");
	const complaints = [...new Set([...filed.filter((row) => row.kind === "complaint"), ...parents])];
	const references = new Set([...filed, ...parents].flatMap((row) => row.caseReference ? [row.caseReference] : []));
	const ambiguous = references.size > 1 || parents.length < parentKeys.size ||
		(filed.some((row) => row.kind === "supplement") && !complaints.length);
	const covered = observationTokens(relevant.flatMap((row) => row.memberKeys));
	const delivered = observationTokens(filed.flatMap((row) => row.memberKeys));
	return {
		complaint: complaints.find((row) => row.campaignId === campaignId) ?? complaints[0],
		hasComplaint: relevant.some((row) => row.kind === "complaint") || filed.length > 0,
		ambiguous,
		caseReference: references.size === 1 ? [...references][0] : undefined,
		newSites: sites.filter((site) => !isSiteCovered(site, covered)),
		reported: sites.filter((site) => isSiteCovered(site, delivered)).length,
		draft: relevant.some((row) => row.phase === "draft"),
		pending: relevant.some((row) => row.phase !== "filed"),
	};
}

/** Count distinct sites, while keeping every equivalent observation usable across regrouping. */
export function filingCoverage(sites: ApprovedFiling["sites"]) {
	const selected = sites.filter((site) => site.newlyReported);
	return { siteCount: selected.length, memberKeys: selected.flatMap((site) => site.memberKeys) };
}

/** The filing decision is re-read when it is committed, under the same SQLite write lock. */
export function planFiling<T extends Site & { url: string }>(db: DbExecutor, campaignId: bigint, authority: Authority, kind: MjpSubmissionKind, sites: readonly T[], exclude?: FilingId) {
	if (!sites.length) throw new ReferralError("The campaign has no sites.");
	const plan = coverage(history(db, [authority.id], exclude), campaignId, sites);
	if (kind === "complaint" && plan.hasComplaint) {
		throw new ReferralError(`A complaint to ${authority.name} is already drafted or sent. Send new sites as a supplement.`);
	}
	if (plan.ambiguous) throw new ReferralError("Previous filings point to different or missing complaints. Review the authority’s filing history first.");
	if (kind === "supplement" && !plan.complaint) throw new ReferralError(`No complaint to ${authority.name} was sent yet.`);
	if (plan.draft) throw new ReferralError(`A mail to ${authority.name} still waits for approval. Approve or discard it first.`);
	if (plan.pending) throw new ReferralError(`A filing to ${authority.name} is already pending. Reconcile it before continuing.`);
	if (!plan.newSites.length) throw new ReferralError(`${authority.name} has received every site of this campaign.`);
	const focus = new Set(plan.newSites);
	const selection = sites.map((site) => ({ url: site.url, memberKeys: [...siteMemberKeys(site)], newlyReported: focus.has(site) }));
	return { selection, parentFiling: plan.complaint?.key, newSites: plan.newSites, caseReference: plan.caseReference, complaintSentAt: plan.complaint?.filedAt };
}

export type FilingSummary = {
	reported: number;
	newSites: number;
	hasComplaint: boolean;
	draft: boolean;
	pending: boolean;
	ambiguous: boolean;
	caseReference?: string;
};

function summarize(historyByAuthority: Map<string, Filing[]>, campaignId: bigint, sites: readonly Site[]) {
	const summaries = new Map<string, FilingSummary>();
	for (const { id } of AUTHORITIES) {
		const { newSites, reported, caseReference, hasComplaint, draft, pending, ambiguous } = coverage(historyByAuthority.get(id) ?? [], campaignId, sites);
		summaries.set(id, { reported, newSites: newSites.length, hasComplaint, draft, pending, ambiguous, ...(caseReference ? { caseReference } : {}) });
	}
	return summaries;
}

async function byAuthority() {
	return Map.groupBy(history(await getDb(), AUTHORITIES.map(({ id }) => id)), (entry) => entry.authorityId);
}

export async function dossierFilingSummaries(dossier: Dossier) {
	return summarize(await byAuthority(), BigInt(dossier.campaignId), dossier.sites);
}

/** Batch projection for the operator inbox. No dossier, evidence or PDF generation. */
export async function filingSummaries(campaignIds: readonly bigint[]): Promise<Map<bigint, Map<string, FilingSummary>>> {
	const result = new Map<bigint, Map<string, FilingSummary>>();
	if (!campaignIds.length) return result;
	const [records, members] = await Promise.all([byAuthority(), CampaignRepository.listMembersOf(campaignIds)]);
	for (const [campaignId, entries] of members) {
		const sites = groupMembersBySite(entries).map(({ primary, members }) => ({ key: memberKey(primary), memberKeys: members.map(memberKey) }));
		result.set(campaignId, summarize(records, campaignId, sites));
	}
	return result;
}

/** Compare the approved selection with the recipient's latest history while holding the write lock. */
export function assertFilingSelection(db: DbExecutor, filing: {
	campaignId: bigint;
	authorityId: string;
	kind: MjpSubmissionKind;
	sites: ApprovedFiling["sites"];
	parentFiling?: string;
	caseReference?: string | null;
	caseReferenceSource?: CaseReferenceSource;
}, exclude?: FilingId): void {
	const { campaignId, authorityId, kind, sites } = filing;
	const authority = authorityById(authorityId);
	if (!authority) throw new ReferralError("The chosen authority no longer exists.");
	if (!stillInCampaign(db, campaignId, sites.flatMap((site) => site.memberKeys))) {
		throw new ReferralError("A site was withdrawn or moved. Prepare a new filing.");
	}
	const { selection, parentFiling, caseReference } = planFiling(db, campaignId, authority, kind, sites.map((site) => ({ ...site, key: site.memberKeys[0]! })), exclude);
	if (filing.parentFiling !== parentFiling || selection.some((site, index) => site.newlyReported !== sites[index]!.newlyReported)) {
		throw new ReferralError("A filing has changed what this authority received. Review the new sites again.");
	}
	if (kind === "supplement" && filing.caseReferenceSource === "inherited" && (filing.caseReference ?? null) !== (caseReference ?? null)) {
		throw new ReferralError("The parent filing's case reference has changed. Review and prepare a new supplement.");
	}
}
