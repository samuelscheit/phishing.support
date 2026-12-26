import { afterEach, expect, test } from "bun:test";
import { claimNextJob, enqueueJob, markJobUnknownExternalState } from "../abuse/persistence/jobs";
import { getDb } from "../db";
import { useTemporaryDatabase } from "../db/test_helpers";
import { readWorkerHealth } from "./worker_health";
import { observeWorker, type WorkerLane } from "./worker_heartbeat";

useTemporaryDatabase();

let child: ReturnType<typeof observeWorker> | undefined;
afterEach(() => {
	child?.exited();
	child = undefined;
});

const now = Date.now();
const lane: WorkerLane = {
	lane: "visit", slots: 2, busy: 0, lastPollAt: now - 120_000,
	filter: { jobTypes: ["visit_website"], fairShare: { perKeyLimit: 1 } },
};

function inspect(changes: Partial<WorkerLane> = {}) {
	child ??= observeWorker();
	child.ipc({ state: "ready", readyAt: now - 180_000, at: now, tasks: [], lanes: [{ ...lane, ...changes }] });
	return readWorkerHealth(now);
}

test("a development server without a supervisor and an intentionally disabled worker are distinct from a failed startup", async () => {
	const previous = process.env.DISABLE_EMBEDDED_WORKER;
	try {
		delete process.env.DISABLE_EMBEDDED_WORKER;
		expect((await readWorkerHealth()).state).toBe("unavailable");
		process.env.DISABLE_EMBEDDED_WORKER = "yes";
		expect((await readWorkerHealth()).state).toBe("disabled");
	} finally {
		if (previous === undefined) delete process.env.DISABLE_EMBEDDED_WORKER;
		else process.env.DISABLE_EMBEDDED_WORKER = previous;
	}
});

test("a missing heartbeat outranks a formerly busy lane and the next heartbeat restores live status", async () => {
	await inspect({ busy: 2 });
	const stale = await readWorkerHealth(now + 60_000);
	expect(stale.state).toBe("overdue");
	expect(stale.lanes[0]).toMatchObject({ state: "unknown", lastPollAt: now - 120_000 });
	child!.ipc({ state: "ready", readyAt: now - 180_000, at: now + 61_000, tasks: [], lanes: [lane] });
	expect((await readWorkerHealth(now + 61_000)).state).toBe("ready");
});

test("a queue read failure keeps the last worker signal visible without calling the queue idle", async () => {
	const db = await getDb();
	db.$client.exec("ALTER TABLE jobs RENAME TO offline_jobs");
	const health = await inspect();
	expect(health).toMatchObject({ state: "queue_unavailable", at: now, error: expect.stringContaining("jobs") });
	expect(health.lanes[0]).toMatchObject({ state: "unknown", lastPollAt: now - 120_000 });
	db.$client.exec("ALTER TABLE offline_jobs RENAME TO jobs");
	expect((await inspect()).state).toBe("ready");
});

test("idle lanes have no overdue work even when their next scheduled job was queued long ago", async () => {
	await enqueueJob({ jobType: "visit_website", nextAttemptAt: new Date(now + 1) });
	await enqueueJob({ jobType: "send_email", nextAttemptAt: new Date(now - 180_000) });

	const health = await inspect();
	expect(health.state).toBe("ready");
	expect(health.lanes[0]).toMatchObject({ state: "idle", lastPollAt: now - 120_000 });
	expect(health.lanes[0]?.oldest).toBeUndefined();
});

test("a long visit can occupy its slot for hours without masking a stalled free slot", async () => {
	expect((await inspect({ busy: 1 })).lanes[0]?.state).toBe("busy");
	const waiting = await enqueueJob({ jobType: "visit_website", nextAttemptAt: new Date(now - 90_000) });
	expect((await inspect({ busy: 2 })).lanes[0]).toMatchObject({
		state: "busy", oldest: { id: waiting.id },
	});
	expect((await inspect({ busy: 1 })).lanes[0]?.state).toBe("stalled");
});

test("the stall clock starts when capacity returns, even if the oldest job was already due", async () => {
	await enqueueJob({ jobType: "visit_website", nextAttemptAt: new Date(now - 90_000) });
	expect((await inspect({ availableSince: now - 59_999 })).lanes[0]?.state).toBe("waiting");
	expect((await inspect({ availableSince: now - 60_000 })).lanes[0]?.state).toBe("stalled");
});

test("a safe expired lease dates from expiry, and an ambiguous send is never counted as recoverable work", async () => {
	await enqueueJob({ jobType: "send_email", nextAttemptAt: new Date(now - 300_000) });
	const job = (await claimNextJob("old-worker", -90_000))!;
	const external = { lane: "external", filter: { jobTypes: ["send_email"] } } as const;
	expect((await inspect(external)).lanes[0]?.oldest).toEqual({
		id: job.id, jobType: "send_email", dueAt: job.leaseExpiresAt.getTime(), expiredLease: true,
	});
	await markJobUnknownExternalState({ jobId: job.id, owner: job.leaseOwner, error: "No delivery receipt" });
	expect((await inspect(external)).lanes[0]?.oldest).toBeUndefined();
});

test("a deliberate browser pause suspends all claims without pretending the lane polled", async () => {
	await enqueueJob({ jobType: "visit_website", nextAttemptAt: new Date(now - 90_000) });
	const pause = { reason: "browser", until: now + 30_000 } as const;
	const paused = (await inspect({ pause, filter: undefined })).lanes[0];
	expect(paused).toMatchObject({ state: "paused", pause, lastPollAt: now - 120_000 });
	expect(paused?.oldest).toBeUndefined();
});

test("a stale poll and overdue work stall a lane only when its work really is eligible", async () => {
	await enqueueJob({ jobType: "visit_website", serialKey: "site:blocked", fairKey: "flood" });
	await claimNextJob("peer", 120_000);
	const old = new Date(now - 150_000);
	await enqueueJob({ jobType: "visit_website", serialKey: "site:blocked", fairKey: "free", nextAttemptAt: old });
	await enqueueJob({ jobType: "visit_website", serialKey: "site:free", fairKey: "flood", nextAttemptAt: old });
	expect((await inspect()).lanes[0]?.state).toBe("idle");

	const waiting = await enqueueJob({ jobType: "visit_website", fairKey: "free", nextAttemptAt: new Date(now - 70_000) });
	await enqueueJob({ jobType: "visit_website", nextAttemptAt: new Date(now - 10_000) });
	expect((await inspect()).lanes[0]).toMatchObject({
		state: "stalled", oldest: { id: waiting.id, jobType: "visit_website", dueAt: now - 70_000 },
	});
	expect((await inspect({ lastPollAt: now })).lanes[0]?.state).toBe("waiting");
	expect((await claimNextJob("worker", 120_000, lane.filter))?.id).toBe(waiting.id);
});
