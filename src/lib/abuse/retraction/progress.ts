import { and, asc, eq, inArray, like } from "drizzle-orm";

import { getDb } from "../../db";
import { ESCALATION_STEP_RESOLVED_EVENT } from "../escalation/ladder";
import { abuseEvents, abuseMailMessages, abuseProviderRoutes, abuseReports, abuseTargets } from "../schema";
import { REPORT_RETRACTED_EVENT, RETRACTION_FAILED_EVENT, RETRACTION_KEY_PREFIX, RETRACTION_MANUAL_EVENT, RETRACTION_SENT_EVENT, retractionKey } from "./events";

export type CorrectionProgress = {
	reportId: string;
	routeId: string;
	provider: string;
	target: string;
	at: string;
	status: "canceled" | "sent" | "failed" | "in_flight" | "manual" | "resolved";
	/** Closing a step without contacting a provider is never a delivery. */
	resolution?: "filed" | "dismissed";
};

export type PendingCorrection = Omit<CorrectionProgress, "status"> & {
	status: "failed" | "in_flight";
	caseHref: string;
	submissionId: string;
	reason: string;
};

/**
 * Same facts for the operator and the case page. Only a false-positive
 * withdrawal has report.retracted, so merges and discarded drafts stay out.
 * A route may have no event of its own yet if the process stopped right
 * after committing the withdrawal.
 */
async function correctionRows(submissionId?: bigint) {
	const db = await getDb();
	const rows = db.select({
		reportId: abuseReports.id, submissionId: abuseReports.submissionId, routeId: abuseProviderRoutes.id,
		provider: abuseProviderRoutes.providerDisplayName, target: abuseTargets.normalizedTarget,
		routeStatus: abuseProviderRoutes.status, at: abuseEvents.createdAt,
	}).from(abuseEvents)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseEvents.reportId))
		.innerJoin(abuseProviderRoutes, eq(abuseProviderRoutes.reportId, abuseReports.id))
		.innerJoin(abuseTargets, eq(abuseTargets.id, abuseProviderRoutes.targetId))
		.where(and(eq(abuseEvents.eventType, REPORT_RETRACTED_EVENT), submissionId === undefined ? undefined : eq(abuseReports.submissionId, submissionId)))
		.orderBy(asc(abuseEvents.createdAt), asc(abuseProviderRoutes.id)).all();
	if (!rows.length) return [];
	const reportIds = [...new Set(rows.map((row) => row.reportId))];
	const events = db.select({
		id: abuseEvents.id, routeId: abuseEvents.routeId, eventType: abuseEvents.eventType, data: abuseEvents.data, at: abuseEvents.createdAt,
	}).from(abuseEvents).where(and(inArray(abuseEvents.reportId, reportIds), inArray(abuseEvents.eventType, [
		RETRACTION_SENT_EVENT, RETRACTION_FAILED_EVENT, RETRACTION_MANUAL_EVENT, ESCALATION_STEP_RESOLVED_EVENT,
	]))).orderBy(asc(abuseEvents.createdAt), asc(abuseEvents.id)).all();
	const byRoute = Map.groupBy(events, (event) => event.routeId);
	const resolutions = new Map(events.filter((event) => event.eventType === ESCALATION_STEP_RESOLVED_EVENT)
		.map((event) => [String(event.data.eventId), event]));
	const notices = db.select({
		routeId: abuseMailMessages.routeId, status: abuseMailMessages.status, at: abuseMailMessages.updatedAt,
		error: abuseMailMessages.error, key: abuseMailMessages.correlationKey,
	}).from(abuseMailMessages).where(and(
		inArray(abuseMailMessages.reportId, reportIds), eq(abuseMailMessages.direction, "outbound"), like(abuseMailMessages.correlationKey, `${RETRACTION_KEY_PREFIX}%`),
	)).orderBy(asc(abuseMailMessages.id)).all();
	const latest = new Map(notices.filter((mail) => mail.key === retractionKey(mail.routeId)).map((mail) => [mail.routeId, mail]));

	return rows.map((row) => {
		const { routeId, provider, target } = row;
		const action = byRoute.get(routeId)?.findLast((event) => event.eventType !== ESCALATION_STEP_RESOLVED_EVENT);
		const resolution = action?.eventType === RETRACTION_MANUAL_EVENT ? resolutions.get(action.id.toString()) : undefined;
		const notice = latest.get(routeId);
		const progress: CorrectionProgress = {
			routeId: routeId.toString(), reportId: row.reportId.toString(), provider, target,
			status: "in_flight", at: (resolution?.at ?? action?.at ?? row.at).toISOString(),
		};
		let reason = "The original report or its correction still needs a delivery check.";
		if (row.routeStatus === "canceled") progress.status = "canceled";
		else if (notice && notice.status !== "sent" && notice.status !== "failed") {
			reason = "The correction may have reached the provider. Verify delivery before taking further action.";
			progress.at = notice.at.toISOString();
		} else if (notice?.status === "sent" || (action?.eventType === RETRACTION_SENT_EVENT && notice?.status !== "failed")) {
			progress.status = "sent";
			if (notice) progress.at = notice.at.toISOString();
		} else if (action?.eventType === RETRACTION_MANUAL_EVENT) {
			progress.status = resolution ? "resolved" : "manual";
			if (resolution) progress.resolution = resolution.data.resolution === "filed" ? "filed" : "dismissed";
		} else if (action?.eventType === RETRACTION_FAILED_EVENT || notice?.status === "failed") {
			progress.status = "failed";
			// A late bounce updates the message, even when the last route event was a send.
			if (notice) progress.at = notice.at.toISOString();
			reason = notice?.error ?? (typeof action?.data.error === "string" ? action.data.error : "The provider did not accept the correction.");
		}
		return { progress, reason, submissionId: row.submissionId };
	});
}

/** Provider names and progress only. The operator's delivery diagnostics stay private. */
export async function correctionProgress(submissionId: bigint): Promise<CorrectionProgress[]> {
	return (await correctionRows(submissionId)).map(({ progress }) => progress);
}

/** Manual corrections already appear as escalation steps. Include interrupted work as well as known failures. */
export async function listPendingCorrections(): Promise<PendingCorrection[]> {
	return (await correctionRows()).flatMap(({ progress, submissionId, reason }) => {
		const { status } = progress;
		return submissionId !== null && (status === "failed" || status === "in_flight")
			? [{ ...progress, status, reason, submissionId: submissionId.toString(), caseHref: `/submissions/${submissionId}` }]
			: [];
	});
}
