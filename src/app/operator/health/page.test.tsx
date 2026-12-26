import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import * as nextHeaders from "next/headers";
import { parse } from "node-html-parser";
import { renderToStaticMarkup } from "react-dom/server";

import { enqueueJob } from "@/lib/abuse/persistence/jobs";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { createOperatorSessionToken, OPERATOR_SESSION_COOKIE } from "@/lib/http/operator_auth";
import { useOperatorRequest } from "@/lib/http/operator_testing";
import HealthPage from "./page";

useTemporaryDatabase();
const operator = useOperatorRequest();

async function view(headers = new Headers()) {
	const readHeaders = spyOn(nextHeaders, "headers").mockResolvedValue(headers);
	try {
		return parse(renderToStaticMarkup(await HealthPage()));
	} finally {
		readHeaders.mockRestore();
	}
}

test("the health page checks the operator before serving any diagnostics", async () => {
	await expect(view()).rejects.toThrow("NEXT_REDIRECT");
	await expect(view(new Headers({ cookie: "phishing_operator_session=expired" }))).rejects.toThrow("NEXT_REDIRECT");
	const request = operator("health", {});
	const page = await view(request.headers);
	expect(page.querySelector("h1")?.textContent).toBe("Worker health");
	expect(page.textContent).toContain("No supervisor");
});

test("a signed-in operator sees the separately bundled supervisor, the oldest eligible job and the actual last successful poll", async () => {
	const entry = join(import.meta.dir, "../../../lib/monitoring/worker_heartbeat.ts");
	const build = await Bun.build({ entrypoints: [entry], target: "bun" });
	const source = Buffer.from(await build.outputs[0]!.arrayBuffer()).toString("base64");
	const server: typeof import("@/lib/monitoring/worker_heartbeat") = await import(`data:text/javascript;base64,${source}`);
	const child = server.observeWorker();
	const now = Date.now();
	try {
		const oldest = await enqueueJob({ jobType: "check_site_liveness", nextAttemptAt: new Date(now - 90_000), payload: { evidence: "SENSITIVE" } });
		child.ipc({
			state: "ready", readyAt: now - 180_000, at: now,
			lanes: [{ lane: "liveness", slots: 1, busy: 0, lastPollAt: now - 120_000, filter: { jobTypes: ["check_site_liveness"] } }],
			tasks: [{ name: "Case notifications", status: "disabled" }, { name: "Mailbox", status: "failed", error: "Cannot start listener" }],
		});
		const cookie = `${OPERATOR_SESSION_COOKIE}=${createOperatorSessionToken()}`;
		const page = await view(new Headers({ cookie }));
		expect(page.querySelector("h1")?.textContent).toBe("Worker health");
		expect(page.textContent).toContain("Stalled");
		expect(page.textContent).toContain("Last successful poll");
		expect(page.querySelector(`time[datetime="${new Date(now - 120_000).toISOString()}"]`)).not.toBeNull();
		expect(page.textContent).toContain("Oldest eligible job");
		expect(page.textContent).toContain(oldest.id.toString());
		expect(page.textContent).not.toContain("SENSITIVE");
		expect(page.textContent).toContain("Case notifications");
		expect(page.textContent).toContain("Cannot start listener");
	} finally {
		child.exited();
	}
});
