import { sleep } from "./sleep";

/**
 * Turns at most one per `intervalMs`, in the order they were asked for: how
 * a process keeps to an API's per-minute quota however many jobs call it.
 * `signal` gives up the wait (the turn is still spent).
 */
export function spacedTurns(intervalMs: number): (signal?: AbortSignal) => Promise<void> {
	let next = 0;
	return async (signal) => {
		const now = Date.now();
		const at = Math.max(now, next);
		next = at + intervalMs;
		if (at > now) await sleep(at - now, signal);
		signal?.throwIfAborted();
	};
}
