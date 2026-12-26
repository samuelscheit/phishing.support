import { and, asc, desc, eq, inArray } from "drizzle-orm";

import { getDb, type DbExecutor, type Transaction } from "../../db";
import { submissions } from "../../db/schema";
import { asRecord } from "../../util/values";
import { caseAvailability, latestSiteState } from "../approval/case_availability";
import { OperatorActionError } from "../approval/operator_error";
import { abuseEvents, abuseReports, abuseTargets, jobs } from "../schema";
import { activeJobByDedupeKey, discardQueuedJobIn, insertQueuedJob } from "./jobs";
import { now, recordEvent } from "./shared";

export const proofJobKey = (reportId: bigint) => `malware-proof:${reportId}`;
export type ProofCheck = { payload: Record<string, unknown>; nextAttemptAt: Date };

export function queueProofCheck(tx: Transaction, reportId: bigint, check: ProofCheck): bigint {
	return insertQueuedJob(tx, { jobType: "check_malware_proof", reportId, dedupeKey: proofJobKey(reportId), ...check }).id;
}

/** The same event decides which evidence the scanner, the worker and the operator read. */
function latestProofEvent(db: DbExecutor, reportId: typeof abuseReports.id | bigint) {
	return db.select({ id: abuseEvents.id }).from(abuseEvents)
		.where(and(eq(abuseEvents.reportId, reportId), inArray(abuseEvents.eventType, ["report.malware_proof_checked", "report.malware_proof_held"])))
		.orderBy(desc(abuseEvents.createdAt), desc(abuseEvents.id)).limit(1);
}

function latestProofState(tx: Transaction, reportId: bigint) {
	const event = tx.select({ data: abuseEvents.data }).from(abuseEvents)
		.where(eq(abuseEvents.id, latestProofEvent(tx, reportId))).get();
	return asRecord(event?.data);
}

function payloadKey(item: unknown): string | undefined {
	const record = asRecord(item);
	if (!record || typeof record.sha256 !== "string") return undefined;
	return `${record.sha256.toLowerCase()}|${typeof record.url === "string" ? record.url : ""}`;
}

function payloadsOf(state: Record<string, unknown> | null | undefined): readonly unknown[] {
	return Array.isArray(state?.payloads) ? state.payloads : [];
}

/** Preserve the caller's fresh verdicts on overlap. Only a distinct hash/URL pair restarts polling. */
function mergePayloads(current: readonly unknown[], incoming: readonly unknown[]) {
	const byKey = new Map<string, unknown>();
	const add = (items: readonly unknown[]) => {
		for (const item of items) {
			const key = payloadKey(item);
			if (key && !byKey.has(key)) byKey.set(key, item);
		}
	};
	add(current);
	const before = byKey.size;
	add(incoming);
	return { payloads: [...byKey.values()], added: byKey.size > before };
}

/**
 * When a second held malware report (or retry) matches an existing
 * `awaiting_malware_proof` report, merge its distinct payload hashes/URLs into
 * the held report's scanner polling state so a later malicious verdict on ANY
 * joined payload releases it — including across multiple concurrent joins while
 * a check job is running, and refreshing the polling window when new payloads arrive.
 */
export function mergeMalwareProofHoldPayloads(
	tx: Transaction,
	reportId: bigint,
	incomingPayload: Record<string, unknown>,
	nextAttemptAt: Date,
): void {
	const incomingRaw = payloadsOf(incomingPayload);
	if (incomingRaw.length === 0) return;
	if (!isProofHoldAvailable(tx, reportId)) return;
	const dedupeKey = proofJobKey(reportId);
	const active = tx
		.select({ id: jobs.id, status: jobs.status, nextAttemptAt: jobs.nextAttemptAt, payload: jobs.payload })
		.from(jobs)
		.where(and(eq(jobs.dedupeKey, dedupeKey), inArray(jobs.status, ["queued", "running"])))
		.orderBy(desc(jobs.id))
		.all();
	const queuedJob = active.find((job) => job.status === "queued");
	const runningJob = active.find((job) => job.status === "running");
	const latest = latestProofState(tx, reportId);
	const baseState = latest ?? queuedJob?.payload ?? runningJob?.payload;
	const current = [queuedJob?.payload, latest, runningJob?.payload].flatMap(payloadsOf);
	const { payloads, added } = mergePayloads(current, incomingRaw);
	if (!added) return;

	const timestamp = now();
	// Refresh `heldAt` and reset `checkCount` when brand-new distinct payloads are merged so
	// an older/expired hold does not prematurely drop polling for newly observed hashes.
	const nextState: Record<string, unknown> = {
		...baseState,
		payloads,
		heldAt: timestamp.toISOString(),
		checkCount: 0,
	};
	if (queuedJob) {
		const earlierAttempt = nextAttemptAt.getTime() < queuedJob.nextAttemptAt.getTime() ? nextAttemptAt : queuedJob.nextAttemptAt;
		tx.update(jobs)
			.set({ payload: nextState, nextAttemptAt: earlierAttempt, updatedAt: timestamp })
			.where(eq(jobs.id, queuedJob.id))
			.run();
	} else if (!runningJob) {
		queueProofCheck(tx, reportId, { payload: nextState, nextAttemptAt });
	}
	recordEvent(tx, {
		reportId,
		...(queuedJob ? { jobId: queuedJob.id } : {}),
		eventType: "report.malware_proof_held",
		data: nextState,
	});
}

