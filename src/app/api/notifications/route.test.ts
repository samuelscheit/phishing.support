import { afterAll, beforeAll, expect, test } from "bun:test";

import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { actionToken, mailbox } from "@/lib/notifications/testing";
import { processNotifications } from "@/lib/notifications/worker";
import { POST } from "./route";

useTemporaryDatabase();
const config = {
	SMTP_HOST: "smtp.example.test", SMTP_USER: "local", SMTP_PASS: "fixture",
	SMTP_FROM: "updates@example.test", SMTP_RETURN_PATH: "bounces@example.test",
};
const saved = Object.keys(config).map((key) => [key, process.env[key]] as const);
beforeAll(() => { Object.assign(process.env, config); });
afterAll(() => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const post = (body: object, headers?: Record<string, string>) => POST(new Request("https://support.example.test/api/notifications", {
	method: "POST",
	headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.1", ...headers },
	body: JSON.stringify(body),
}));

const request = { action: "request", consent: true, submissionId: "901", email: "Visitor@Example.Test", locale: "en" };

async function caseFixture() {
	await SubmissionsEntity.create({
		id: 901n, kind: "website", data: { kind: "website", website: { url: "https://private.example.test/path" } },
		dedupeKey: "fixture",
	});
}

async function collectMail() {
	const { messages, transport } = mailbox();
	await processNotifications({ from: config.SMTP_FROM, transport });
	return messages;
}

test("a public request gives one private response for new, duplicate, throttled and missing cases", async () => {
	await caseFixture();
	for (const body of [request, { ...request, email: "visitor@example.test" }, { ...request, submissionId: "992" }]) {
		const response = await post(body);
		expect(response.status).toBe(202);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(await response.json()).toEqual({ ok: true });
	}
	const messages = await collectMail();
	expect(messages.map((message) => message.to)).toEqual(["visitor@example.test"]);
	expect(messages[0]!.text).not.toContain("private.example.test");
	const token = actionToken(messages[0]!.text, "confirm");
	expect((await post({ action: "confirm", token })).status).toBe(200);
	const replay = await post({ action: "confirm", token });
	expect(replay.status).toBe(410);
	expect(await replay.json()).toEqual({ ok: false, error: "expired" });
	const unsubscribe = actionToken(messages[0]!.text, "unsubscribe");
	expect((await post({ action: "unsubscribe", token: unsubscribe })).status).toBe(200);
	expect((await post({ action: "unsubscribe", token: unsubscribe })).status).toBe(200);
});

test("the public request needs explicit consent, one valid mailbox and a bounded same-origin JSON body", async () => {
	await caseFixture();
	for (const bad of [
		{ consent: undefined }, { consent: "true" }, { consent: false }, { email: "" },
		{ email: "one@example.test,two@example.test" }, { email: "one@example.test\r\nBcc: other@example.test" },
		{ email: "one@example.test\r\n" }, { email: "x".repeat(65) + "@example.test" },
		{ email: "name <one@example.test>" }, { email: "bad..email@example.test" },
		{ submissionId: "9223372036854775808" }, { submissionId: 901 }, { submissionId: "-1" },
		{ locale: "xx" }, { token: "untrusted" }, { verified: true },
	]) {
		expect((await post({ ...request, ...bad })).status).toBe(400);
	}
	const crossSite: Record<string, string>[] = [{ origin: "https://outside.example.test" }, { "sec-fetch-site": "cross-site" }];
	for (const headers of crossSite) {
		expect((await post(request, headers)).status).toBe(403);
	}
	expect((await post(request, { "content-type": "text/plain" })).status).toBe(415);
	expect((await post({ ...request, email: " ".repeat(3_000) + request.email })).status).toBe(413);
	expect(await collectMail()).toHaveLength(0);
});

test("a missing sender disables new delivery requests without disabling revocation", async () => {
	await caseFixture();
	expect((await post(request)).status).toBe(202);
	const [message] = await collectMail();
	const token = actionToken(message!.text, "unsubscribe");
	delete process.env.SMTP_FROM;
	try {
		const response = await post({ ...request, email: "other@example.test" });
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ ok: false });
		expect((await post({ action: "unsubscribe", token })).status).toBe(200);
		expect(await collectMail()).toHaveLength(0);
	} finally {
		process.env.SMTP_FROM = config.SMTP_FROM;
	}
});

test("delivery preserves a plus address while case throttling covers alternate tags and source addresses", async () => {
	await caseFixture();
	const first = "visitor+case@example.test";
	for (const [index, email] of [first, "Visitor+alternate@example.test", "visitor@example.test"].entries()) {
		const response = await post({ ...request, email }, { "cf-connecting-ip": `192.0.2.${index + 1}` });
		expect(response.status).toBe(202);
	}
	const messages = await collectMail();
	expect(messages.map(({ to }) => to)).toEqual([first]);
	expect(messages[0]!.envelope.to).toEqual([first]);
});

test("malformed NEXT_PUBLIC_SITE_URL never throws an unhandled 500 on browser POSTs", async () => {
	const script = `
		import { POST } from "./src/app/api/notifications/route.ts";
		const token = "a".repeat(43);
		const send = (origin) => POST(new Request("https://support.example.test/api/notifications", {
			method: "POST",
			headers: { "content-type": "application/json", origin },
			body: JSON.stringify({ action: "unsubscribe", token }),
		}));
		const cross = await send("https://outside.example.test");
		const same = await send("https://support.example.test");
		const opaque = await send("null");
		console.log(JSON.stringify({ cross: cross.status, same: same.status, opaque: opaque.status }));
	`;
	const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
		env: { ...process.env, NEXT_PUBLIC_SITE_URL: "://malformed-site-url", DB_FILE_NAME: ":memory:" },
	});
	expect(result.exitCode).toBe(0);
	expect(JSON.parse(result.stdout.toString().trim())).toEqual({ cross: 403, same: 200, opaque: 403 });
});
