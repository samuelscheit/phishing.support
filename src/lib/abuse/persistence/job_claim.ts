import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { jobs } from "../schema";
import type { JobClaimFilter } from "./jobs";

/** A job holds its serial and fair-share keys only while the lease is live. */
function liveRunning(alias: "busy" | "peer", at: number) {
	const table = sql.raw(alias);
	return sql`${table}.status = 'running' and ${table}.lease_expires_at > ${at}`;
}

/** One eligibility predicate for both atomic claims and read-only queue diagnostics. */
export function claimableJobs(filter: JobClaimFilter, timestamp: Date) {
	const at = timestamp.getTime();
	const types = filter.jobTypes?.length ? [...filter.jobTypes] : undefined;
	const peerTypes = types ? sql` and peer.job_type in (${sql.join(types.map((type) => sql`${type}`), sql`, `)})` : sql``;
	const serialFree = sql`("jobs"."serial_key" is null or not exists (select 1 from jobs as busy where busy.serial_key = "jobs"."serial_key" and busy.id <> "jobs"."id" and ${liveRunning("busy", at)}))`;
	const keyLoad = sql<number>`(select count(*) from jobs as peer where peer.fair_key = "jobs"."fair_key" and peer.id <> "jobs"."id" and ${liveRunning("peer", at)}${peerTypes})`;
	const { fairShare } = filter;
	const where = and(
		or(
			and(eq(jobs.status, "queued"), lte(jobs.nextAttemptAt, timestamp)),
			and(eq(jobs.status, "running"), lte(jobs.leaseExpiresAt, timestamp), eq(jobs.unknownExternalState, false)),
		),
		types ? inArray(jobs.jobType, types) : undefined,
		serialFree,
		fairShare ? sql`${keyLoad} < ${fairShare.perKeyLimit}` : undefined,
	);
	return { where, orderBy: [...(fairShare ? [asc(keyLoad)] : []), asc(jobs.nextAttemptAt), asc(jobs.createdAt)] };
}
