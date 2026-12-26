import { expect, test } from "bun:test";

import { simpleParser } from "mailparser";

import { POST } from "@/app/api/operator/provider-tasks/[routeId]/route";
import { useOperatorRequest } from "../../http/operator_testing";
import { eq } from "drizzle-orm";
import { getDb } from "../../db";
import { sendAbuseEmailRoute } from "../mail/send";
import { matchProviderReply, storeProviderReply } from "../reply_ingest";
import { abuseMailMessages, abuseProviderRoutes, abuseProviderRuns, abuseReports, jobs } from "../schema";
import { classifyReply } from "../worker/mail";
import { useEmailWorker } from "../worker/email.fixtures";
import { reported } from "../escalation/run.fixtures";
import { recordingSend } from "../host_move/report.fixtures";
import { AbuseRepository } from "../repository";
import { listProviderTasks } from "./provider_tasks";
import { approveProviderAnswer, dispatchProviderAnswer, previewProviderAnswer } from "./answer";

useEmailWorker();
const request = useOperatorRequest();

const body = "The observation took place at 12:00 UTC.";

async function question() {
	const { reportId, host } = await reported();
	const message = await AbuseRepository.persistInboundMailWithArtifacts({
		reportId, routeId: host, kind: "reply", messageId: "<thread-1@hosting.example>", mailbox: "INBOX", uid: 1, uidValidity: 5,
		subject: "Case 101", textBody: "What time did you make the observation?", attachments: [],
		fromAddress: "abuse@hosting.example", toAddresses: ["support@phishing.support"],
		rawMime: { name: "mail.eml", buffer: Buffer.from("What time?") },
	});
	await AbuseRepository.setMailClassification(message.id, "needs_more_information");
	const [task] = await listProviderTasks();
	const ref = { routeId: host, key: task!.key };
	return { reportId, host, ref, message };
}

test("a reply requires review of the exact destination and text, then sends once in the reviewed thread", async () => {
	const { reportId, ref } = await question();
	const draft = await previewProviderAnswer(ref, body);
	expect(draft).toMatchObject({ to: "abuse@hosting.example", subject: "Re: Case 101", body, channel: "email" });
	expect(draft.revision).toMatch(/^[a-f0-9]{64}$/);
	await expect(approveProviderAnswer(ref, body + " Edited.", draft.revision)).rejects.toThrow(/changed|review/i);
	expect(await AbuseRepository.listQueuedJobsForReport(reportId)).not.toContainEqual(expect.objectContaining({ jobType: "answer_provider_question" }));
	expect(await previewProviderAnswer(ref, body)).toEqual(draft);
	const attempts = await Promise.allSettled([approveProviderAnswer(ref, body, draft.revision), approveProviderAnswer(ref, body, draft.revision)]);
	expect(attempts.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
	const queued = (await AbuseRepository.listQueuedJobsForReport(reportId)).filter((job) => job.jobType === "answer_provider_question");
	expect(queued).toHaveLength(1);
	expect(await listProviderTasks()).toEqual([]);
	const job = (await AbuseRepository.latestJobByDedupeKey(queued[0]!.dedupeKey!))!;
	const { sent, send } = recordingSend();
	await dispatchProviderAnswer(job, { send });
	await dispatchProviderAnswer(job, { send });
	expect(sent).toHaveLength(1);
	expect(sent[0]!).toMatchObject({ recipient: draft.to, subject: draft.subject, body, inReplyTo: "<thread-1@hosting.example>" });
});

async function scheduledReply() {
	const { ref, reportId, host } = await question();
	const draft = await previewProviderAnswer(ref, body);
	await approveProviderAnswer(ref, body, draft.revision);
	const queued = (await AbuseRepository.listQueuedJobsForReport(reportId)).find((candidate) => candidate.jobType === "answer_provider_question");
	return { ref, reportId, host, job: (await AbuseRepository.latestJobByDedupeKey(queued!.dedupeKey!))! };
}

test("a lost response after delivery leaves a verification task and never replays the reply", async () => {
	const { job, ref } = await scheduledReply();
	let attempts = 0;
	const send: typeof sendAbuseEmailRoute = (params) => sendAbuseEmailRoute({
		...params,
		transport: { sendMail: async () => { attempts++; throw new Error("Lost response after DATA"); } },
	});
	await expect(dispatchProviderAnswer(job, { send })).rejects.toMatchObject({ unknownExternalState: true });
	await dispatchProviderAnswer(job, { send });
	expect(attempts).toBe(1);
	expect(await listProviderTasks()).toMatchObject([{ kind: "reply_receipt" }]);
	await expect(previewProviderAnswer(ref, body)).rejects.toThrow(/changed|handled/i);
});

test("a changed reply destination or withdrawn case stops a previously approved job", async () => {
	const { job, reportId, host } = await scheduledReply();
	const db = await getDb();
	db.update(abuseProviderRoutes).set({ verifiedEmail: "new@different.example" }).where(eq(abuseProviderRoutes.id, host)).run();
	const { send, sent } = recordingSend();
	await dispatchProviderAnswer(job, { send });
	expect(sent).toHaveLength(0);
	expect((await AbuseRepository.listEvents(reportId)).some((event) => event.eventType === "operator.answer_skipped")).toBeTrue();
	db.update(abuseProviderRoutes).set({ verifiedEmail: "abuse@hosting.example" }).where(eq(abuseProviderRoutes.id, host)).run();
	db.update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, reportId)).run();
	await dispatchProviderAnswer(job, { send });
	expect(sent).toHaveLength(0);
});

