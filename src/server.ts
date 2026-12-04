import next from "next";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";

import { SubmissionsEntity } from "./lib/db/entities/submissions";
import { startAbuseWorker, stopAbuseWorker } from "./lib/abuse/worker";
import { startMailboxListener, stopMailboxListener } from "./lib/imap/listener";
import { startRelayBounceIntake, stopRelayBounceIntake } from "./lib/imap/maildir";
import { flushProductionErrors, reportProductionError, stopProductionErrorReporter } from "./lib/monitoring";

const dev = process.env.NODE_ENV !== "production";
const parsedPort = Number.parseInt(process.env.PORT ?? "", 10);
const port = parsedPort > 0 ? parsedPort : 3000;
const hostname = process.env.HOSTNAME ?? (dev ? "localhost" : "0.0.0.0");

// next-ws upgrades WebSocket routes on this server. The `next` CLI sets AsyncLocalStorage up itself; a custom
// server has to, before next-ws loads (it reads it on import, hence the import after).
(globalThis as { AsyncLocalStorage?: typeof AsyncLocalStorage }).AsyncLocalStorage = AsyncLocalStorage;
const server = createServer();
const { setHttpServer } = await import("next-ws/server");
setHttpServer(server);

let fatalExceptionHandling = false;
process.on("unhandledRejection", (reason) => {
	console.error("Unhandled promise rejection:", reason);
	void reportProductionError({ source: "server", category: "unhandled_rejection", error: reason });
});
process.on("uncaughtException", (error) => {
	console.error("Uncaught exception:", error);
	if (fatalExceptionHandling) process.exit(1);
	fatalExceptionHandling = true;
	void reportProductionError({ source: "server", category: "uncaught_exception", error })
		.then(() => flushProductionErrors(3_000))
		.finally(() => process.exit(1));
});

const app = next({ dev, hostname, port, customServer: true });
const handler = app.getRequestHandler();

await app.prepare();

// An email analysis the last process died in is marked failed. Website visits
// are jobs of the reporting worker's visit queue: it resumes them on start.
try {
	const failed = await SubmissionsEntity.failRunningEmails();
	if (failed.length > 0) console.warn(`Marked ${failed.length} running email analyses as failed on startup.`);
} catch (err) {
	console.error("Failed to mark running email analyses as failed on startup:", err);
	void reportProductionError({ source: "server", category: "startup", error: err, context: { step: "failRunningEmails" } });
}

// The durable reporting worker files every confirmed report; the mailbox
// listener turns forwarded phishing mail into submissions and records provider
// replies. A misconfigured mailbox must not prevent the HTTP service from booting.
try {
	await startAbuseWorker();
	console.log("Reporting worker started.");
} catch (err) {
	console.error("Reporting worker failed to start:", err);
	void reportProductionError({ source: "server", category: "startup", error: err, context: { step: "startAbuseWorker" } });
}
try {
	if (!startMailboxListener()) console.warn("IMAP is not configured; mail intake and provider replies are disabled.");
	if (!startRelayBounceIntake()) console.warn("RELAY_BOUNCE_MAILDIR is not set; bounces of reports are not read.");
} catch (err) {
	console.error("Mailbox listener failed to start:", err);
	void reportProductionError({ source: "server", category: "startup", error: err, context: { step: "startMailboxListener" } });
}

server.on("request", (req, res) => {
	try {
		handler(req, res);
	} catch (err) {
		console.error("Request handler error:", err);
		void reportProductionError({
			source: "server",
			category: "http_request",
			error: err,
			routePath: req.url?.split("?")[0],
			context: { method: req.method, url: req.url },
		});
		res.statusCode = 500;
		res.end("Internal Server Error");
	}
});

const shutdown = async (signal: string) => {
	console.log(`Received ${signal}, shutting down...`);
	await stopMailboxListener();
	await stopRelayBounceIntake();
	await stopAbuseWorker();
	await flushProductionErrors(3_000);
	stopProductionErrorReporter();
	server.close(() => {
		// no-op
	});
	try {
		// Next.js supports graceful shutdown
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		await (app as any).close?.();
	} catch (err) {
		console.error("Error closing Next app:", err);
	}
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

server.listen(port, hostname, () => {
	console.log(`Server ready on http://${hostname}:${port} (dev=${dev})`);
});
