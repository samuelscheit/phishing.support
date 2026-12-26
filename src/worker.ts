import sharp from "sharp";

import { ensureMalwareProofChecks } from "./lib/abuse/approval/malware_proof";
import { ensureOriginHostDisclosureJobs } from "./lib/abuse/origin/disclosure";
import { ensureOriginDiscoveries } from "./lib/abuse/origin/discovery";
import { cleanupUnproductiveWatchSubmissions } from "./lib/abuse/origin/redirector_watch";
import { AbuseWorker } from "./lib/abuse/worker";
import { ensureCorrespondencePolls } from "./lib/abuse/worker/correspondence";
import { ensureRelayRefusalResends } from "./lib/abuse/worker/email";
import { ensureDecisionFollowUps } from "./lib/abuse/worker/mail";
import { ensureReceiptLookups } from "./lib/abuse/worker/receipt";
import { enqueueBrandReportSweep } from "./lib/brand_report/job";
import { isCtTailerEnabled, startCtTailer } from "./lib/campaign/ct_tailer";
import { isNrdWatcherEnabled, startNrdWatcher } from "./lib/campaign/nrd_watcher";
import { enqueueRulesSweep } from "./lib/campaign/sweep";
import { getDb } from "./lib/db";
import { startOrphanBlobPurgeSchedule } from "./lib/db/compact_storage";
import { setEventHistoryEnabled } from "./lib/event/event_transport";
import { startSamplePurgeSchedule } from "./lib/exfiltration/downloads/sample_purge_job";
import { startFaviconRefresh } from "./lib/favicon/refresh";
import { startMailboxListener, stopMailboxListener } from "./lib/imap/listener";
import { startRelayBounceIntake, stopRelayBounceIntake } from "./lib/imap/maildir";
import { ensureLivenessChecks } from "./lib/liveness/schedule";
import { flushProductionErrors, reportProductionError, stopProductionErrorReporter } from "./lib/monitoring";
import { startWorkerMemoryMonitor } from "./lib/monitoring/memory";
import { startWorkerRuntime } from "./lib/monitoring/worker_runtime";
import { startNotificationWorker, stopNotificationWorker } from "./lib/notifications/worker";
import { startMjpWorker } from "./lib/referral/mjp/worker";
import { ensureXAdsSweep } from "./lib/x_ads/sweep";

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

const stopWorker = await startWorkerRuntime(new AbuseWorker(), {
	"IMAP intake": () => startMailboxListener() && stopMailboxListener,
	"Relay bounces": () => startRelayBounceIntake() && stopRelayBounceIntake,
	"Case notifications": () => startNotificationWorker() && stopNotificationWorker,
	"Provider correspondence": ensureCorrespondencePolls,
	"Provider follow-ups": ensureDecisionFollowUps,
	"Receipt reconciliation": ensureReceiptLookups,
	"Relay retries": ensureRelayRefusalResends,
	"Malware evidence checks": ensureMalwareProofChecks,
	"Site checks": ensureLivenessChecks,
	"Host disclosures": ensureOriginHostDisclosureJobs,
	"Host discovery": ensureOriginDiscoveries,
	"Redirector cleanup": cleanupUnproductiveWatchSubmissions,
	"Campaign rules": enqueueRulesSweep,
	"Brand reports": enqueueBrandReportSweep,
	"Ad review": ensureXAdsSweep,
	"Sample retention": startSamplePurgeSchedule,
	"Orphan cleanup": startOrphanBlobPurgeSchedule,
	"Provider icons": startFaviconRefresh,
	"MJP maintenance": startMjpWorker,
	"Certificate monitoring": () => isCtTailerEnabled() && startCtTailer(),
	"Domain monitoring": () => isNrdWatcherEnabled() && startNrdWatcher(),
	"Memory monitoring": () => startWorkerMemoryMonitor({
		onHighRss: () => {
			void getDb().then((db) => db.$client.exec("PRAGMA shrink_memory")).catch(() => undefined);
		},
	}),
});
console.log("Reporting worker started.");

let shuttingDown = false;
const shutdown = async (signal: string) => {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`Worker received ${signal}, shutting down...`);
	await stopWorker();
	await flushProductionErrors(3_000);
	stopProductionErrorReporter();
	process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
