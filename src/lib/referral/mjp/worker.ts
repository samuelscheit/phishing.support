import { expireUnapprovedReviews } from "./documents";
import { MjpRepository } from "./repository";
import { dispatchQueuedMjpSubmissions, keepAliveMjpSession, syncMjpMessages, type MjpServiceDependencies } from "./service";

/** Poll cadence for the lightweight background MJP scheduler (1 minute). */
const WORKER_POLL_MS = 60_000;
/** Keep-alive cadence while session is active (~8 minutes, well below MJP's inactivity timeout). */
export const MJP_KEEP_ALIVE_INTERVAL_MS = 8 * 60_000;
/** Outgoing/incoming message sync cadence while session is active (~5 minutes). */
export const MJP_SYNC_INTERVAL_MS = 5 * 60_000;

export type MjpWorkerTickResult = {
	keepAliveRan: boolean;
	dispatchedSent: number;
	dispatchedFailed: number;
	syncRan: boolean;
};

/**
 * Single deterministic MJP maintenance tick:
 * 1. If session is active and `lastKeepAliveAt` is older than `MJP_KEEP_ALIVE_INTERVAL_MS` (or expired by `absoluteTimeout`), pings keep-alive / marks expired.
 * 2. If session is still active, dispatches any operator-approved `queued` submissions.
 * 3. If session is still active and `lastIncomingSyncAt` is older than `MJP_SYNC_INTERVAL_MS`, syncs outgoing statuses & incoming count.
 */
export async function runMjpWorkerTick(
	deps: MjpServiceDependencies & { keepAliveIntervalMs?: number; syncIntervalMs?: number } = {},
): Promise<MjpWorkerTickResult> {
	const now = (deps.now ?? (() => new Date()))();
	const keepAliveIntervalMs = deps.keepAliveIntervalMs ?? MJP_KEEP_ALIVE_INTERVAL_MS;
	const syncIntervalMs = deps.syncIntervalMs ?? MJP_SYNC_INTERVAL_MS;

	await expireUnapprovedReviews(now).catch((error) => console.error("Could not release expired MJP reviews:", error));
	let session = await MjpRepository.getSessionRow();
	if (!session || session.status !== "active") {
		return { keepAliveRan: false, dispatchedSent: 0, dispatchedFailed: 0, syncRan: false };
	}

	let keepAliveRan = false;
	const elapsedSinceKeepAlive = session.lastKeepAliveAt ? now.getTime() - session.lastKeepAliveAt.getTime() : Number.POSITIVE_INFINITY;
	const pastAbsolute = session.absoluteTimeout !== null && now.getTime() >= session.absoluteTimeout;
	if (pastAbsolute || elapsedSinceKeepAlive >= keepAliveIntervalMs) {
		await keepAliveMjpSession(deps);
		keepAliveRan = true;
		session = await MjpRepository.getSessionRow();
	}

	if (!session || session.status !== "active") {
		return { keepAliveRan, dispatchedSent: 0, dispatchedFailed: 0, syncRan: false };
	}

	const dispatched = await dispatchQueuedMjpSubmissions(deps);
	session = await MjpRepository.getSessionRow();
	if (!session || session.status !== "active") {
		return { keepAliveRan, dispatchedSent: dispatched.sent, dispatchedFailed: dispatched.failed, syncRan: false };
	}

	let syncRan = false;
	const elapsedSinceSync = session.lastIncomingSyncAt ? now.getTime() - session.lastIncomingSyncAt.getTime() : Number.POSITIVE_INFINITY;
	if (elapsedSinceSync >= syncIntervalMs || dispatched.sent > 0) {
		await syncMjpMessages(deps).catch((error) => console.error("MJP message sync failed:", error));
		syncRan = true;
	}

	return {
		keepAliveRan,
		dispatchedSent: dispatched.sent,
		dispatchedFailed: dispatched.failed,
		syncRan,
	};
}

/**
 * Starts the periodic MJP keep-alive, queue-dispatch, and status-sync loop.
 * Passes never overlap. Returns the stop function (same pattern as `startFaviconRefresh`).
 */
export function startMjpWorker(): () => void {
	let running: Promise<void> | undefined;
	const pass = () => {
		if (running) return;
		running = runMjpWorkerTick()
			.then(() => undefined, (error) => console.error("MJP worker tick failed:", error))
			.finally(() => {
				running = undefined;
			});
	};
	const timer = setInterval(pass, WORKER_POLL_MS);
	timer.unref?.();
	pass();
	return () => {
		clearInterval(timer);
	};
}
