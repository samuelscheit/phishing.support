import { afterAll, beforeAll, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../db/test_helpers";
import { seedDemo } from "./fixtures";
import { handleDemo } from "./http";

useTemporaryDatabase();
const original = process.env.OPERATOR_PASSWORD;
beforeAll(() => { process.env.OPERATOR_PASSWORD = crypto.randomUUID(); });
afterAll(() => {
	if (original === undefined) delete process.env.OPERATOR_PASSWORD;
	else process.env.OPERATOR_PASSWORD = original;
});

const origin = "http://127.0.0.1:4141";
function request(path: string, method = "GET", body?: unknown, source = origin) {
	return new Request(origin + path, {
		method, headers: { host: "127.0.0.1:4141", origin: source, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

test("the public replay returns the same case with its downloadable sample and the website's later observation", async () => {
	const session = await seedDemo();
	const send = (path: string, method?: string) => handleDemo(request(path, method), origin, session);
	expect(await (await send(`/api/submissions/${session.emailId}`)).json()).toMatchObject({ status: "failed" });
	const replay = await send("/demo/replay", "POST");
	expect(await replay.json()).toMatchObject({ emailId: session.emailId });
	const email = await (await send(`/api/submissions/${session.emailId}`)).json() as {
		status: string; reports: Array<{ id: string; artifacts: Array<{ id: string; name: string }> }>;
	};
	expect(email.status).toBe("reported");
	const report = email.reports[0]!;
	const file = report.artifacts.find((item) => item.name === "phishing-email.eml")!;
	const sample = await send(`/api/reports/${report.id}/artifacts/${file.id}`);
	expect(sample.headers.get("content-disposition")).toStartWith("attachment");
	expect(await sample.text()).toContain("Subject: Sample delivery notice");

	expect((await send("/demo/suspension", "POST")).ok).toBe(true);
	expect(await (await send(`/submissions/${session.websiteId}`)).text()).toContain("Taken down");
	expect(await (await send(`/api/submissions/${session.websiteId}`)).json()).toMatchObject({
		reports: [{ latestCheck: { state: "host_suspended" } }],
	});
});

test("the runner refuses off-origin reads and writes, missing POST origins, host overrides and arbitrary intake", async () => {
	const session = await seedDemo();
	const send = (req: Request) => handleDemo(req, origin, session);
	const missingOrigin = request("/demo/replay", "POST");
	missingOrigin.headers.delete("origin");
	const wrongHost = request("/operator/approvals");
	wrongHost.headers.set("host", "sample.test");
	for (const req of [
		request("/operator/approvals", "GET", undefined, "https://sample.test"),
		request("/demo/replay", "POST", undefined, "http://127.0.0.1:4142"),
		request("/demo/suspension", "POST", undefined, "null"),
		new Request("https://sample.test/operator/approvals", { headers: { host: "127.0.0.1:4141" } }),
		wrongHost, missingOrigin,
	]) expect((await send(req)).status).toBe(403);
	for (const path of ["/api/submissions/email", "/api/submissions/website", "/api/operator/campaigns/rebuild",
		"/api/operator/drafted-mails/1", "/api/operator/mjp/session", `/api/submissions/${session.emailId}/retry`]) {
		expect((await send(request(path, "POST", { url: "https://unrelated.test" }))).status).toBe(404);
	}
	expect(await (await send(request(`/api/submissions/${session.emailId}`))).json()).toMatchObject({ status: "failed" });
});

test("operator review keeps conflicting text and an approval stays in the disposable outbox", async () => {
	const session = await seedDemo();
	const send = (req: Request) => handleDemo(req, origin, session);
	const operator = async () => (await send(request("/operator/approvals"))).text();
	const draft = (body: object) => send(request(`/api/operator/drafted-mails/${session.routeId}`, "POST", body));
	expect(await operator()).toContain("<textarea");
	expect((await draft({ action: "case_reference", caseReference: "Not available" })).status).toBe(400);
	const edit = { subject: "Demo edit", body: "Reviewed in tab one." };
	expect((await draft({ action: "save", ...edit, revision: 0 })).status).toBe(200);
	const stale = await draft({ action: "approve", ...edit, body: "My local edit.", revision: 0 });
	expect(stale.status).toBe(409);
	expect(await stale.json()).toMatchObject({ current: { ...edit, revision: 1 } });
	expect((await draft({ action: "approve", ...edit, revision: 1 })).status).toBe(200);
	expect(await operator()).toContain("Approved and queued locally.");
	const website = await (await send(request(`/api/submissions/${session.websiteId}`))).json() as {
		reports: Array<{ routes: Array<{ id: string; messages: unknown[] }> }>;
	};
	const route = website.reports[0]?.routes.find((row) => row.id === session.routeId);
	expect(route?.messages).toEqual([]);
});

test("the public list filters the failed sample and updates both status counts on recovery", async () => {
	const session = await seedDemo();
	const send = (path: string, method?: string) => handleDemo(request(path, method), origin, session);
	expect(await (await send("/api/submissions?status=failed")).json()).toMatchObject({
		counts: { failed: 1, reported: 1 },
		items: [{ submission: { id: session.emailId, title: "Sample delivery notice" } }],
	});
	await send("/demo/replay", "POST");
	expect(await (await send("/api/submissions?status=reported&q=redelivery")).json()).toMatchObject({
		counts: { failed: 0, reported: 2 },
		items: [{ submission: { id: session.websiteId } }],
	});
});

test("every page labels the simulation and renders the app's public case or editable operator draft under a local-only policy", async () => {
	const session = await seedDemo();
	const read = async (path: string) => {
		const response = await handleDemo(request(path), origin, session);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-security-policy")).toContain("connect-src 'self'");
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		const page = await response.text();
		expect(page).toContain("Local demo");
		expect(page).toContain("Delivery disabled");
		expect(page).not.toMatch(/(?:href|src)="(?:https?:|\/\/|mailto:)/);
		return page.split('<script id="demo-data"')[0]!;
	};
	const start = await read("/");
	expect(start).toContain(`href="/submissions/${session.emailId}"`);
	expect(start).toContain(`href="/submissions/${session.websiteId}"`);
	expect(start).toContain('href="/operator/approvals"');
	const mail = await read(`/submissions/${session.emailId}`);
	expect(mail).toContain("Replay email");
	expect(mail).toContain("Sample delivery notice");
	expect(mail).toContain("Recorded demo analysis.");
	const site = await read(`/submissions/${session.websiteId}`);
	expect(site).toContain("Replay suspension");
	expect(site).toContain("Reports (2)");
	const operator = await read("/operator/approvals");
	expect(operator).toContain("<textarea");
	expect(operator).toContain("records@host-demo.test");
});

test("operator edits stay on the operator page even when text looks like markup", async () => {
	const session = await seedDemo();
	const send = (req: Request) => handleDemo(req, origin, session);
	const edit = { action: "save", revision: 0, subject: "Operator note", body: "Local-only note </script> for review" };
	const saved = await send(request(`/api/operator/drafted-mails/${session.routeId}`, "POST", edit));
	expect(saved.status).toBe(200);
	const operator = await (await send(request("/operator/approvals"))).text();
	expect(operator).toContain("Local-only note");
	expect(operator).not.toContain(edit.body);
	for (const path of ["/", `/submissions/${session.emailId}`, `/submissions/${session.websiteId}`]) {
		expect((await (await send(request(path))).text()).includes("Local-only note")).toBe(false);
	}
});

test("the email links to the site's recorded receipt and a mismatched receipt cannot show another case", async () => {
	const session = await seedDemo();
	const read = (path: string) => handleDemo(request(path), origin, session);
	const website = `/submissions/${session.websiteId}`;
	const email = `/submissions/${session.emailId}`;
	const receipt = `?receipt=${session.receiptId}`;
	expect(await (await read(email)).text()).toContain(`href="${website}${receipt}"`);
	expect((await read(email + receipt)).status).toBe(404);
	expect((await read(website + "?receipt=unknown")).status).toBe(404);
	expect((await read(website + receipt + "&receipt=other")).status).toBe(404);
	const page = await (await read(website + receipt)).text();
	expect(page).toContain("Case receipt");
	expect(page).toContain("https://parcel-demo.test/redelivery");
});

test("replay actions never accept a caller's URLs or mail, and explain why without changing either sample", async () => {
	const session = await seedDemo();
	const send = (req: Request) => handleDemo(req, origin, session);
	for (const [path, body] of [
		["/demo/replay", { email: "Another message" }],
		["/demo/suspension", { url: "https://not-the-sample.test/" }],
	] as const) {
		const refusal = await send(request(path, "POST", body));
		expect(refusal.status).toBe(400);
		expect(await refusal.json()).toMatchObject({ error: expect.stringContaining("sample") });
	}
	expect(await (await send(request(`/api/submissions/${session.emailId}`))).json()).toMatchObject({ status: "failed" });
	expect(await (await send(request(`/api/submissions/${session.websiteId}`))).json()).toMatchObject({
		reports: [{ latestCheck: { state: "online" } }],
	});
});
