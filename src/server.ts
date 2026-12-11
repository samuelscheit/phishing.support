import next from "next";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { join } from "node:path";

import { getDb } from "./lib/db";
import { flushProductionErrors, reportProductionError, stopProductionErrorReporter } from "./lib/monitoring";
import { envBool } from "./lib/util/env";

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

// Apply SQLite migrations once before spawning the worker process so both
// processes never race on schema initialization.
await getDb();

// Run the abuse worker and mailbox listeners in a dedicated child Bun process
// so synchronous SQLite queries and heavy worker work never block HTTP requests.
const WORKER_RESTART_DELAY_MS = 5_000;
const workerEntry = join(import.meta.dir, "worker.ts");
let workerProcess: ReturnType<typeof Bun.spawn> | undefined;
let workerRestartTimer: ReturnType<typeof setTimeout> | undefined;
let shuttingDown = false;

function spawnWorkerProcess() {
	if (shuttingDown || envBool("DISABLE_EMBEDDED_WORKER", false)) return;
	const child = Bun.spawn([process.execPath, workerEntry], {
		stdin: "ignore",
		stdout: "inherit",
		stderr: "inherit",
		env: process.env,
	});
	workerProcess = child;
	void child.exited.then((code) => {
		if (workerProcess === child) workerProcess = undefined;
		if (shuttingDown) return;
		console.error(`Worker process exited unexpectedly with code ${code}; restarting in ${WORKER_RESTART_DELAY_MS}ms.`);
		void reportProductionError({ source: "server", category: "worker_exit", error: new Error(`Worker exited with code ${code}`) });
		workerRestartTimer = setTimeout(() => {
			workerRestartTimer = undefined;
			spawnWorkerProcess();
		}, WORKER_RESTART_DELAY_MS);
	});
}

spawnWorkerProcess();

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
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`Received ${signal}, shutting down...`);
	if (workerRestartTimer) {
		clearTimeout(workerRestartTimer);
		workerRestartTimer = undefined;
	}
	if (workerProcess) {
		try {
			workerProcess.kill(signal === "SIGINT" ? "SIGINT" : "SIGTERM");
		} catch {
			// Worker may have already exited.
		}
		await Promise.race([workerProcess.exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
	}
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
