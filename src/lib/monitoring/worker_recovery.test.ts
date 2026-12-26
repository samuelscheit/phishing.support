import { expect, test } from "bun:test";
import { dirname } from "node:path";

import { claimNextJob, enqueueJob } from "../abuse/persistence/jobs";
import { AbuseWorker } from "../abuse/worker";
import { BrowserUnavailableError } from "../browser/fabric";
import { getDb, resetDatabaseForTesting } from "../db";
import { useTemporaryDatabase } from "../db/test_helpers";
import { LlmRateLimitedError } from "../openai/rate_limit";
import { raceTimeout } from "../util/async";
import { readWorkerHealth } from "./worker_health";
import { observeWorker } from "./worker_heartbeat";

const { fileName } = useTemporaryDatabase();

test("claim errors are visible without fabricating a poll and clear after a successful retry", async () => {
	await enqueueJob({ jobType: "check_site_liveness" });
	const db = await getDb();
	db.$client.exec(`
		CREATE TEMP TRIGGER fail_claim BEFORE UPDATE OF status ON jobs WHEN NEW.status = 'running'
		BEGIN SELECT RAISE(ABORT, 'Claim rejected'); END
	`);
	const resumed = Promise.withResolvers<void>();
	const worker = new AbuseWorker({ pollMs: 20, processJob: async () => resumed.resolve() });
	const snapshot = () => worker.lanes().find(({ lane }) => lane === "liveness");
	try {
		await worker.start();
		await Bun.sleep(0);
		expect(snapshot()?.lastPollAt).toBeUndefined();
		expect(snapshot()?.lastError).toContain("Claim rejected");
		db.$client.exec("DROP TRIGGER fail_claim");
		await raceTimeout(resumed.promise, 1_000, () => new Error("Lane never recovered"));
		expect(snapshot()?.lastPollAt).toBeNumber();
		expect(snapshot()?.lastError).toBeUndefined();
	} finally {
		await worker.stop();
	}
});

test("the model cooldown shows a fully paused visit lane but still exposes eligible non-model mail work", async () => {
	await enqueueJob({ jobType: "visit_website" });
	const failed = Promise.withResolvers<void>();
	const worker = new AbuseWorker({
		pollMs: 200,
		visitConcurrency: 1,
		processJob: async () => {
			failed.resolve();
			throw new LlmRateLimitedError("HTTP 429", 60_000);
		},
	});

	const child = observeWorker();
	try {
		await worker.start();
		await raceTimeout(failed.promise, 1_000, () => new Error("Job was never claimed"));
		await Bun.sleep(0);
		const lanes = worker.lanes();
		const now = Date.now();
		const queued = await enqueueJob({ jobType: "retry_email_links", nextAttemptAt: new Date(now - 30_000) });
		await enqueueJob({ jobType: "analyze_email", nextAttemptAt: new Date(now - 90_000) });
		child.ipc({ state: "ready", readyAt: now, at: now, tasks: [], lanes });
		const health = await readWorkerHealth(now);
		expect(health.lanes.find(({ lane }) => lane === "visit")).toMatchObject({ state: "paused", pause: { reason: "model" } });
		expect(health.lanes.find(({ lane }) => lane === "mail")).toMatchObject({
			state: "waiting", pause: { reason: "model" }, oldest: { id: queued.id },
		});
	} finally {
		child.exited();
		await worker.stop();
	}
});

test("a browser outage shows the visit lane's deliberate pause without pausing intake", async () => {
	await enqueueJob({ jobType: "visit_website" });
	const failed = Promise.withResolvers<void>();
	const worker = new AbuseWorker({
		pollMs: 5,
		visitConcurrency: 1,
		processJob: async () => {
			failed.resolve();
			throw new BrowserUnavailableError(new Error("No browser"));
		},
	});

	try {
		await worker.start();
		await raceTimeout(failed.promise, 1_000, () => new Error("Job was never claimed"));
		await Bun.sleep(0); // settle the rejected handler
		const lanes = worker.lanes();
		const visit = lanes.find(({ lane }) => lane === "visit");
		expect(visit?.pause?.reason).toBe("browser");
		expect(visit?.pause?.until).toBeGreaterThan(Date.now());
		expect(visit?.filter).toBeUndefined();
		expect(lanes.find(({ lane }) => lane === "mail")?.pause).toBeUndefined();
	} finally {
		await worker.stop();
	}
});

test("the worker reports successful empty polls and active claims while a handler is still running", async () => {
	await enqueueJob({ jobType: "check_site_liveness" });
	const running = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const worker = new AbuseWorker({
		pollMs: 5,
		processJob: async () => {
			running.resolve();
			await release.promise;
		},
	});

	try {
		await worker.start();
		await raceTimeout(running.promise, 1_000, () => new Error("Job was never claimed"));
		const lanes = worker.lanes();
		expect(lanes.find(({ lane }) => lane === "liveness")).toMatchObject({
			lastPollAt: expect.any(Number), busy: 1, slots: 1,
		});
		expect(lanes.find(({ lane }) => lane === "mail")).toMatchObject({
			lastPollAt: expect.any(Number), busy: 0, slots: 2,
			filter: { jobTypes: ["analyze_email", "retry_email_links"], fairShare: { perKeyLimit: 1 } },
		});
	} finally {
		release.resolve();
		await worker.stop();
	}
});

test("a failed startup never latches ready and a retry recovers an expired lease", async () => {
	const job = await enqueueJob({ jobType: "check_site_liveness" });
	await claimNextJob("departed-child", -1);
	const recovered = Promise.withResolvers<bigint>();
	const worker = new AbuseWorker({
		pollMs: 5,
		processJob: async (job) => recovered.resolve(job.id),
	});

	await resetDatabaseForTesting();
	process.env.DB_FILE_NAME = dirname(fileName); // a directory is not a writable SQLite database
	try {
		await expect(worker.start()).rejects.toThrow();
	} finally {
		await resetDatabaseForTesting();
		process.env.DB_FILE_NAME = fileName;
	}

	try {
		await worker.start();
		expect(await raceTimeout(recovered.promise, 500, () => new Error("No resumed poll"))).toBe(job.id);
	} finally {
		await worker.stop();
	}
});
