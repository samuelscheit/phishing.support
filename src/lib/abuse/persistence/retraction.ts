import { and, asc, eq, gt, inArray, like, ne, notInArray, or } from "drizzle-orm";

import { getDb, type DbExecutor } from "../../db";
import { submissions, type SubmissionVerdictOverride } from "../../db/schema";
import { siteGroupOf } from "../../network/registered_domain";
import { correctedSitesIn } from "../../submissions/site_corrections";
import { CASE_LEFT_REPORT_EVENT, REPORT_RETRACTED_EVENT, RETRACTION_KEY_PREFIX } from "../retraction/events";
import type { CorrectionDecision } from "../retraction/decision";
import { abuseMailMessages, abuseProviderRoutes, abuseProviderRuns, abuseReportCases, abuseReports, abuseTargets, jobs, retractedSiteGroups, type AbuseRouteStatus, type AbuseTargetType, type JobType, type RetractedSiteGroup } from "../schema";
import { AbuseInputError } from "../security/security";
import { now, recordEvent } from "./shared";

/**
 * The retraction a provider's submission already got: the first message
 * under a retraction key, sent or possibly in flight, on any route of the
 * provider whose runs hold the submission (routes Netcraft answered as
 * duplicates share one).
 */
export async function submissionRetraction(params: { providerRegistryKey: string; confirmationId: string }): Promise<{ routeId: bigint; messageId: bigint; sent: boolean } | undefined> {
	const row = (await getDb())
		.select({ routeId: abuseMailMessages.routeId, messageId: abuseMailMessages.id, status: abuseMailMessages.status })
		.from(abuseMailMessages)
		.innerJoin(abuseProviderRuns, eq(abuseProviderRuns.routeId, abuseMailMessages.routeId))
		.innerJoin(abuseProviderRoutes, eq(abuseProviderRoutes.id, abuseMailMessages.routeId))
		.where(and(
			eq(abuseProviderRoutes.providerRegistryKey, params.providerRegistryKey),
			eq(abuseProviderRuns.confirmationId, params.confirmationId),
			eq(abuseMailMessages.direction, "outbound"),
			like(abuseMailMessages.correlationKey, `${RETRACTION_KEY_PREFIX}%`),
			ne(abuseMailMessages.status, "failed"),
		))
		.orderBy(asc(abuseMailMessages.id))
		.get();
	return row?.routeId ? { routeId: row.routeId, messageId: row.messageId, sent: row.status === "sent" } : undefined;
}

/**
 * A report refused because its first target lies in a site group an operator
 * found legitimate (`retracted_site_groups`). Nothing can change that but the
 * operator lifting the block, so it is never retried; a caller that reports
 * several things leaves this one out and goes on.
 */
export class RetractedSiteError extends AbuseInputError {
	readonly retryable = false;

	constructor(readonly block: RetractedSiteGroup | { submissionId: bigint }) {
		super("siteGroup" in block
			? `${block.siteGroup} was found legitimate when case ${block.submissionId.toString()} was retracted as a false positive; it is not reported. ${block.reason}`.trim()
			: `Case ${block.submissionId.toString()} was withdrawn. It cannot file or join a report.`);
		this.name = "RetractedSiteError";
	}
}

/** `work`'s result, or undefined when it reported a site an operator found legitimate. */
export async function unlessRetractedSite<T>(work: Promise<T>): Promise<T | undefined> {
	try {
		return await work;
	} catch (error) {
		if (error instanceof RetractedSiteError) return undefined;
		throw error;
	}
}

/** The site group a website or address target stands for; none for a mailbox, an account or a campaign. */
export function targetSiteGroup(target: { targetType: AbuseTargetType; normalizedTarget: string; observedUrls: readonly string[] }): string | undefined {
	if (target.targetType !== "domain" && target.targetType !== "ip") return undefined;
	try {
		const host = target.normalizedTarget.includes(":") ? `[${target.normalizedTarget}]` : target.normalizedTarget;
		return siteGroupOf(target.observedUrls[0] ?? `https://${host}/`).key;
	} catch {
		return undefined;
	}
}

/** The block on a site group, when an operator found it legitimate. */
export function retractedSiteGroupIn(executor: DbExecutor, siteGroup: string): RetractedSiteGroup | undefined {
	return executor.select().from(retractedSiteGroups).where(eq(retractedSiteGroups.siteGroup, siteGroup)).get();
}

export async function getRetractedSiteGroup(siteGroup: string): Promise<RetractedSiteGroup | undefined> {
	return retractedSiteGroupIn(await getDb(), siteGroup);
}

