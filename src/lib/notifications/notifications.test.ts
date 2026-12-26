import { expect, test } from "bun:test";

import { GET } from "@/app/api/submissions/[id]/route";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { parseMail } from "@/lib/mail/ai";
import type { MailTransport } from "@/lib/mail/config";
import { resetDatabaseForTesting } from "../db";
import { confirmCaseUpdates, requestCaseUpdates, unsubscribeCaseUpdates } from "./subscriptions";
import { actionToken, mailbox } from "./testing";
import { processNotifications } from "./worker";

useTemporaryDatabase();

const now = new Date("2026-12-26T10:00:00Z");
const email = "reporter@example.test";

test("only the address entered by the visitor gets a private verification request, once", async () => {
	const original = await parseMail([
		"From: original@example.test", "To: target@example.test", "Cc: other@example.test",
		"Reply-To: reply@example.test", "Subject: Original subject", "", "Synthetic email body",
	].join("\r\n"));
	const submissionId = await SubmissionsEntity.create({
		kind: "email", data: { kind: "email", email: original }, source: "imap:fixture", dedupeKey: "private-message",
	});
	const { messages, transport } = mailbox();
	const publicCase = () => GET(new Request(`https://support.example.test/api/submissions/${submissionId}`), {
		params: Promise.resolve({ id: String(submissionId) }),
	});
	const before = await publicCase();
	expect(before.status).toBe(200);
	await processNotifications({ now, transport, from: "updates@example.test" });
	expect(messages).toHaveLength(0);
	await Promise.all([1, 2].map(() => requestCaseUpdates({ submissionId, email, source: "192.0.2.1", locale: "en", now })));
	await processNotifications({ now, transport, from: "updates@example.test" });
	expect(messages).toHaveLength(1);
	expect(messages[0]?.envelope.to).toEqual([email]);
	expect(messages[0]?.text).toMatch(/\/notifications\?lang=en#confirm=[\w-]{43}/);
	expect(messages[0]?.text).not.toContain(submissionId.toString());
	expect(messages[0]?.text).not.toContain("Original subject");
	expect(await confirmCaseUpdates(actionToken(messages[0]!.text, "confirm"), now)).toBeTrue();
	const after = await publicCase();
	expect(await after.text()).toEqual(await before.text());
});

test("the verification link works just once, and a separate revocation link cancels it even before verification", async () => {
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "consent" });
	const { messages, transport } = mailbox();
	for (const recipient of [email, "second@example.test"]) {
		await requestCaseUpdates({ submissionId, email: recipient, locale: "en", source: "192.0.2.1", now });
		await processNotifications({ now, transport, from: "updates@example.test" });
	}
	const [first, second] = messages.map(({ text }) => ({
		confirm: actionToken(text, "confirm"),
		unsubscribe: actionToken(text, "unsubscribe"),
	}));
	expect(first!.unsubscribe).toHaveLength(43);
	expect(first!.unsubscribe).not.toBe(first!.confirm);
	expect(await confirmCaseUpdates(first!.unsubscribe, now)).toBeFalse();
	expect(await Promise.all([confirmCaseUpdates(first!.confirm, now), confirmCaseUpdates(first!.confirm, now)])).toEqual([true, false]);
	await unsubscribeCaseUpdates(second!.unsubscribe);
	expect(await confirmCaseUpdates(second!.confirm, now)).toBeFalse();
});

test("revoking a request never lets someone trigger reminders for the same mailbox and case", async () => {
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "abuse" });
	const { messages, transport } = mailbox();
	const request = async (when: Date, source = "192.0.2.1") => {
		await requestCaseUpdates({ submissionId, email, locale: "en", source, now: when });
		await processNotifications({ now: when, transport, from: "updates@example.test" });
	};
	await request(now);
	const unsubscribe = actionToken(messages[0]!.text, "unsubscribe");
	await unsubscribeCaseUpdates(unsubscribe);
	await unsubscribeCaseUpdates(unsubscribe);
	await request(new Date(now.getTime() + 60_000), "192.0.2.2");
	expect(messages).toHaveLength(1);
	const tomorrow = new Date("2026-12-27T10:00:00Z");
	await request(tomorrow);
	expect(messages).toHaveLength(2);
	await unsubscribeCaseUpdates(unsubscribe);
	const renewed = actionToken(messages[1]!.text, "confirm");
	expect(await confirmCaseUpdates(renewed, tomorrow)).toBeTrue();
});

