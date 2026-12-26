import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";

import { getDb } from "../../db";
import { generateId, idList } from "../../db/ids";
import {
	abuseProviderRoutes,
	abuseProviderRuns,
	abuseReportCases,
	abuseReports,
	abuseTargets,
	type AbuseProviderRoute,
	type AbuseReport,
	type AbuseReportStatus,
} from "../schema";
import { listArtifacts } from "./artifacts";
import { now, recordEvent } from "./shared";

export async function getReport(reportId: bigint): Promise<AbuseReport | undefined> {
	const db = await getDb();
	return db.select().from(abuseReports).where(eq(abuseReports.id, reportId)).get();
}

/** The reports of these ids, in no particular order; unknown ids are left out. */
export async function listReportsByIds(reportIds: readonly bigint[]): Promise<AbuseReport[]> {
	const db = await getDb();
	return db.select().from(abuseReports).where(inArray(abuseReports.id, [...reportIds])).all();
}

/**
 * The first report a case owns: an email case's only one, a website case's
 * first confirmed site's or funnel business's. A case may own several (one
 * per site and business, and those derived from them): see
 * listReportsForSubmission and, for those it joined, listJoinedReportsForSubmission.
 */
export async function getReportForSubmission(submissionId: bigint): Promise<AbuseReport | undefined> {
	const db = await getDb();
	return db.select().from(abuseReports).where(eq(abuseReports.submissionId, submissionId)).orderBy(asc(abuseReports.createdAt)).get();
}

export async function listReportsForSubmission(submissionId: bigint | readonly bigint[]): Promise<AbuseReport[]> {
	const db = await getDb();
	return db.select().from(abuseReports).where(inArray(abuseReports.submissionId, idList(submissionId))).orderBy(asc(abuseReports.createdAt)).all();
}

const joinedCase = { submissionId: abuseReportCases.submissionId, role: abuseReportCases.role };
const joinOrder = [asc(abuseReportCases.createdAt), asc(abuseReportCases.id)];

/** Each case's external reports with the original owner and the role of the joining case. */
export async function listJoinedReportLinksForSubmission(submissionId: bigint | readonly bigint[]) {
	const ids = idList(submissionId);
	if (ids.length === 0) return [];
	const db = await getDb();
	return db.select({ report: abuseReports, ...joinedCase }).from(abuseReportCases)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseReportCases.reportId))
		.where(inArray(abuseReportCases.submissionId, ids))
		.orderBy(...joinOrder)
		.all();
}

/** Other cases' reports this case joined: the open report of a site it confirmed too, or of an affiliate its funnel led to. */
export async function listJoinedReportsForSubmission(submissionId: bigint): Promise<AbuseReport[]> {
	return (await listJoinedReportLinksForSubmission(submissionId)).map(({ report }) => report);
}

/** Cases linked to these reports besides their owners, oldest first. One read for the whole campaign. */
export async function listJoinedCaseLinks(reportId: bigint | readonly bigint[]) {
	const ids = idList(reportId);
	if (ids.length === 0) return [];
	const db = await getDb();
	return db.select({ reportId: abuseReportCases.reportId, ...joinedCase }).from(abuseReportCases)
		.where(inArray(abuseReportCases.reportId, ids))
		.orderBy(...joinOrder)
		.all();
}

export async function listTargets(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db.select().from(abuseTargets).where(inArray(abuseTargets.reportId, idList(reportId))).orderBy(asc(abuseTargets.ordinal)).all();
}

/** Targets without `resolverSnapshot` (a multi-megabyte JSON blob unused by report/campaign views). */
export async function listTargetSummaries(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db
		.select({
			id: abuseTargets.id,
			reportId: abuseTargets.reportId,
			ordinal: abuseTargets.ordinal,
			originalInput: abuseTargets.originalInput,
			originalInputs: abuseTargets.originalInputs,
			normalizedTarget: abuseTargets.normalizedTarget,
			targetType: abuseTargets.targetType,
			observedUrls: abuseTargets.observedUrls,
			resolutionStatus: abuseTargets.resolutionStatus,
			disposition: abuseTargets.disposition,
			createdAt: abuseTargets.createdAt,
			updatedAt: abuseTargets.updatedAt,
		})
		.from(abuseTargets)
		.where(inArray(abuseTargets.reportId, idList(reportId)))
		.orderBy(asc(abuseTargets.ordinal))
		.all();
}

/** Add or refresh a code-derived target without duplicating it on job replay. */
export async function upsertDerivedTarget(params: {
	reportId: bigint;
	normalizedTarget: string;
	targetType: "domain" | "ip";
	observedUrls: string[];
	resolverSnapshot: Record<string, unknown>;
	disposition: string;
}) {
	const db = await getDb();
	return db.transaction((tx) => {
		const existing = tx
			.select()
			.from(abuseTargets)
			.where(and(eq(abuseTargets.reportId, params.reportId), eq(abuseTargets.normalizedTarget, params.normalizedTarget)))
			.get();
		const timestamp = now();
		if (existing) {
			if (existing.resolutionStatus === "pending") {
				tx.update(abuseTargets).set({
					observedUrls: params.observedUrls,
					resolutionStatus: "resolved",
					resolverSnapshot: params.resolverSnapshot,
					disposition: params.disposition,
					updatedAt: timestamp,
				}).where(eq(abuseTargets.id, existing.id)).run();
			}
			return tx.select().from(abuseTargets).where(eq(abuseTargets.id, existing.id)).get()!;
		}
		const maximum = tx.select({ ordinal: abuseTargets.ordinal }).from(abuseTargets)
			.where(eq(abuseTargets.reportId, params.reportId)).orderBy(asc(abuseTargets.ordinal)).all().at(-1)?.ordinal ?? -1;
		const id = generateId();
		tx.insert(abuseTargets).values({
			id,
			reportId: params.reportId,
			ordinal: maximum + 1,
			originalInput: params.normalizedTarget,
			originalInputs: [params.normalizedTarget],
			normalizedTarget: params.normalizedTarget,
			targetType: params.targetType,
			observedUrls: params.observedUrls,
			resolutionStatus: "resolved",
			resolverSnapshot: params.resolverSnapshot,
			disposition: params.disposition,
			createdAt: timestamp,
			updatedAt: timestamp,
		}).run();
		recordEvent(tx, {
			reportId: params.reportId,
			targetId: id,
			eventType: "target.derived",
			data: { normalizedTarget: params.normalizedTarget, disposition: params.disposition },
		});
		return tx.select().from(abuseTargets).where(eq(abuseTargets.id, id)).get()!;
	}, { behavior: "immediate" });
}