test("the inbox endpoint requires operator credentials, the current task and explicit approval of the preview", async () => {
	const { ref, reportId } = await question();
	const routeId = String(ref.routeId);
	const context = { params: Promise.resolve({ routeId }) };
	const post = (values: object) => POST(request(`provider-tasks/${routeId}`, { key: ref.key, ...values }), context);
	expect((await POST(new Request("https://example.test", { method: "POST" }), context)).status).toBe(401);
	expect((await post({ action: "approve_reply", body })).status).toBe(400);
	expect((await post({ action: "preview", body: " " })).status).toBe(400);
	expect((await post({ action: "lookup" })).status).toBe(409);
	expect((await post({ action: "review", note: " " })).status).toBe(400);
	const preview = await post({ action: "preview", body });
	expect(preview.status).toBe(200);
	const { revision } = await preview.json() as { revision: string };
	expect((await post({ action: "approve_reply", body, revision, key: "question:999" })).status).toBe(409);
	expect((await AbuseRepository.listQueuedJobsForReport(reportId)).filter((job) => job.jobType === "answer_provider_question")).toHaveLength(0);
	expect((await post({ action: "approve_reply", body, revision })).status).toBe(200);
	expect((await post({ action: "approve_reply", body, revision })).status).toBe(409);
});

for (const routeStatus of ["acknowledged", "awaiting_provider_reply"] as const) {
	test(`a temporary DSN bounce for an operator follow-up answer on an ${routeStatus} route preserves the original report, queues no complaint resend, and reopens the question in the inbox`, async () => {
		const { reportId, host, ref, message } = await question();
		const db = await getDb();
		if (routeStatus === "acknowledged") {
			db.update(abuseProviderRoutes).set({ status: "acknowledged" }).where(eq(abuseProviderRoutes.id, host)).run();
		}
		const initialRun = (await AbuseRepository.listProviderRunsForReport(reportId))
			.find((run) => run.routeId === host)!;
		const initialOutbound = (await AbuseRepository.listMailForReport(reportId))
			.find((item) => item.routeId === host && item.direction === "outbound")!;
		expect(initialOutbound.status).toBe("sent");

		const draft = await previewProviderAnswer(ref, body);
		await approveProviderAnswer(ref, body, draft.revision);
		const queued = (await AbuseRepository.listQueuedJobsForReport(reportId))
			.find((candidate) => candidate.jobType === "answer_provider_question")!;
		const job = (await AbuseRepository.latestJobByDedupeKey(queued.dedupeKey!))!;

		const sentMessageIds: string[] = [];
		const send: typeof sendAbuseEmailRoute = (params) => sendAbuseEmailRoute({
			...params,
			transport: {
				sendMail: async () => {
					const latest = db.select().from(abuseMailMessages)
						.where(eq(abuseMailMessages.routeId, host)).all()
						.findLast((row) => row.direction === "outbound");
					if (latest?.messageId) sentMessageIds.push(latest.messageId);
					return { messageId: latest?.messageId ?? "<answer@phishing.support>" };
				},
			},
		});
		await dispatchProviderAnswer(job, { send });
		expect(sentMessageIds).toHaveLength(1);
		const answerMessageId = sentMessageIds[0]!;
		expect(answerMessageId).not.toBe(initialOutbound.messageId);
		expect(await listProviderTasks()).toEqual([]);

		// Persist a temporary 4xx DSN bounce referencing the follow-up answer's exact Message-ID.
		const dsn = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId,
			routeId: host,
			kind: "bounce",
			fromAddress: "MAILER-DAEMON@relay.example",
			toAddresses: ["bounces@phishing.support"],
			subject: "Undelivered Mail Returned to Sender",
			textBody: [
				"Action: delayed",
				"Status: 4.4.1",
				"Diagnostic-Code: smtp; 451 4.4.1 Temporary recipient lookup failure",
			].join("\r\n"),
			messageId: `<dsn-${routeStatus}@relay.example>`,
			inReplyTo: answerMessageId,
			references: [answerMessageId],
			mailbox: "INBOX",
			uidValidity: 5,
			uid: routeStatus === "acknowledged" ? 201 : 202,
			rawMime: { name: `dsn-${routeStatus}.eml`, buffer: Buffer.from("Action: delayed\r\nStatus: 4.4.1") },
			attachments: [],
		});
		await classifyReply(dsn.id);

		// Original report delivery, run, and route status MUST remain untouched.
		expect(await AbuseRepository.getRoute(host)).toMatchObject({ status: routeStatus });
		expect(db.select().from(abuseProviderRuns).where(eq(abuseProviderRuns.id, initialRun!.id)).get()).toMatchObject({
			executionStatus: "delivered",
		});
		expect(await AbuseRepository.getMailMessage(initialOutbound.id)).toMatchObject({ status: "sent" });

		// The bounced follow-up answer MUST be recorded as failed, with zero complaint resend queued.
		const answerRow = db.select().from(abuseMailMessages)
			.where(eq(abuseMailMessages.messageId, answerMessageId)).get();
		expect(answerRow).toMatchObject({ status: "failed" });
		expect(answerRow?.error).toContain("451");
		const sendEmailJobs = db.select().from(jobs).where(eq(jobs.routeId, host)).all()
			.filter((candidate) => candidate.jobType === "send_email");
		expect(sendEmailJobs).toEqual([]);

		// The failed answer MUST reopen the question in the operator inbox and allow a fresh preview.
		const tasks = await listProviderTasks();
		expect(tasks).toMatchObject([{ kind: "question", routeId: String(host), questionId: String(message.id) }]);
		const retriedDraft = await previewProviderAnswer({ routeId: host, key: tasks[0]!.key }, `${body} Retried.`);
		expect(retriedDraft).toMatchObject({ to: "abuse@hosting.example", channel: "email" });

		// Replaying classification on the same DSN is a harmless no-op.
		await classifyReply(dsn.id);
		expect(await AbuseRepository.getRoute(host)).toMatchObject({ status: routeStatus });
		expect(db.select().from(jobs).where(eq(jobs.routeId, host)).all().filter((candidate) => candidate.jobType === "send_email")).toEqual([]);
	});
}

