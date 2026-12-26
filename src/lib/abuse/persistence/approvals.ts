import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";

import { getDb, type DbExecutor } from "../../db";
import { submissions } from "../../db/schema";
import { caseAvailability, latestSiteState } from "../approval/case_availability";
import { OperatorActionError } from "../approval/operator_error";
import { assertReferralStanding } from "../../referral/standing";
import { jobs, abuseProviderRoutes, abuseReports, abuseTargets, type AbuseProviderRoute } from "../schema";
import { insertQueuedJob } from "./jobs";
import { recomputeReportStatusInTransaction } from "./report_status";
import { now, recordEvent } from "./shared";

/**
 * A mail drafted for the operator's approval. It is stored on the route and
 * sent exactly as approved; `allowedUrls` are the links the approved text may
 * carry, checked again right before sending.
 */
export type ApprovalDraft = {
	subject: string;
	body: string;
	recipientLabel: string;
	allowedUrls: string[];
};

export function approvalDraftOf(route: Pick<AbuseProviderRoute, "resolutionSnapshot">): ApprovalDraft | undefined {
	const draft = route.resolutionSnapshot?.approvalDraft as Partial<ApprovalDraft> | undefined;
	if (!draft || typeof draft.subject !== "string" || typeof draft.body !== "string" || typeof draft.recipientLabel !== "string") return undefined;
	return {
		subject: draft.subject,
		body: draft.body,
		recipientLabel: draft.recipientLabel,
		allowedUrls: Array.isArray(draft.allowedUrls) ? draft.allowedUrls.filter((url): url is string => typeof url === "string") : [],
	};
}

/** One read for both the inbox and the final eligibility check inside the
 * decision transaction. Only escalation mail requires the site to be live. */
function waitingDrafts(db: DbExecutor, routeId?: bigint) {
	return db.select({
		route: abuseProviderRoutes, target: abuseTargets.normalizedTarget,
		report: { id: abuseReports.id, status: abuseReports.status, submissionId: abuseReports.submissionId, campaignId: abuseReports.campaignId },
		submissionStatus: submissions.status, state: latestSiteState(abuseProviderRoutes.targetId),
	}).from(abuseProviderRoutes)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseProviderRoutes.reportId))
		.innerJoin(abuseTargets, eq(abuseTargets.id, abuseProviderRoutes.targetId))
		.leftJoin(submissions, eq(submissions.id, abuseReports.submissionId))
		.where(and(eq(abuseProviderRoutes.status, "awaiting_approval"), routeId === undefined ? undefined : eq(abuseProviderRoutes.id, routeId)))
		.orderBy(asc(abuseProviderRoutes.createdAt), asc(abuseProviderRoutes.id)).all()
		.map(({ route, target, report, submissionStatus, state }) => ({
			route, target, report,
			availability: caseAvailability(report, submissionStatus, typeof route.resolutionSnapshot.escalationKind === "string" ? state : undefined),
		}));
}

export async function listRoutesAwaitingApproval() {
	return waitingDrafts(await getDb()).filter((row) => row.availability.available);
}

type DraftAction =
	| { action: "save"; draft: ApprovalDraft }
	| { action: "approve"; draft: ApprovalDraft; automatic?: boolean }
	| { action: "discard" };

/**
 * Save, approve and discard all consume precisely the revision that was read.
 * Compare it again under the write lock after async validation. The decision,
 * its audit event and (for approval) the single delivery job commit together.
 */