/**
 * Atomically merge any payloads joined while a `check_malware_proof` job was
 * running, record `report.malware_proof_checked`, and schedule the successor
 * check job inside one `BEGIN IMMEDIATE` transaction so concurrent joins can
 * never slip between the read, event append, and enqueue.
 */
export async function recordMalwareProofCheckAndReschedule(params: {
	reportId: bigint;
	jobId: bigint;
	updatedPayloads: ReadonlyArray<Record<string, unknown>>;
	heldAt: string;
	checkedAt: Date;
	nextCheckCount: number;
	maxPollAgeMs: number;
	nextDelayMs: (checkCount: number) => number;
}): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const [hold] = proofHolds(tx, params.reportId);
			if (!hold) return false;
			if (!hold.availability.available) {
				discardQueuedJobIn(tx, proofJobKey(params.reportId));
				return false;
			}

			const latestState = latestProofState(tx, params.reportId);
			const { payloads, added: addedWhileRunning } = mergePayloads(params.updatedPayloads, payloadsOf(latestState));

			const refreshedHeldAt = addedWhileRunning && typeof latestState?.heldAt === "string" ? latestState.heldAt : params.heldAt;
			const checkCount = addedWhileRunning ? 0 : params.nextCheckCount;
			const nextHold: Record<string, unknown> = {
				payloads,
				heldAt: refreshedHeldAt,
				lastCheckedAt: params.checkedAt.toISOString(),
				checkCount,
			};
			recordEvent(tx, {
				reportId: params.reportId,
				jobId: params.jobId,
				eventType: "report.malware_proof_checked",
				data: nextHold,
			});

			const heldMs = Date.parse(refreshedHeldAt);
			const ageMs = Number.isFinite(heldMs) ? params.checkedAt.getTime() - heldMs : 0;
			const dedupeKey = proofJobKey(params.reportId);
			if (ageMs < params.maxPollAgeMs && !activeJobByDedupeKey(tx, dedupeKey, params.jobId)) {
				queueProofCheck(tx, params.reportId, {
					payload: nextHold,
					nextAttemptAt: new Date(params.checkedAt.getTime() + params.nextDelayMs(checkCount)),
				});
			}
			return true;
		},
		{ behavior: "immediate" },
	);
}

/** Cancel a held malware report when an operator decides it should not be sent. */
export async function dismissMalwareProofReport(reportId: bigint): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const updated = tx
				.update(abuseReports)
				.set({ status: "canceled", updatedAt: now() })
				.where(and(eq(abuseReports.id, reportId), eq(abuseReports.status, "awaiting_malware_proof")))
				.returning({ id: abuseReports.id })
				.get();
			if (!updated) return false;
			discardQueuedJobIn(tx, proofJobKey(reportId));
			recordEvent(tx, {
				reportId,
				eventType: "report.status_changed",
				data: { from: "awaiting_malware_proof", to: "canceled", reason: "operator_dismissed" },
			});
			return true;
		},
		{ behavior: "immediate" },
	);
}

/** Read the same eligibility facts for the inbox and for release under the write lock. */
function proofHolds(db: DbExecutor, reportId?: bigint) {
	return db.select({
		id: abuseReports.id,
		status: abuseReports.status,
		submissionId: abuseReports.submissionId,
		createdAt: abuseReports.createdAt,
		submissionStatus: submissions.status,
		siteState: latestSiteState(abuseTargets.id),
		hold: abuseEvents.data,
	}).from(abuseReports)
		.leftJoin(submissions, eq(submissions.id, abuseReports.submissionId))
		.leftJoin(abuseTargets, and(eq(abuseTargets.reportId, abuseReports.id), eq(abuseTargets.ordinal, 0)))
		.leftJoin(abuseEvents, eq(abuseEvents.id, latestProofEvent(db, abuseReports.id)))
		.where(and(eq(abuseReports.status, "awaiting_malware_proof"), reportId === undefined ? undefined : eq(abuseReports.id, reportId)))
		.orderBy(asc(abuseReports.createdAt), asc(abuseReports.id)).all()
		.map(({ submissionStatus, siteState, ...report }) => ({
			...report, availability: caseAvailability(report, submissionStatus, siteState),
		}));
}

export async function listReportsAwaitingMalwareProof() {
	return proofHolds(await getDb());
}

export function isProofHoldAvailable(tx: Transaction, reportId: bigint): boolean {
	const [hold] = proofHolds(tx, reportId);
	return Boolean(hold?.availability.available);
}

/** Check hold availability under a write lock and discard any queued polling job if the hold is no longer actionable. */
export async function ensureProofHoldAvailable(reportId: bigint): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const [hold] = proofHolds(tx, reportId);
			if (!hold) return false;
			if (!hold.availability.available) {
				discardQueuedJobIn(tx, proofJobKey(reportId));
				return false;
			}
			return true;
		},
		{ behavior: "immediate" },
	);
}

export function assertProofBypassAvailable(tx: Transaction, reportId: bigint) {
	const [hold] = proofHolds(tx, reportId);
	if (!hold) throw new OperatorActionError("The report changed meanwhile. Reload the page.");
	if (!hold.availability.available) {
		throw new OperatorActionError(hold.availability.reason === "site_unavailable"
			? "The reported site is no longer available. This report cannot be sent."
			: "The underlying case is no longer available. This report cannot be sent.");
	}
}