test("a permanent 5xx DSN bounce for an operator follow-up answer does not open fallback contact routes or demote the original report", async () => {
	const { reportId, host, ref, message } = await question();
	const db = await getDb();
	const routesBefore = await AbuseRepository.listRoutes(reportId);
	const draft = await previewProviderAnswer(ref, body);
	await approveProviderAnswer(ref, body, draft.revision);
	const queued = (await AbuseRepository.listQueuedJobsForReport(reportId))
		.find((candidate) => candidate.jobType === "answer_provider_question")!;
	const job = (await AbuseRepository.latestJobByDedupeKey(queued.dedupeKey!))!;

	let answerMessageId = "";
	const send: typeof sendAbuseEmailRoute = (params) => sendAbuseEmailRoute({
		...params,
		transport: {
			sendMail: async () => {
				const latest = db.select().from(abuseMailMessages)
					.where(eq(abuseMailMessages.routeId, host)).all()
					.findLast((row) => row.direction === "outbound");
				answerMessageId = latest?.messageId ?? "";
				return { messageId: answerMessageId };
			},
		},
	});
	await dispatchProviderAnswer(job, { send });
	expect(answerMessageId).toBeTruthy();

	const dsn = await AbuseRepository.persistInboundMailWithArtifacts({
		reportId,
		routeId: host,
		kind: "bounce",
		fromAddress: "MAILER-DAEMON@relay.example",
		toAddresses: ["bounces@phishing.support"],
		subject: "Undelivered Mail Returned to Sender",
		textBody: [
			"Action: failed",
			"Status: 5.1.1",
			"Diagnostic-Code: smtp; 550 5.1.1 User unknown",
		].join("\r\n"),
		messageId: "<dsn-perm-followup@relay.example>",
		inReplyTo: answerMessageId,
		references: [answerMessageId],
		mailbox: "INBOX",
		uidValidity: 5,
		uid: 205,
		rawMime: { name: "dsn-perm.eml", buffer: Buffer.from("Action: failed\r\nStatus: 5.1.1") },
		attachments: [],
	});
	await classifyReply(dsn.id);

	expect(await AbuseRepository.getRoute(host)).toMatchObject({ status: "awaiting_provider_reply" });
	expect((await AbuseRepository.listRoutes(reportId)).map((route) => route.id)).toEqual(routesBefore.map((route) => route.id));
	expect(db.select().from(abuseMailMessages).where(eq(abuseMailMessages.messageId, answerMessageId)).get()).toMatchObject({ status: "failed" });
	expect(await listProviderTasks()).toMatchObject([{ kind: "question", routeId: String(host), questionId: String(message.id) }]);
});