export async function reviewDraftedRoute(routeId: bigint, revision: number, decision: DraftAction): Promise<boolean> {
	const db = await getDb();
	return db.transaction((tx) => {
		const [current] = waitingDrafts(tx, routeId);
		if (!current || current.route.draftRevision !== revision || current.route.routeType !== "email" || !current.route.verifiedEmail) return false;
		const { route, availability } = current;
		if (decision.action === "approve") {
			if (!availability.available) {
				throw new OperatorActionError(availability.reason === "site_unavailable"
					? "The reported site is no longer available. This escalation cannot be sent."
					: "The underlying case is no longer available. This mail cannot be sent.");
			}
			assertReferralStanding(tx, route);
		}
		const timestamp = now();
		const status = decision.action === "save" ? "awaiting_approval" : decision.action === "discard" ? "discarded" : "verified";
		const updated = tx.update(abuseProviderRoutes)
			.set({
				resolutionSnapshot: {
					...route.resolutionSnapshot,
					...(decision.action !== "discard" ? { approvalDraft: decision.draft } : {}),
					...(decision.action === "approve" ? { approvedAt: timestamp.toISOString() } : {}),
				},
				draftRevision: revision + 1,
				status,
				updatedAt: timestamp,
			})
			.where(and(eq(abuseProviderRoutes.id, routeId), eq(abuseProviderRoutes.status, "awaiting_approval"), eq(abuseProviderRoutes.draftRevision, revision)))
			.returning({ id: abuseProviderRoutes.id })
			.get();
		if (!updated) return false;
		const context = { reportId: route.reportId, targetId: route.targetId, routeId };
		if (decision.action === "save") {
			recordEvent(tx, { ...context, eventType: "route.draft_edited", data: { revision: revision + 1 } });
			return true;
		}
		const reason = decision.action === "discard" ? "operator_discarded" : decision.automatic ? "sent_automatically" : "operator_approved";
		recordEvent(tx, { ...context, eventType: "route.status_changed", data: { from: "awaiting_approval", to: status, reason, revision, ...(reason === "sent_automatically" ? {} : { openedAt: route.createdAt.toISOString() }) } });
		if (decision.action === "approve") insertQueuedJob(tx, { jobType: "send_email", reportId: route.reportId, routeId, dedupeKey: `email:${routeId.toString()}` });
		recomputeReportStatusInTransaction(tx, route.reportId, { reason, routeId: routeId.toString() });
		return true;
	}, { behavior: "immediate" });
}

/**
 * Record the authority's file number for the case a route reported. It is
 * set from a reply or by hand (a letter by post); a later value replaces an
 * earlier one, and every change is in the audit trail.
 */
export async function setCaseReference(routeId: bigint, caseReference: string | null, source: string): Promise<boolean> {
	const db = await getDb();
	return db.transaction((tx) => {
		const route = tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, routeId)).get();
		if (!route) return false;
		const value = caseReference?.trim() || null;
		if (route.caseReference === value) return true;
		tx.update(abuseProviderRoutes).set({ caseReference: value, updatedAt: now() }).where(eq(abuseProviderRoutes.id, routeId)).run();
		recordEvent(tx, { reportId: route.reportId, targetId: route.targetId, routeId, eventType: "route.case_reference_set", data: { from: route.caseReference, to: value, source } });
		return true;
	}, { behavior: "immediate" });
}

/**
 * Every route of any campaign's report whose registry key is `registryKey`
 * (`authority:by-zcb`, `brand:dhl`): what one recipient was sent about any
 * campaign, also one that was merged away or split off since.
 */
export async function listCampaignRoutesByRegistryKey(registryKey: string): Promise<AbuseProviderRoute[]> {
	const db = await getDb();
	return db.select({ route: abuseProviderRoutes })
		.from(abuseProviderRoutes)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseProviderRoutes.reportId))
		.where(and(eq(abuseProviderRoutes.providerRegistryKey, registryKey), isNotNull(abuseReports.campaignId)))
		.orderBy(asc(abuseProviderRoutes.createdAt))
		.all()
		.map((row) => row.route);
}

/** Of these routes, those with a `send_email` job still queued or running: a resend after a temporary failure is on its way. */
export async function listRoutesWithPendingSend(routeIds: readonly bigint[]): Promise<Set<bigint>> {
	if (!routeIds.length) return new Set();
	const db = await getDb();
	return new Set(db.select({ routeId: jobs.routeId }).from(jobs)
		.where(and(eq(jobs.jobType, "send_email"), inArray(jobs.status, ["queued", "running"]), inArray(jobs.routeId, [...routeIds])))
		.all()
		.flatMap((row) => (row.routeId === null ? [] : [row.routeId])));
}

/** The referral report of a campaign, if one was opened. */
export async function getCampaignReport(campaignId: bigint) {
	const db = await getDb();
	return db.select().from(abuseReports).where(eq(abuseReports.campaignId, campaignId)).orderBy(asc(abuseReports.createdAt)).get();
}