/** Every blocked site group, oldest first. */
export async function listRetractedSiteGroups(): Promise<RetractedSiteGroup[]> {
	const db = await getDb();
	return db.select().from(retractedSiteGroups).orderBy(asc(retractedSiteGroups.createdAt)).all();
}

/** Lift a block: the group may be reported again. Its retracted case stays retracted. Returns whether a block was lifted. */
export async function liftRetractedSiteGroup(siteGroup: string): Promise<boolean> {
	const db = await getDb();
	return db.delete(retractedSiteGroups).where(eq(retractedSiteGroups.siteGroup, siteGroup)).returning({ siteGroup: retractedSiteGroups.siteGroup }).all().length > 0;
}

/** Open reports (not canceled) but `except` that name a site or address of one of `groups`, oldest first. */
export function openReportsInGroups(executor: DbExecutor, groups: readonly string[], except: readonly bigint[]): bigint[] {
	const found = new Set<bigint>();
	for (const group of groups) {
		const host = group.split("/")[0]!;
		const targets = executor
			.select({ reportId: abuseTargets.reportId, targetType: abuseTargets.targetType, normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls })
			.from(abuseTargets)
			.innerJoin(abuseReports, eq(abuseReports.id, abuseTargets.reportId))
			.where(and(or(eq(abuseTargets.normalizedTarget, host), like(abuseTargets.normalizedTarget, `%.${host}`)), ne(abuseReports.status, "canceled")))
			.orderBy(asc(abuseReports.createdAt))
			.all();
		for (const target of targets) if (!except.includes(target.reportId) && targetSiteGroup(target) === group) found.add(target.reportId);
	}
	return [...found];
}

export async function listOpenReportsInGroups(groups: readonly string[], except: readonly bigint[]): Promise<bigint[]> {
	return openReportsInGroups(await getDb(), groups, except);
}

/** The jobs of these reports that a worker holds right now (running under a live lease): they may be acting this very moment. */
export async function listHeldJobs(reportIds: readonly bigint[]): Promise<Array<{ reportId: bigint | null; routeId: bigint | null; jobType: JobType }>> {
	if (!reportIds.length) return [];
	const db = await getDb();
	return db.select({ reportId: jobs.reportId, routeId: jobs.routeId, jobType: jobs.jobType }).from(jobs)
		.where(and(inArray(jobs.reportId, [...reportIds]), eq(jobs.status, "running"), gt(jobs.leaseExpiresAt, now())))
		.all();
}

/**
 * Cancel reports within a transaction: each report is canceled (which no
 * route transition reopens) with a `reportEventType` event, the jobs still
 * waiting for them are dropped but those of `keepJobTypes` (reading the
 * providers' answers), and each planned route is canceled. A route is
 * canceled only as it was planned (`from`) and while no job holds it: one
 * whose job is running may be reaching its provider right now and is
 * returned as in flight. Shared by a retraction and the cancellation of a
 * duplicate report.
 */
export function withdrawReportsIn(tx: DbExecutor, params: {
	reportIds: readonly bigint[];
	routes: ReadonlyArray<{ id: bigint; from: AbuseRouteStatus }>;
	keepJobTypes: readonly JobType[];
	reportEventType: string;
	correction?: CorrectionDecision;
	/** Why, on each report event. */
	reason: string;
	/** Why, on each route event: a short code (`case_retracted`). */
	routeReason: string;
	at: Date;
}): { canceled: bigint[]; inFlight: bigint[] } {
	for (const reportId of params.reportIds) {
		const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, reportId)).get();
		if (!report || report.status === "canceled") continue;
		tx.update(abuseReports).set({ status: "canceled", updatedAt: params.at }).where(eq(abuseReports.id, reportId)).run();
		recordEvent(tx, { reportId, eventType: params.reportEventType, data: { from: report.status, to: "canceled", reason: params.reason, ...(params.correction ? { correction: params.correction } : {}) } });
	}
	if (params.reportIds.length) tx.delete(jobs).where(and(inArray(jobs.reportId, [...params.reportIds]), eq(jobs.status, "queued"), notInArray(jobs.jobType, [...params.keepJobTypes]))).run();
	const canceled: bigint[] = [];
	const inFlight: bigint[] = [];
	const leaseAt = now();
	for (const planned of params.routes) {
		const held = tx.select({ id: jobs.id }).from(jobs)
			.where(and(eq(jobs.routeId, planned.id), eq(jobs.status, "running"), gt(jobs.leaseExpiresAt, leaseAt)))
			.get();
		const route = held ? undefined : tx.update(abuseProviderRoutes)
			.set({ status: "canceled", updatedAt: params.at })
			.where(and(eq(abuseProviderRoutes.id, planned.id), eq(abuseProviderRoutes.status, planned.from)))
			.returning({ reportId: abuseProviderRoutes.reportId })
			.get();
		if (!route) {
			inFlight.push(planned.id);
			continue;
		}
		tx.delete(jobs).where(and(eq(jobs.routeId, planned.id), eq(jobs.status, "queued"), notInArray(jobs.jobType, [...params.keepJobTypes]))).run();
		recordEvent(tx, { reportId: route.reportId, routeId: planned.id, eventType: "route.status_changed", data: { from: planned.from, to: "canceled", reason: params.routeReason } });
		canceled.push(planned.id);
	}
	return { canceled, inFlight };
}