test("real RFC 3464 DSN wrapping dispatchProviderAnswer MIME headers (including References with initial Message-ID) settles only the follow-up bounce", async () => {
	const { reportId, host, ref, message } = await question();
	const db = await getDb();
	const initialOutbound = (await AbuseRepository.listMailForReport(reportId))
		.find((item) => item.routeId === host && item.direction === "outbound")!;
	expect(initialOutbound.status).toBe("sent");
	expect(initialOutbound.messageId).toBeTruthy();

	const draft = await previewProviderAnswer(ref, body);
	await approveProviderAnswer(ref, body, draft.revision);
	const queued = (await AbuseRepository.listQueuedJobsForReport(reportId))
		.find((candidate) => candidate.jobType === "answer_provider_question")!;
	const job = (await AbuseRepository.latestJobByDedupeKey(queued.dedupeKey!))!;

	let rawAnswerMime = "";
	let answerMessageId = "";
	const send: typeof sendAbuseEmailRoute = (params) => sendAbuseEmailRoute({
		...params,
		transport: {
			sendMail: async (mail) => {
				rawAnswerMime = mail.raw.toString("utf8");
				const latest = db.select().from(abuseMailMessages)
					.where(eq(abuseMailMessages.routeId, host)).all()
					.findLast((row) => row.direction === "outbound");
				answerMessageId = latest?.messageId ?? "";
				return { messageId: answerMessageId };
			},
		},
	});
	await dispatchProviderAnswer(job, { send });
	expect(answerMessageId).toBeTruthy();
	expect(rawAnswerMime).toContain(initialOutbound.messageId!);
	expect(rawAnswerMime).toContain(answerMessageId);
	expect(await listProviderTasks()).toEqual([]);

	const headerEnd = rawAnswerMime.search(/\r?\n\r?\n/);
	const returnedHeaders = headerEnd >= 0 ? rawAnswerMime.slice(0, headerEnd) : rawAnswerMime;
	const boundary = "rfc3464-followup-dsn";
	const rawDsn = Buffer.from([
		"From: Mail Delivery System <mailer-daemon@mx.hosting.example>",
		"To: support@phishing.support",
		"Subject: Undelivered Mail Returned to Sender",
		"Message-ID: <dsn-rfc3464-followup@mx.hosting.example>",
		"Auto-Submitted: auto-replied",
		"MIME-Version: 1.0",
		`Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
		"",
		`--${boundary}`,
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Your follow-up could not be delivered.",
		`--${boundary}`,
		"Content-Type: message/delivery-status",
		"",
		"Reporting-MTA: dns; mx.hosting.example",
		"Action: failed",
		"Status: 5.1.1",
		"Diagnostic-Code: smtp; 550 5.1.1 Recipient mailbox unavailable",
		`--${boundary}`,
		"Content-Type: text/rfc822-headers",
		"",
		returnedHeaders,
		"",
		`--${boundary}--`,
	].join("\r\n"));

	const parsed = await simpleParser(rawDsn);
	const matched = await matchProviderReply(parsed, ["support@phishing.support"]);
	expect(matched).toMatchObject({ kind: "reply", mailKind: "bounce", route: { id: host } });
	if (matched.kind !== "reply") throw new Error("Expected bounce match.");
	const stored = await storeProviderReply({
		route: matched.route,
		mailKind: matched.mailKind,
		bouncedMessageIds: matched.bouncedMessageIds,
		parsed,
		raw: rawDsn,
		recipientAddresses: ["support@phishing.support"],
		mailbox: "INBOX",
		uidValidity: 5,
		uid: 210,
	});
	await classifyReply(stored.messageId);

	expect(await AbuseRepository.getRoute(host)).toMatchObject({ status: "awaiting_provider_reply" });
	expect(await AbuseRepository.getMailMessage(initialOutbound.id)).toMatchObject({ status: "sent" });
	expect(db.select().from(abuseMailMessages).where(eq(abuseMailMessages.messageId, answerMessageId)).get()).toMatchObject({ status: "failed" });
	expect(await listProviderTasks()).toMatchObject([{ kind: "question", routeId: String(host), questionId: String(message.id) }]);
});

test("plain-text bounce carrying both initial and follow-up Message-IDs in references resolves to the follow-up without demoting the route", async () => {
	const { reportId, host, ref, message } = await question();
	const db = await getDb();
	const initialOutbound = (await AbuseRepository.listMailForReport(reportId))
		.find((item) => item.routeId === host && item.direction === "outbound")!;

	const draft = await previewProviderAnswer(ref, body);
	await approveProviderAnswer(ref, body, draft.revision);
	const queued = (await AbuseRepository.listQueuedJobsForReport(reportId))
		.find((candidate) => candidate.jobType === "answer_provider_question")!;
	const job = (await AbuseRepository.latestJobByDedupeKey(queued.dedupeKey!))!;

	let answerMessageId = "";
	const send: typeof sendAbuseEmailRoute = (params) => sendAbuseEmailRoute({
		...params,
		transport: {
			sendMail: async () => {
				const latest = db.select().from(abuseMailMessages)
					.where(eq(abuseMailMessages.routeId, host)).all()
					.findLast((row) => row.direction === "outbound");
				answerMessageId = latest?.messageId ?? "";
				return { messageId: answerMessageId };
			},
		},
	});
	await dispatchProviderAnswer(job, { send });
	expect(answerMessageId).toBeTruthy();

	const plainBounce = await AbuseRepository.persistInboundMailWithArtifacts({
		reportId,
		routeId: host,
		kind: "bounce",
		fromAddress: "MAILER-DAEMON@relay.example",
		toAddresses: ["support@phishing.support"],
		subject: "Mail delivery failed: returning message to sender",
		textBody: "Action: failed\r\nStatus: 5.1.1\r\nDiagnostic-Code: smtp; 550 5.1.1 User unknown",
		messageId: "<plain-bounce-both-ids@relay.example>",
		references: [initialOutbound.messageId!, answerMessageId],
		mailbox: "INBOX",
		uidValidity: 5,
		uid: 211,
		rawMime: { name: "plain-bounce.eml", buffer: Buffer.from("550 5.1.1 User unknown") },
		attachments: [],
	});
	await classifyReply(plainBounce.id);

	expect(await AbuseRepository.getRoute(host)).toMatchObject({ status: "awaiting_provider_reply" });
	expect(await AbuseRepository.getMailMessage(initialOutbound.id)).toMatchObject({ status: "sent" });
	expect(db.select().from(abuseMailMessages).where(eq(abuseMailMessages.messageId, answerMessageId)).get()).toMatchObject({ status: "failed" });
	expect(await listProviderTasks()).toMatchObject([{ kind: "question", routeId: String(host), questionId: String(message.id) }]);
});
