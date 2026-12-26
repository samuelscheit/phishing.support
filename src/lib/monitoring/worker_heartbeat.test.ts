import { expect, test } from "bun:test";
import { observeWorker, workerObservation, type WorkerHeartbeat, type WorkerMessage } from "./worker_heartbeat";
import { startWorkerRuntime } from "./worker_runtime";

test("late messages cannot resurrect an exited child and only replacement readiness clears the previous failure", () => {
	const ready: WorkerHeartbeat = { state: "ready", readyAt: 10, at: 20, lanes: [], tasks: [] };
	const first = observeWorker();
	first.exited("Child exited 1");
	first.ipc(ready);
	expect(workerObservation()).toMatchObject({ state: "restarting", error: "Child exited 1" });
	const replacement = observeWorker();
	expect(workerObservation()).toMatchObject({ state: "starting", error: "Child exited 1" });
	replacement.ipc({ ...ready, at: 40 });
	first.exited("Late exit");
	expect(workerObservation()).toMatchObject({ state: "ready", at: 40 });
	expect(workerObservation()).not.toHaveProperty("error");
	replacement.exited();
	expect(workerObservation()).toBeUndefined();
});

test("the supervisor receives readiness and the outcome of each independent optional startup", async () => {
	const child = observeWorker();
	const stop = await startWorkerRuntime({
		start: async () => {},
		stop: async () => {},
		lanes: () => [{ lane: "control", slots: 2, busy: 0, filter: { jobTypes: ["resolve_report"] } }],
	}, {
		"Mail": () => false,
		"Reports": () => () => {},
		"Icons": () => { throw new Error("Missing file"); },
	}, child.ipc);

	try {
		expect(workerObservation()).toMatchObject({
			state: "ready",
			at: expect.any(Number),
			lanes: [{ lane: "control", slots: 2, busy: 0 }],
			tasks: [
				{ name: "Mail", status: "disabled" },
				{ name: "Reports", status: "started" },
				{ name: "Icons", status: "failed", error: "Missing file" },
			],
		});
	} finally {
		await stop();
		child.exited();
	}
});

test("successive Bun heartbeats report a later empty poll and a backfill that finished after readiness", async () => {
	const supervisor = observeWorker();
	const snapshots: WorkerHeartbeat[] = [];
	const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
		import { startWorkerRuntime } from "./src/lib/monitoring/worker_runtime";
		setTimeout(() => process.exit(2), 10_000);
		let poll = 0;
		const stop = await startWorkerRuntime({
			start: async () => {},
			stop: async () => {},
			lanes: () => [{ lane: "link", busy: 0, slots: 1, lastPollAt: ++poll, filter: { jobTypes: ["link_campaign"] } }],
		}, { "Campaign rules": async () => 1 });
		process.on("message", async () => { await stop(); process.exit(0); });
	`], {
		env: { NODE_ENV: "test", DB_FILE_NAME: ":memory:" },
		ipc(message: WorkerMessage, process) {
			supervisor.ipc(message);
			if (message.state === "ready") snapshots.push(message);
			if (snapshots.length === 2) process.send("stop");
		},
	});

	try {
		expect(await child.exited).toBe(0);
		expect(snapshots[0]).toMatchObject({ lanes: [{ lastPollAt: 1 }], tasks: [{ status: "starting" }] });
		expect(workerObservation()).toMatchObject({ state: "ready", lanes: [{ lastPollAt: 2 }], tasks: [{ status: "completed" }] });
		expect(snapshots[1]!.at).toBeGreaterThan(snapshots[0]!.at);
	} finally {
		supervisor.exited();
	}
}, 15_000);
