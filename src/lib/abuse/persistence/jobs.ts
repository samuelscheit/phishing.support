import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, like, lte, ne, notLike } from "drizzle-orm";

import { getDb, type DbExecutor } from "../../db";
import { generateId, idList } from "../../db/ids";
import {
	jobs,
	type Job,
	type JobStatus,
	type JobType,
} from "../schema";
import { now, recordEvent } from "./shared";
import { claimableJobs } from "./job_claim";

export type NewJob = {
	jobType: JobType;
	/** The report the job works for; a website visit belongs to a case, not a report. */
	reportId?: bigint;
	routeId?: bigint;
	runId?: bigint;
	payload?: Record<string, unknown>;
	dedupeKey?: string;
	/** The share it counts against in a fair-share lane. */
	fairKey?: string;
	/** At most one job per key runs at once; a route's jobs default to `route:<id>`. */
	serialKey?: string;
	nextAttemptAt?: Date;
};

/** The serial key of a job: its own, else its provider route's, so a route never runs two jobs at once. */
function serialKeyOf(params: Pick<NewJob, "serialKey" | "routeId">): string | undefined {
	return params.serialKey ?? (params.routeId === undefined ? undefined : `route:${params.routeId.toString()}`);
}

/** Routine lifecycle events skipped for high-frequency correspondence polling to keep `abuse_events` bounded. */
const QUIET_POLL_LIFECYCLE_EVENTS = new Set(["job.queued", "job.claimed", "job.completed"]);

/**
 * A job's lifecycle event on its report's audit trail. A job without a report
 * (a website visit) has no trail there: its case records its runs and retries.
 */
function recordJobEvent(
	tx: DbExecutor,
	job: { id: bigint; jobType?: JobType; reportId?: bigint | null; routeId?: bigint | null; runId?: bigint | null },
	eventType: string,
	data?: Record<string, unknown>,
): void {
	if (job.reportId === undefined || job.reportId === null) return;
	if (job.jobType === "poll_provider_correspondence" && QUIET_POLL_LIFECYCLE_EVENTS.has(eventType)) return;
	recordEvent(tx, { reportId: job.reportId, routeId: job.routeId ?? undefined, runId: job.runId ?? undefined, jobId: job.id, eventType, ...(data ? { data } : {}) });
}

/** Insert a queued job and its `job.queued` event inside the caller's transaction. */
export function insertQueuedJob(tx: DbExecutor, params: NewJob, eventData: Record<string, unknown> = {}): Job {
	const id = generateId();
	const timestamp = now();
	tx.insert(jobs)
		.values({
			id,
			jobType: params.jobType,
			reportId: params.reportId,
			routeId: params.routeId,
			runId: params.runId,
			payload: params.payload ?? {},
			dedupeKey: params.dedupeKey,
			fairKey: params.fairKey,
			serialKey: serialKeyOf(params),
			status: "queued",
			retryCount: 0,
			nextAttemptAt: params.nextAttemptAt ?? timestamp,
			unknownExternalState: false,
			createdAt: timestamp,
			updatedAt: timestamp,
		})
		.run();
	recordJobEvent(tx, { id, ...params }, "job.queued", { jobType: params.jobType, ...eventData });
	return tx.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

/** The job under a dedupe key that is still queued or running (or awaits reconciliation). */
export function activeJobByDedupeKey(tx: DbExecutor, dedupeKey: string, except?: bigint): Job | undefined {
	return tx
		.select()
		.from(jobs)
		.where(
			and(
				eq(jobs.dedupeKey, dedupeKey),
				inArray(jobs.status, ["queued", "running", "unknown_external_state"]),
				...(except === undefined ? [] : [ne(jobs.id, except)]),
			),
		)
		.get();
}

export async function enqueueJob(params: NewJob & {
	/** The running job that queues its own successor; it does not count as a duplicate. */
	successorOf?: bigint;
	/** A queued duplicate due later than `nextAttemptAt` is brought forward to it, instead of left as it is. */
	advance?: boolean;
}): Promise<Job> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const { successorOf, advance, ...job } = params;
			if (job.dedupeKey) {
				const existing = activeJobByDedupeKey(tx, job.dedupeKey, successorOf);
				if (existing && advance && job.nextAttemptAt && existing.status === "queued" && existing.nextAttemptAt > job.nextAttemptAt) {
					tx.update(jobs).set({ nextAttemptAt: job.nextAttemptAt, updatedAt: now() }).where(eq(jobs.id, existing.id)).run();
					return { ...existing, nextAttemptAt: job.nextAttemptAt };
				}
				if (existing) return existing;
			}
			return insertQueuedJob(tx, job);
		},
		{ behavior: "immediate" }
	);
}