/** Reconcile a previously busy route that settled before delivering the original report. */
export async function cancelWithdrawnRoute(route: { id: bigint; status: AbuseRouteStatus; reportId: bigint }, keepJobTypes: readonly JobType[]): Promise<boolean> {
	const db = await getDb();
	return db.transaction((tx) => {
		const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, route.reportId)).get();
		if (report?.status !== "canceled") return false;
		return withdrawReportsIn(tx, {
			reportIds: [], routes: [{ id: route.id, from: route.status }], keepJobTypes,
			reportEventType: REPORT_RETRACTED_EVENT, reason: "case_retracted", routeReason: "case_retracted", at: now(),
		}).canceled.length === 1;
	}, { behavior: "immediate" });
}

/**
 * Withdraw retracted cases in one transaction: each case takes the
 * operator's verdict (a case retracted before keeps its first one), each of
 * their reports is canceled (which no route transition reopens), the sites
 * they reported are blocked (`siteGroups`), and their reports are withdrawn
 * (`withdrawReportsIn`) with each route that never reached its provider; a
 * route in flight is left for a later run to retract once its job settled.
 * The case leaves the other cases' reports it joined that `leaveReports` names.
 */
export async function withdrawRetractedCases(params: {
	submissionIds: readonly bigint[];
	reportIds: readonly bigint[];
	routes: ReadonlyArray<{ id: bigint; from: AbuseRouteStatus }>;
	siteGroups: readonly string[];
	/** Other cases' reports the case (`submissionId`) no longer stands on. */
	leaveReports: readonly bigint[];
	/** The groups whose other open reports are read back once the block is written. */
	listGroups: readonly string[];
	keepJobTypes: readonly JobType[];
	override: SubmissionVerdictOverride;
	correction: CorrectionDecision;
	submissionId: bigint;
	at: Date;
}): Promise<{ canceled: bigint[]; inFlight: bigint[]; otherReports: bigint[] }> {
	const db = await getDb();
	return db.transaction((tx) => {
		if (params.submissionIds.length) {
			tx.update(submissions)
				.set({ status: "retracted", verdictOverride: params.override, reportedAs: null, updatedAt: params.at })
				.where(and(inArray(submissions.id, [...params.submissionIds]), ne(submissions.status, "retracted")))
				.run();
		}
		for (const siteGroup of params.siteGroups) {
			tx.insert(retractedSiteGroups).values({ siteGroup, submissionId: params.submissionId, reason: params.override.reason, createdAt: params.at }).onConflictDoNothing().run();
		}
		for (const reportId of params.leaveReports) {
			const left = tx.delete(abuseReportCases)
				.where(and(eq(abuseReportCases.reportId, reportId), eq(abuseReportCases.submissionId, params.submissionId)))
				.returning({ id: abuseReportCases.id })
				.get();
			if (left) recordEvent(tx, { reportId, eventType: CASE_LEFT_REPORT_EVENT, data: { submissionId: params.submissionId.toString(), reason: params.override.reason, correction: params.correction } });
		}
		const { canceled, inFlight } = withdrawReportsIn(tx, { reportIds: params.reportIds, routes: params.routes, keepJobTypes: params.keepJobTypes, reportEventType: REPORT_RETRACTED_EVENT, reason: params.override.reason, correction: params.correction, routeReason: "case_retracted", at: params.at });
		if (params.correction.sites) {
			// A list tile reads only the cached label. Keep the original route observations intact.
			const current = tx.select().from(submissions).where(eq(submissions.id, params.submissionId)).get();
			if (current && current.status !== "retracted") {
				const { reportedAs } = correctedSitesIn(tx, current);
				tx.update(submissions).set({ reportedAs, updatedAt: params.at }).where(eq(submissions.id, params.submissionId)).run();
			}
		}
		// Read after the block in the same transaction: a report filed while the case was being read is found here,
		// and none can be filed in the group after it (`createReport` checks the block in its own transaction).
		return { canceled, inFlight, otherReports: openReportsInGroups(tx, params.listGroups, params.reportIds) };
	}, { behavior: "immediate" });
}