test("throttling follows both an address across cases and a source across addresses, even across a worker restart", async () => {
	const { messages, transport } = mailbox();
	for (let i = 0; i < 12; i++) {
		const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: `case-${i}` });
		const sameAddress = i < 5;
		await requestCaseUpdates({
			submissionId, email: sameAddress ? email : `other-${i}@example.test`,
			locale: "en", source: sameAddress ? `192.0.2.${i}` : "198.51.100.1", now,
		});
		await processNotifications({ now, transport, from: "updates@example.test" });
		if (i === 3 || i === 9) await resetDatabaseForTesting();
	}
	expect(messages.filter((message) => message.to === email)).toHaveLength(3);
	expect(messages.filter((message) => message.to !== email)).toHaveLength(5);
});

test("a confirmation expires after 24 hours, including unsent requests, and a fresh request gets a new link", async () => {
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "expiry" });
	const { messages, transport } = mailbox();
	const request = { submissionId, email, locale: "en", source: "192.0.2.1" } as const;
	await requestCaseUpdates({ ...request, now });
	await processNotifications({ now, transport, from: "updates@example.test" });
	await requestCaseUpdates({ ...request, email: "delayed@example.test", now });
	const tomorrow = new Date("2026-12-27T10:00:00Z");
	const old = actionToken(messages[0]!.text, "confirm");
	expect(await confirmCaseUpdates(old, tomorrow)).toBeFalse();
	await requestCaseUpdates({ ...request, now: tomorrow });
	await processNotifications({ now: tomorrow, transport, from: "updates@example.test" });
	expect(messages.map(({ to }) => to)).toEqual([email, email]);
	expect(messages[1]!.text).not.toContain(old);
});

test("only explicit temporary rejections retry, with backoff and a durable three-attempt ceiling", async () => {
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "relay" });
	await requestCaseUpdates({ submissionId, email, locale: "en", source: "192.0.2.1", now });
	const attempts: number[] = [];
	for (const minute of [0, 1, 4, 5, 6, 34, 35, 40, 120, 600]) {
		await processNotifications({
			now: new Date(now.getTime() + minute * 60_000),
			from: "updates@example.test",
			transport: { async sendMail() {
				attempts.push(minute);
				throw Object.assign(new Error("Try later"), { responseCode: 451 });
			} },
		});
		if (minute === 5) await resetDatabaseForTesting();
	}
	expect(attempts).toEqual([0, 5, 35]);
});

test("an ambiguous or permanent failure cannot stall other recipients or be replayed by another worker", async () => {
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "unknown" });
	const recipients = ["unknown@example.test", "rejected@example.test", "accepted@example.test"];
	for (const recipient of recipients) {
		await requestCaseUpdates({ submissionId, email: recipient, locale: "en", source: "192.0.2.1", now });
	}
	const { messages, transport } = mailbox();
	const send: MailTransport = { async sendMail(mail) {
		await transport.sendMail(mail);
		switch (mail.envelope.to[0]) {
			case recipients[0]: throw Object.assign(new Error("Lost connection after DATA"), { code: "ECONNRESET" });
			case recipients[1]: throw Object.assign(new Error("No such mailbox"), { responseCode: 550 });
			default: return {};
		}
	} };
	const run = (when: Date) => processNotifications({ now: when, from: "updates@example.test", transport: send });
	await run(now);
	expect(messages.map(({ to }) => to)).toEqual(recipients);
	await resetDatabaseForTesting();
	await Promise.all([run(new Date("2026-12-26T14:00:00Z")), run(new Date("2026-12-26T15:00:00Z"))]);
	expect(messages).toHaveLength(3);
	const confirm = (i: number) => confirmCaseUpdates(actionToken(messages[i]!.text, "confirm"), now);
	expect(await confirm(0)).toBeTrue();
	expect(await confirm(1)).toBeFalse();
});