/**
 * Queue a job under its dedupe key, replacing the one still waiting there
 * (its payload, keys and due time become these): the newest request for the
 * same work wins. A running job under the key is no duplicate; it may be the
 * one that queues its successor.
 */
export async function replaceQueuedJob(params: NewJob & { dedupeKey: string }): Promise<Job> {
	return (await getDb()).transaction((tx) => replaceQueuedJobIn(tx, params), { behavior: "immediate" });
}

export function replaceQueuedJobIn(tx: DbExecutor, params: NewJob & { dedupeKey: string }): Job {
	const waiting = tx.select().from(jobs).where(and(eq(jobs.dedupeKey, params.dedupeKey), eq(jobs.status, "queued"))).get();
	if (!waiting) return insertQueuedJob(tx, params);
	const changes = {
		payload: params.payload ?? {},
		fairKey: params.fairKey ?? null,
		serialKey: serialKeyOf(params) ?? null,
		nextAttemptAt: params.nextAttemptAt ?? now(),
		retryCount: 0,
		waitingSince: null,
		updatedAt: now(),
	};
	tx.update(jobs).set(changes).where(eq(jobs.id, waiting.id)).run();
	return { ...waiting, ...changes };
}

/** The newest job ever queued under a dedupe key, in any state. */
export async function latestJobByDedupeKey(dedupeKey: string): Promise<Job | undefined> {
	const db = await getDb();
	return db.select().from(jobs).where(eq(jobs.dedupeKey, dedupeKey)).orderBy(desc(jobs.createdAt), desc(jobs.id)).limit(1).get();
}

/** Delete the job still waiting under a dedupe key: work that is no longer wanted. */
export async function discardQueuedJob(dedupeKey: string): Promise<boolean> {
	return discardQueuedJobIn(await getDb(), dedupeKey);
}

export function discardQueuedJobIn(tx: DbExecutor, dedupeKey: string): boolean {
	return tx.delete(jobs).where(and(eq(jobs.dedupeKey, dedupeKey), eq(jobs.status, "queued"))).returning({ id: jobs.id }).all().length > 0;
}

/**
 * Drop the jobs still waiting under a dedupe-key prefix, except those under
 * `keep`: work a newer batch makes pointless (an older sweep's relinks once
 * the rules changed again). Running and finished jobs stay on record.
 */
export async function discardQueuedJobs(prefix: string, keep: string): Promise<number> {
	const db = await getDb();
	return db.delete(jobs)
		.where(and(eq(jobs.status, "queued"), like(jobs.dedupeKey, `${prefix}%`), notLike(jobs.dedupeKey, `${keep}%`)))
		.returning({ id: jobs.id })
		.all().length;
}

/** Whether any job, in any state, was ever queued under this dedupe key. */
export async function hasJob(dedupeKey: string): Promise<boolean> {
	const db = await getDb();
	return Boolean(db.select({ id: jobs.id }).from(jobs).where(eq(jobs.dedupeKey, dedupeKey)).get());
}

/** The report's jobs still waiting to run, soonest first. */
export async function listQueuedJobsForReport(reportId: bigint | readonly bigint[]): Promise<Array<Pick<Job, "jobType" | "reportId" | "routeId" | "dedupeKey" | "nextAttemptAt">>> {
	const db = await getDb();
	return db
		.select({ jobType: jobs.jobType, reportId: jobs.reportId, routeId: jobs.routeId, dedupeKey: jobs.dedupeKey, nextAttemptAt: jobs.nextAttemptAt })
		.from(jobs)
		.where(and(inArray(jobs.reportId, idList(reportId)), eq(jobs.status, "queued")))
		.orderBy(asc(jobs.nextAttemptAt))
		.all();
}

/** The report's queued or currently running jobs, soonest first: what the case page says is happening or happens next. */
export async function listActiveJobsForReport(reportId: bigint | readonly bigint[]): Promise<Array<Pick<Job, "jobType" | "status" | "reportId" | "routeId" | "dedupeKey" | "nextAttemptAt">>> {
	const db = await getDb();
	return db
		.select({ jobType: jobs.jobType, status: jobs.status, reportId: jobs.reportId, routeId: jobs.routeId, dedupeKey: jobs.dedupeKey, nextAttemptAt: jobs.nextAttemptAt })
		.from(jobs)
		.where(and(inArray(jobs.reportId, idList(reportId)), inArray(jobs.status, ["queued", "running"])))
		.orderBy(asc(jobs.nextAttemptAt))
		.all();
}

/** The reports a job of this type waits to run for, each once. */
export async function listReportsWithQueuedJob(jobType: JobType): Promise<bigint[]> {
	const db = await getDb();
	return db
		.selectDistinct({ reportId: jobs.reportId })
		.from(jobs)
		.where(and(eq(jobs.jobType, jobType), eq(jobs.status, "queued")))
		.all()
		.flatMap(({ reportId }) => (reportId === null ? [] : [reportId]));
}

