import { getDb } from "../db";
import { smtpTransport } from "../mail/config";
import { startPeriodicTask } from "../util/async";
import { notificationSender } from "./config";
import { deliverNext, type DeliveryOptions } from "./delivery";
import { currentObservation, dueSubscriptions, recordObservation, type CurrentObservation } from "./milestones";
import { purgeExpired } from "./subscriptions";

export async function processNotifications(options: DeliveryOptions, signal?: AbortSignal) {
	const db = await getDb();
	const now = options.now ?? new Date();
	db.transaction((tx) => purgeExpired(tx, now), { behavior: "immediate" });
	for (let i = 0; i < 25 && !signal?.aborted; i++) {
		if (!await deliverNext(db, options)) break;
	}

	const observations = new Map<bigint, Promise<CurrentObservation | null>>();
	for (const due of await dueSubscriptions(now)) {
		if (signal?.aborted) break;
		const observation = observations.get(due.submissionId) ?? currentObservation(due).catch(() => {
			console.warn("Case updates deferred because the current case could not be read.");
			return null;
		});
		observations.set(due.submissionId, observation);
		if (await recordObservation(due, await observation, now) && !signal?.aborted) await deliverNext(db, options, due.id);
	}
}

let stop: (() => Promise<void>) | undefined;

/** Optional worker lane. All SMTP state and pending work live in SQLite. */
export function startNotificationWorker(options?: DeliveryOptions): boolean {
	if (stop) return true;
	if (!options) {
		const sender = notificationSender();
		const transport = sender && smtpTransport();
		if (!transport || !sender) return false;
		options = { ...sender, transport };
	}
	const controller = new AbortController();
	let running: Promise<void> | undefined;
	const cancel = startPeriodicTask({
		runImmediately: true,
		intervalMs: 15_000,
		run: () => (running = processNotifications(options, controller.signal)),
		onError: () => console.error("Case update processing failed. The worker will check for pending updates again."),
	});
	stop = async () => {
		cancel();
		controller.abort();
		await running?.catch(() => undefined);
	};
	return true;
}

export async function stopNotificationWorker(): Promise<void> {
	await stop?.();
	stop = undefined;
}
