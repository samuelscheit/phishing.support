import { sql } from "drizzle-orm";
import { claimableJobs } from "../abuse/persistence/job_claim";
import { jobs, type JobType } from "../abuse/schema";
import { getDb, type DbExecutor } from "../db";
import { MINUTE_MS } from "../util/date_time";
import { errorSummary } from "../util/error_text";
import { embeddedWorkerDisabled, workerObservation, type WorkerLane, type WorkerTask } from "./worker_heartbeat";

export type LaneHealth = WorkerLane & {
	state: "idle" | "waiting" | "busy" | "paused" | "stalled" | "unknown";
	oldest?: { id: bigint; jobType: JobType; dueAt: number; expiredLease: boolean };
};

export type WorkerHealth = {
	state: "starting" | "failed" | "restarting" | "unavailable" | "disabled" | "ready" | "overdue" | "queue_unavailable";
	now: number;
	at?: number;
	readyAt?: number;
	error?: string;
	lanes: LaneHealth[];
	tasks: WorkerTask[];
};

function inspectLane(db: DbExecutor, lane: WorkerLane, now: number, readyAt: number): LaneHealth {
	if (!lane.filter) return { ...lane, state: "paused", oldest: undefined };
	// Fair-share scheduling can choose a newer job next. Show the oldest
	// eligible one, including safe recoveries from the moment the lease expired.
	const expiredLease = sql`${jobs.status} = 'running'`.mapWith(Boolean);
	const due = sql`case when ${expiredLease} then ${jobs.leaseExpiresAt} else ${jobs.nextAttemptAt} end`.mapWith(Number);
	const oldest = db.select({ id: jobs.id, jobType: jobs.jobType, dueAt: due, expiredLease })
		.from(jobs).where(claimableJobs(lane.filter, new Date(now)).where)
		.orderBy(due, jobs.id).limit(1).get();
	const watchingSince = Math.max(readyAt, lane.lastPollAt ?? 0, lane.availableSince ?? 0, oldest?.dueAt ?? 0);
	const stalled = oldest && lane.busy < lane.slots && now - watchingSince >= MINUTE_MS;
	const state = stalled ? "stalled" : lane.busy ? "busy" : oldest ? "waiting" : "idle";
	return { ...lane, state, oldest };
}

export async function readWorkerHealth(now = Date.now()): Promise<WorkerHealth> {
	const observation = workerObservation();
	if (!observation) return { state: embeddedWorkerDisabled() ? "disabled" : "unavailable", now, lanes: [], tasks: [] };
	if (observation.state !== "ready") return { ...observation, now, lanes: [], tasks: [] };
	// A stale claim filter may still exclude work whose cooldown has ended.
	const unknown = () => observation.lanes.map((lane): LaneHealth => ({ ...lane, state: "unknown" }));
	if (now - observation.at >= MINUTE_MS) return { ...observation, now, state: "overdue", lanes: unknown() };
	try {
		const db = await getDb();
		const lanes = db.transaction((tx) => observation.lanes.map((lane) => inspectLane(tx, lane, now, observation.readyAt)));
		return { ...observation, now, lanes };
	} catch (error) {
		return { ...observation, now, state: "queue_unavailable", error: errorSummary(error), lanes: unknown() };
	}
}
