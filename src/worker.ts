import sharp from "sharp";

import { getDb } from "./lib/db";
import { SubmissionsEntity } from "./lib/db/entities/submissions";
import { setEventHistoryEnabled } from "./lib/event/event_transport";
import { startAbuseWorker, stopAbuseWorker } from "./lib/abuse/worker";
import { startMailboxListener, stopMailboxListener } from "./lib/imap/listener";
import { startRelayBounceIntake, stopRelayBounceIntake } from "./lib/imap/maildir";
import { flushProductionErrors, reportProductionError, stopProductionErrorReporter } from "./lib/monitoring";
import { startWorkerMemoryMonitor } from "./lib/monitoring/memory";

// The standalone worker serves no SSE streams; do not retain streaming LLM chunks
// or full completed responses in the in-process event replay buffer.
setEventHistoryEnabled(false);
// Disable libvips's native operation cache and cap its thread pool so glibc
// malloc arenas and decoded image buffers do not accumulate in worker VmRSS.
sharp.cache(false);
sharp.concurrency(2);

let fatalExceptionHandling = false;
process.on("unhandledRejection", (reason) => {
	console.error("Worker unhandled promise rejection:", reason);
	void reportProductionError({ source: "worker", category: "unhandled_rejection", error: reason });
});
process.on("uncaughtException", (error) => {
	console.error("Worker uncaught exception:", error);
	if (fatalExceptionHandling) process.exit(1);
	fatalExceptionHandling = true;
	void reportProductionError({ source: "worker", category: "uncaught_exception", error })
		.then(() => flushProductionErrors(3_000))
		.finally(() => process.exit(1));
});

const stopMemoryMonitor = startWorkerMemoryMonitor({
	onHighRss: () => {
		void getDb().then((db) => db.$client.exec("PRAGMA shrink_memory")).catch(() => undefined);
	},
});

// An email analysis the last process died in is marked failed. Website visits
// are jobs of the reporting worker's visit queue: it resumes them on start.
try {
	const failed = await SubmissionsEntity.failRunningEmails();
	if (failed.length > 0) console.warn(`Marked ${failed.length} running email analyses as failed on startup.`);
} catch (err) {
	console.error("Failed to mark running email analyses as failed on startup:", err);
	void reportProductionError({ source: "worker", category: "startup", error: err, context: { step: "failRunningEmails" } });
}

const STALE_QUEUED_EMAIL_SWEEP_MS = 5 * 60_000;
const staleQueuedEmailSweep = setInterval(() => {
	void SubmissionsEntity.failStaleQueuedEmails()
		.then((failed) => {
			if (failed.length > 0) console.warn(`Marked ${failed.length} stale queued email analyses as failed.`);
		})
		.catch((err) => {
			console.error("Failed to sweep stale queued email analyses:", err);
			void reportProductionError({ source: "worker", category: "stale_email_sweep", error: err });
		});
}, STALE_QUEUED_EMAIL_SWEEP_MS);
staleQueuedEmailSweep.unref?.();

// The durable reporting worker files every confirmed report; the mailbox
// listener turns forwarded phishing mail into submissions and records provider
// replies. A misconfigured mailbox must not prevent the worker from booting.
try {
	await startAbuseWorker();
	console.log("Reporting worker started.");
} catch (err) {
	console.error("Reporting worker failed to start:", err);
	void reportProductionError({ source: "worker", category: "startup", error: err, context: { step: "startAbuseWorker" } });
}
try {
	if (!startMailboxListener()) console.warn("IMAP is not configured; mail intake and provider replies are disabled.");
	if (!startRelayBounceIntake()) console.warn("RELAY_BOUNCE_MAILDIR is not set; bounces of reports are not read.");
} catch (err) {
	console.error("Mailbox listener failed to start:", err);
	void reportProductionError({ source: "worker", category: "startup", error: err, context: { step: "startMailboxListener" } });
}

let shuttingDown = false;
const shutdown = async (signal: string) => {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`Worker received ${signal}, shutting down...`);
	clearInterval(staleQueuedEmailSweep);
	stopMemoryMonitor();
	await stopMailboxListener();
	await stopRelayBounceIntake();
	await stopAbuseWorker();
	await flushProductionErrors(3_000);
	stopProductionErrorReporter();
	process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