/**
 * Bring every queued job of `jobType` for `reportId` forward to `nextAttemptAt`
 * (when currently due later), optionally updating its payload in the same
 * transaction. Returns the number of jobs updated.
 */
export async function advanceQueuedJobsForReport(
	reportId: bigint,
	jobType: JobType,
	nextAttemptAt: Date,
	updatePayload?: (payload: Record<string, unknown>) => Record<string, unknown>,
): Promise<number> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const waiting = tx
				.select()
				.from(jobs)
				.where(and(eq(jobs.reportId, reportId), eq(jobs.jobType, jobType), eq(jobs.status, "queued")))
				.all();
			let updated = 0;
			for (const job of waiting) {
				const earlier = job.nextAttemptAt > nextAttemptAt;
				const nextPayload = updatePayload ? updatePayload(job.payload ?? {}) : job.payload;
				if (!earlier && !updatePayload) continue;
				tx.update(jobs)
					.set({
						...(earlier ? { nextAttemptAt } : {}),
						...(updatePayload ? { payload: nextPayload } : {}),
						updatedAt: now(),
					})
					.where(eq(jobs.id, job.id))
					.run();
				updated++;
			}
			return updated;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Enqueue a lifecycle job exactly once, including across completed and failed
 * executions. This is for immutable source events such as a provider message;
 * recurring jobs must continue to use `enqueueJob`'s active-only dedupe.
 */
export async function enqueueJobOnce(params: NewJob & { dedupeKey: string }): Promise<Job> {
	return (await getDb()).transaction((tx) => enqueueJobOnceIn(tx, params), { behavior: "immediate" });
}

export function enqueueJobOnceIn(tx: DbExecutor, params: NewJob & { dedupeKey: string }): Job {
	const existing = tx.select().from(jobs).where(eq(jobs.dedupeKey, params.dedupeKey)).get();
	return existing ?? insertQueuedJob(tx, params, { lifetimeDedupe: true });
}

export type JobClaimFilter = {
	/** Restrict a lane to a concrete set of job types. */
	readonly jobTypes?: readonly JobType[];
	/**
	 * Share the lane between fair keys: a key never holds more than
	 * `perKeyLimit` running jobs, and of the due jobs the one whose key runs
	 * the fewest goes first, oldest first among equals. One reporter's flood
	 * then waits behind everyone else's next job instead of in front of it.
	 */
	readonly fairShare?: { readonly perKeyLimit: number };
};

/** A worker can take over its own interrupted email. Fence the attempt independently of the worker name. */
const requiresClaimToken = (type: JobType) => type === "analyze_email" || type === "retry_email_links";

function ownsClaim(job: Pick<Job, "jobType" | "leaseOwner" | "leaseExpiresAt" | "status">, owner: string): boolean {
	return job.status === "running" && job.leaseOwner === owner
		&& (!requiresClaimToken(job.jobType) || (job.leaseExpiresAt?.getTime() ?? 0) > Date.now());
}

export type ClaimedJob = Job & { leaseOwner: string; leaseExpiresAt: Date };

/**
 * Atomically lease one due job. Use the returned leaseOwner to renew or settle.
 * A job whose serial key another job holds
 * (one per provider route, one visit per site group) waits; in a fair-share
 * lane, keys take turns (`JobClaimFilter.fairShare`).
 */
export async function claimNextJob(owner: string, leaseMs: number, filter: JobClaimFilter = {}): Promise<ClaimedJob | undefined> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const timestamp = now();
			const { where, orderBy } = claimableJobs(filter, timestamp);
			const candidate = tx
				.select()
				.from(jobs)
				.where(where)
				.orderBy(...orderBy)
				.limit(1)
				.get();
			if (!candidate) return undefined;
			const leaseOwner = requiresClaimToken(candidate.jobType) ? `${owner}:${randomUUID()}` : owner;
			const lease = { status: "running", leaseOwner, leaseExpiresAt: new Date(timestamp.getTime() + leaseMs), updatedAt: timestamp } as const;
			tx.update(jobs).set(lease).where(eq(jobs.id, candidate.id)).run();
			recordJobEvent(tx, candidate, "job.claimed", { owner });
			return { ...candidate, ...lease };
		},
		{ behavior: "immediate" }
	);
}

export async function renewJobLease(jobId: bigint, owner: string, leaseMs: number): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const job = tx.select({ status: jobs.status, leaseOwner: jobs.leaseOwner, leaseExpiresAt: jobs.leaseExpiresAt, jobType: jobs.jobType })
				.from(jobs).where(eq(jobs.id, jobId)).get();
			if (!job || !ownsClaim(job, owner)) return false;
			tx.update(jobs)
				.set({ leaseExpiresAt: new Date(Date.now() + leaseMs), updatedAt: now() })
				.where(eq(jobs.id, jobId))
				.run();
			return true;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Settle the job `owner` holds: set what `changes` says and record `eventType`.
 * A job another worker took over in the meantime is left alone.
 */
