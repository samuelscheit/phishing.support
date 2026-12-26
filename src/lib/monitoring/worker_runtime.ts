import { raceTimeout, startPeriodicTask } from "../util/async";
import { errorSummary } from "../util/error_text";
import { flushProductionErrors, reportProductionError } from "./index";
import type { WorkerLane, WorkerMessage, WorkerTask } from "./worker_heartbeat";

type Worker = { start(): Promise<void>; stop(): Promise<void>; lanes(): WorkerLane[] };
type Stop = () => Promise<void> | void;
type OptionalTask = () => Stop | false | Promise<number | void>;

/** The supervisor can recover the queue only if a failed child actually exits. */
export async function startWorkerRuntime(
	worker: Worker,
	optional: Record<string, OptionalTask>,
	send: (heartbeat: WorkerMessage) => void = (heartbeat) => process.send?.(heartbeat),
) {
	try {
		await worker.start();
	} catch (error) {
		console.error("Reporting worker failed to start:", error);
		try {
			send({ state: "failed", error: errorSummary(error), at: Date.now() });
			await raceTimeout(
				reportProductionError({ source: "worker", category: "startup", error }).then(() => flushProductionErrors()),
				3_000, () => new Error("Worker startup error reporting timed out."),
			);
		} finally {
			process.exit(1);
		}
	}
	// Each service gets its own failure boundary. A slow backfill cannot delay
	// another listener, the reporting lanes, or installation of signal handlers.
	const readyAt = Date.now();
	const services: { name: string; stop: Stop }[] = [{ name: "Reporting", stop: () => worker.stop() }];
	const tasks = Object.entries(optional).map(([name, start]) => {
		const task: WorkerTask = { name, status: "starting" };
		const failed = (error: unknown) => {
			task.status = "failed";
			task.error = errorSummary(error);
			console.error(`${name} failed to start: ${task.error}`);
			void reportProductionError({ source: "worker", category: "startup", error, context: { step: name } });
		};
		try {
			const result = start();
			if (typeof result === "function") {
				task.status = "started";
				services.push({ name, stop: result });
			} else if (result === false) {
				task.status = "disabled";
			} else {
				// One-shot queue backfills are idempotent and resume on the next boot.
				void result.then(() => { task.status = "completed"; }, failed);
			}
		} catch (error) {
			failed(error);
		}
		return task;
	});
	const stopHeartbeat = startPeriodicTask({
		runImmediately: true,
		intervalMs: 5_000,
		run: async () => send({ state: "ready", readyAt, at: Date.now(), lanes: worker.lanes(), tasks }),
		onError: (error) => console.error("Could not send worker heartbeat:", error),
	});

	return async () => {
		stopHeartbeat();
		await Promise.all(services.map(async ({ name, stop }) => {
			try {
				await stop();
			} catch (error) {
				console.error(`${name} failed to stop: ${errorSummary(error)}`);
				void reportProductionError({ source: "worker", category: "shutdown", error, context: { step: name } });
			}
		}));
	};
}