export async function listRoutes(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db.select().from(abuseProviderRoutes).where(inArray(abuseProviderRoutes.reportId, idList(reportId))).orderBy(asc(abuseProviderRoutes.createdAt)).all();
}

/** Routes without `resolutionSnapshot` (150+ MB across routes, unused by report/provider summary views). */
export async function listRouteSummaries(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db
		.select({
			id: abuseProviderRoutes.id,
			reportId: abuseProviderRoutes.reportId,
			targetId: abuseProviderRoutes.targetId,
			routeKey: abuseProviderRoutes.routeKey,
			providerRegistryKey: abuseProviderRoutes.providerRegistryKey,
			providerDisplayName: abuseProviderRoutes.providerDisplayName,
			routeType: abuseProviderRoutes.routeType,
			verifiedEmail: abuseProviderRoutes.verifiedEmail,
			resolverProvenance: abuseProviderRoutes.resolverProvenance,
			status: abuseProviderRoutes.status,
			createdAt: abuseProviderRoutes.createdAt,
			updatedAt: abuseProviderRoutes.updatedAt,
		})
		.from(abuseProviderRoutes)
		.where(inArray(abuseProviderRoutes.reportId, idList(reportId)))
		.orderBy(asc(abuseProviderRoutes.createdAt))
		.all();
}

export async function getRoute(routeId: bigint): Promise<AbuseProviderRoute | undefined> {
	const db = await getDb();
	return db.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, routeId)).get();
}

export async function getTarget(targetId: bigint) {
	const db = await getDb();
	return db.select().from(abuseTargets).where(eq(abuseTargets.id, targetId)).get();
}

export async function getReportInput(reportId: bigint) {
	const report = await getReport(reportId);
	if (!report) return undefined;
	const targets = await listTargets(reportId);
	const artifacts = await listArtifacts(reportId, ["user_evidence_original"]);
	return { report, targets, evidenceArtifacts: artifacts };
}

/**
 * Compare-and-set only the report-level phases that exist before a route
 * transition can derive the aggregate.  Route outcomes use
 * `recomputeReportStatusInTransaction` instead, which makes a route's
 * durable state the single source of truth for public progress.
 */
export async function transitionReportStatus(params: {
	reportId: bigint;
	from: AbuseReportStatus | AbuseReportStatus[];
	to: AbuseReportStatus;
	data?: Record<string, unknown>;
}): Promise<boolean> {
	const db = await getDb();
	const expected = new Set(Array.isArray(params.from) ? params.from : [params.from]);
	return db.transaction(
		(tx) => {
			const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, params.reportId)).get();
			if (!report || !expected.has(report.status)) return false;
			if (report.status === params.to) return true;
			const updated = tx
				.update(abuseReports)
				.set({ status: params.to, updatedAt: now() })
				.where(and(eq(abuseReports.id, params.reportId), eq(abuseReports.status, report.status)))
				.returning({ id: abuseReports.id })
				.get();
			if (!updated) return false;
			recordEvent(tx, {
				reportId: params.reportId,
				eventType: "report.status_changed",
				data: { from: report.status, to: params.to, ...(params.data ?? {}) },
			});
			return true;
		},
		{ behavior: "immediate" }
	);
}

/** Provider runs whose submission may have reached the provider without an answer, with their routes. */
export async function listUnresolvedProviderRuns(providerRegistryKeys: string[]) {
	if (providerRegistryKeys.length === 0) return [];
	const db = await getDb();
	return db
		.select({ route: abuseProviderRoutes, run: abuseProviderRuns })
		.from(abuseProviderRoutes)
		.innerJoin(abuseProviderRuns, eq(abuseProviderRuns.routeId, abuseProviderRoutes.id))
		.where(and(
			eq(abuseProviderRoutes.status, "unknown_external_state"),
			eq(abuseProviderRuns.executionStatus, "unknown_external_state"),
			inArray(abuseProviderRoutes.providerRegistryKey, providerRegistryKeys),
		))
		.all();
}

/** Submitted provider routes of the given providers, with the time their receipt was recorded. */
export async function listSubmittedRoutesWithReceipt(providerRegistryKeys: string[]) {
	if (providerRegistryKeys.length === 0) return [];
	const db = await getDb();
	return db
		.select({ route: abuseProviderRoutes, submittedAt: abuseProviderRuns.createdAt })
		.from(abuseProviderRoutes)
		.innerJoin(abuseProviderRuns, eq(abuseProviderRuns.routeId, abuseProviderRoutes.id))
		.where(and(
			eq(abuseProviderRoutes.status, "submitted"),
			inArray(abuseProviderRoutes.providerRegistryKey, providerRegistryKeys),
			isNotNull(abuseProviderRuns.confirmationId),
		))
		.all();
}