function settleOwnedJob(
	jobId: bigint,
	owner: string,
	changes: (job: Job, tx: DbExecutor) => Partial<typeof jobs.$inferInsert>,
	event: (job: Job) => { eventType: string; data?: Record<string, unknown> },
): Promise<void> {
	return getDb().then((db) => db.transaction(
		(tx) => {
			const job = tx.select().from(jobs).where(eq(jobs.id, jobId)).get();
			if (!job || !ownsClaim(job, owner)) return;
			tx.update(jobs).set({ leaseOwner: null, leaseExpiresAt: null, ...changes(job, tx), updatedAt: now() }).where(eq(jobs.id, jobId)).run();
			const { eventType, data } = event(job);
			recordJobEvent(tx, job, eventType, data);
		},
		{ behavior: "immediate" },
	));
}

export async function completeJob(jobId: bigint, owner: string): Promise<void> {
	await settleOwnedJob(jobId, owner, () => ({ status: "completed", unknownExternalState: false }), () => ({ eventType: "job.completed" }));
}

/** Settle a claimed job without running it: the work it stood for was withdrawn (`reason`). */
export async function skipJob(jobId: bigint, owner: string, reason: string): Promise<void> {
	await settleOwnedJob(jobId, owner, () => ({ status: "completed", unknownExternalState: false }), () => ({ eventType: "job.skipped", data: { reason } }));
}

type RequeueParams = { jobId: bigint; owner: string; error: string; afterMs: number };

/** Queue a failed job again; its failure spends one of its attempts. */
export async function retryJob(params: RequeueParams): Promise<void> {
	await requeueJob(params, "job.retried", 1);
}

/**
 * Queue a job again that could not run because something it needs was not
 * there yet (no browser): it did no work, so it spends none of its attempts.
 * Its first deferral starts its wait (`waitingSince`).
 */
export async function deferJob(params: RequeueParams): Promise<void> {
	await requeueJob(params, "job.deferred", 0, (job) => ({ waitingSince: job.waitingSince ?? now() }));
}

async function requeueJob(
	params: RequeueParams,
	eventType: "job.retried" | "job.deferred",
	attempts: 0 | 1,
	changes: (job: Job) => Partial<typeof jobs.$inferInsert> = () => ({}),
): Promise<void> {
	await settleOwnedJob(
		params.jobId,
		params.owner,
		(job) => ({ status: "queued", retryCount: job.retryCount + attempts, nextAttemptAt: new Date(Date.now() + params.afterMs), lastError: params.error, ...changes(job) }),
		(job) => ({ eventType, data: { retryCount: job.retryCount + attempts, error: params.error } }),
	);
}

export async function markJobUnknownExternalState(params: { jobId: bigint; owner: string; error: string }): Promise<void> {
	await settleOwnedJob(
		params.jobId,
		params.owner,
		() => ({ status: "unknown_external_state", unknownExternalState: true, lastError: params.error }),
		() => ({ eventType: "job.unknown_external_state", data: { error: params.error } }),
	);
}

/** Finish a retry-exhausted local job without misrepresenting it as an external ambiguity. */
export async function failJob(params: {
	jobId: bigint;
	owner: string;
	error: string;
	/** Complete the associated case under the same ownership check and transaction. */
	onFailure?: (tx: DbExecutor, job: Job, reason: string) => void;
}): Promise<void> {
	await settleOwnedJob(
		params.jobId,
		params.owner,
		(job, tx) => {
			params.onFailure?.(tx, job, params.error);
			return { status: "failed", lastError: params.error };
		},
		(job) => ({ eventType: "job.failed", data: { error: params.error, retryCount: job.retryCount } }),
	);
}

export async function recoverStaleJobs(): Promise<number> {
	const db = await getDb();
	const timestamp = now();
	return db.transaction(
		(tx) => {
			const stale = tx
				.select()
				.from(jobs)
				.where(and(eq(jobs.status, "running"), lte(jobs.leaseExpiresAt, timestamp)))
				.all();
			for (const job of stale) {
				const status: JobStatus = job.unknownExternalState ? "unknown_external_state" : "queued";
				tx.update(jobs)
					.set({ status, leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: timestamp, updatedAt: timestamp })
					.where(eq(jobs.id, job.id))
					.run();
				recordJobEvent(tx, job, job.unknownExternalState ? "job.recovery_requires_reconciliation" : "job.lease_recovered");
			}
			return stale.length;
		},
		{ behavior: "immediate" }
	);
}
