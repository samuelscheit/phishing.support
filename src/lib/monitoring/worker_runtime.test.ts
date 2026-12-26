import { expect, test } from "bun:test";
import { startWorkerRuntime } from "./worker_runtime";
import { observeWorker, workerObservation } from "./worker_heartbeat";
import { raceTimeout } from "../util/async";

test("essential recovery failure exits the child even with a live timer and never starts optional work", async () => {
	const supervisor = observeWorker();
	const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
		import { startWorkerRuntime } from "./src/lib/monitoring/worker_runtime";
		const timer = setTimeout(() => process.exit(2), 5_000);
		await startWorkerRuntime({
			start: async () => { throw new Error("Cannot recover leases"); },
			stop: async () => {},
			lanes: () => [],
		}, { "Mailbox": () => process.exit(3) });
	`], {
		env: { NODE_ENV: "test", DB_FILE_NAME: ":memory:" },
		stderr: "pipe",
		ipc: supervisor.ipc,
	});

	expect(await child.exited).toBe(1);
	expect(await new Response(child.stderr).text()).toContain("Cannot recover leases");
	supervisor.exited("Child exited 1");
	expect(workerObservation()).toMatchObject({ state: "restarting", error: "Cannot recover leases" });
	supervisor.exited();
}, 8_000);

test("broken or unconfigured services do not block other startup tasks or their graceful shutdown", async () => {
	const active = new Set<string>();
	const stop = await startWorkerRuntime({
		start: async () => { active.add("Reporting"); },
		stop: async () => { active.delete("Reporting"); },
		lanes: () => [],
	}, {
		"Mailbox": () => { throw new Error("Missing mailbox"); },
		"Bounces": () => false,
		"Cleanup": async () => { throw new Error("Cannot sweep"); },
		"Notifications": () => {
			active.add("Notifications");
			return async () => {
				await Bun.sleep(1);
				active.delete("Notifications");
			};
		},
	});

	expect(active).toEqual(new Set(["Reporting", "Notifications"]));
	await stop();
	expect(active.size).toBe(0);
});

test("a failing stop cannot short-circuit the queue drain or notification shutdown", async () => {
	const drained = new Set<string>();
	const stop = await startWorkerRuntime({
		start: async () => {},
		stop: async () => { await Bun.sleep(5); drained.add("Reporting"); },
		lanes: () => [],
	}, {
		"Mailbox": () => () => { throw new Error("Mailbox disconnected"); },
		"Notifications": () => async () => { await Bun.sleep(1); drained.add("Notifications"); },
	});

	await stop();
	expect(drained).toEqual(new Set(["Reporting", "Notifications"]));
});

test("an unfinished one-off backfill does not delay readiness or graceful shutdown", async () => {
	const pending = Promise.withResolvers<void>();
	const started = startWorkerRuntime({
		start: async () => {},
		stop: async () => {},
		lanes: () => [],
	}, { "Campaign rules": () => pending.promise });
	try {
		await raceTimeout(started.then((stop) => stop()), 250, () => new Error("Waiting on a one-off backfill"));
	} finally {
		pending.resolve();
	}
});
