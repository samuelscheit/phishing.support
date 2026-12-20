import { startPeriodicTask } from "../../util/async";
import { downloadPipelineConfigFromEnvironment } from "./pipeline";
import { purgeExpiredSamples, type PurgeResult } from "./sample_purge";

/** How often the purge runs. Retention is measured in days, so an hourly pass is ample. */
const SAMPLE_PURGE_INTERVAL_MS = 60 * 60_000;

/**
 * Run one purge pass with the configured store root and retention. With no store
 * configured there is nothing to delete, and the pass returns without touching disk.
 */
async function runSamplePurge(now: Date = new Date()): Promise<PurgeResult> {
	const config = downloadPipelineConfigFromEnvironment();
	if (!config.storeRoot) return { removed: 0, kept: 0, skipped: 0 };
	return purgeExpiredSamples({ root: config.storeRoot, now, retentionMs: config.retentionMs });
}

/**
 * Start a recurring purge owned by the caller. A pass that fails is reported through
 * `onError` and never stops the schedule, so one bad file cannot disable retention.
 * The returned function stops the schedule and waits for no pass in flight to finish
 * writing, because each pass only removes whole files.
 */
export function startSamplePurgeSchedule(options: {
	intervalMs?: number;
	run?: () => Promise<PurgeResult>;
	onError?: (error: unknown) => void;
} = {}): () => void {
	return startPeriodicTask({
		intervalMs: options.intervalMs ?? SAMPLE_PURGE_INTERVAL_MS,
		run: options.run ?? (() => runSamplePurge()),
		onError: options.onError ?? ((error) => console.error("Sample purge failed:", error)),
	});
}
