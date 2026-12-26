import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function offline(): never {
	throw new Error("Outbound requests are disabled in the local demo.");
}

async function startDemo() {
	const directory = mkdtempSync(join(tmpdir(), "phishing-support-demo-"));
	const stop = Promise.withResolvers<void>();
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop.resolve());
	try {
		// Isolate even an invocation from a shell with a production configuration. Import the app only afterwards.
		for (const name of Object.keys(process.env)) delete process.env[name];
		Object.assign(process.env, {
			HOME: directory, TMPDIR: directory, DB_FILE_NAME: join(directory, "demo.sqlite"),
			OPERATOR_PASSWORD: crypto.randomUUID(), DISABLE_EMBEDDED_WORKER: "1", NEXT_TELEMETRY_DISABLED: "1",
		});
		globalThis.fetch = Object.assign(offline, { preconnect: offline });
		const { getDb } = await import("../src/lib/db");
		const database = await getDb();
		try {
			const { seedDemo } = await import("../src/lib/demo/fixtures");
			const { demoAssets } = await import("../src/lib/demo/assets");
			const { handleDemo } = await import("../src/lib/demo/http");
			await demoAssets();
			const session = await seedDemo();
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				development: false,
				maxRequestBodySize: 100_000,
				fetch: (request, server) => handleDemo(request, server.url.origin, session),
			});
			console.log(`Local demo · ${server.url.href} · Synthetic cases · Delivery disabled · Ctrl+C to stop`);
			await stop.promise;
			// Finish any request already using SQLite before closing the database.
			await server.stop();
		} finally {
			database.$client.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	try {
		await startDemo();
	} catch (error) {
		console.error("Could not start the local demo. Run the demo from the project root after installing dependencies.", error);
		process.exitCode = 1;
	}
}