test("shutdown drains the one in-flight delivery and leaves the next request durable for a restart", async () => {
	const { startNotificationWorker, stopNotificationWorker } = await import("./worker");
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "restart" });
	for (const recipient of [email, "second@example.test"]) {
		await requestCaseUpdates({ submissionId, email: recipient, locale: "en", source: "192.0.2.1", now });
	}
	const { messages, transport } = mailbox();
	const began = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const options = { now, from: "updates@example.test", transport: {
		async sendMail(mail: Parameters<MailTransport["sendMail"]>[0]) {
			began.resolve();
			await release.promise;
			return transport.sendMail(mail);
		},
	} };
	try {
		expect(startNotificationWorker(options)).toBeTrue();
		await began.promise;
		expect(startNotificationWorker(options)).toBeTrue();
		const stopping = stopNotificationWorker();
		release.resolve();
		await stopping;
		expect(messages.map(({ to }) => to)).toEqual([email]);
		await resetDatabaseForTesting();
		await processNotifications(options);
		expect(messages.map(({ to }) => to)).toEqual([email, "second@example.test"]);
	} finally {
		release.resolve();
		await stopNotificationWorker();
	}
});

test("an unresponsive relay cannot hold the worker indefinitely or trigger a duplicate after a late success", async () => {
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "stall" });
	await requestCaseUpdates({ submissionId, email, locale: "en", source: "192.0.2.1", now });
	const stalled = Promise.withResolvers<{ messageId?: string }>();
	const { messages, transport } = mailbox();
	const options = { now, from: "updates@example.test", sendTimeoutMs: 5, transport: {
		async sendMail(mail: Parameters<MailTransport["sendMail"]>[0]) {
			await transport.sendMail(mail);
			return stalled.promise;
		},
	} };
	try {
		await processNotifications(options);
		stalled.resolve({});
		await processNotifications({ ...options, now: new Date("2026-12-26T13:00:00Z") });
		expect(messages).toHaveLength(1);
	} finally {
		stalled.resolve({});
	}
});

test("if a restart interrupts recording SMTP acceptance, the link still works and the delivery is never replayed", async () => {
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "accepted" });
	await requestCaseUpdates({ submissionId, email, locale: "en", source: "192.0.2.1", now });
	const { messages, transport } = mailbox();
	await expect(processNotifications({
		now, from: "updates@example.test", transport: {
			async sendMail(mail) {
				await transport.sendMail(mail);
				await resetDatabaseForTesting();
				return {};
			},
		},
	})).rejects.toThrow();
	const later = new Date("2026-12-26T14:00:00Z");
	await processNotifications({ now: later, from: "updates@example.test", transport });
	expect(messages).toHaveLength(1);
	expect(await confirmCaseUpdates(actionToken(messages[0]!.text, "confirm"), later)).toBeTrue();
});

test("many distinct sources cannot exceed the case or service-wide hourly limits, which recover at the boundary", async () => {
	const { messages, transport } = mailbox();
	for (let site = 0; site < 9; site++) {
		const submissionId = await SubmissionsEntity.create({
			kind: "email", data: { kind: "email" }, dedupeKey: `limit-${site}`,
		});
		for (let visitor = 1; visitor <= 26; visitor++) {
			await requestCaseUpdates({
				submissionId, email: `case${site}-${visitor}@example.test`,
				locale: "en", source: `192.0.${site}.${visitor}`, now,
			});
		}
		await processNotifications({ now, transport, from: "updates@example.test" });
		if (site === 0) expect(messages).toHaveLength(25);
	}
	expect(messages).toHaveLength(200);
	const nextHour = new Date("2026-12-26T11:00:00Z");
	const submissionId = await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "limit-0" });
	await requestCaseUpdates({ submissionId, email, source: "192.0.2.1", locale: "en", now: nextHour });
	await processNotifications({ now: nextHour, transport, from: "updates@example.test" });
	expect(messages).toHaveLength(201);
	expect(messages.at(-1)!.to).toBe(email);
}, 15_000);
