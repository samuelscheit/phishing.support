import type { JobClaimFilter } from "../abuse/persistence/jobs";
import type { JobLane } from "../abuse/worker/jobs";
import { envBool } from "../util/env";

/** Counts and scheduling facts only. No job payloads cross the IPC channel. */
export type WorkerLane = {
	lane: JobLane;
	slots: number;
	busy: number;
	lastPollAt?: number;
	lastError?: string;
	/** When a full lane last freed a slot or a full pause ended. */
	availableSince?: number;
	/** The exact filter a free slot could claim now. Absent for a full pause. */
	filter?: JobClaimFilter;
	pause?: { reason: "browser" | "model"; until: number };
};

export type WorkerTask = {
	name: string;
	status: "starting" | "started" | "completed" | "disabled" | "failed";
	error?: string;
};

export type WorkerHeartbeat = {
	state: "ready";
	readyAt: number;
	at: number;
	tasks: WorkerTask[];
	lanes: WorkerLane[];
};

export type WorkerMessage = WorkerHeartbeat | { state: "failed"; at: number; error: string };
type Observation = WorkerMessage | { state: "starting" | "restarting"; at: number; error?: string };

// The custom server and the Next route are bundled independently in the
// same Bun process. A module-local singleton would leave the route blind.
const host = globalThis as typeof globalThis & { __phishingWorker?: { current: Observation } };

export function embeddedWorkerDisabled() {
	return envBool("DISABLE_EMBEDDED_WORKER", false);
}

export function workerObservation() {
	return host.__phishingWorker?.current;
}

export function observeWorker() {
	const previous = workerObservation();
	const error = previous?.state === "restarting" ? previous.error : undefined;
	const instance: { current: Observation } = { current: { state: "starting", at: Date.now(), error } };
	host.__phishingWorker = instance;
	return {
		ipc(heartbeat: WorkerMessage) {
			if (instance.current.state === "restarting") return;
			instance.current = heartbeat;
		},
		exited(error?: string) {
			if (host.__phishingWorker !== instance) return;
			if (!error) {
				delete host.__phishingWorker;
				return;
			}
			const cause = instance.current.state === "failed" ? instance.current.error : error;
			instance.current = { state: "restarting", at: Date.now(), error: cause };
		},
	};
}
