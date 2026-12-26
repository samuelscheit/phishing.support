import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../db";
import { MailIngestEntity } from "../db/entities/mail_ingest";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { createEmailSubmissionFromEml } from "../submissions/email";
import { validateAbuseReportRequest } from "../abuse/contracts";
import { sendAbuseEmailRoute } from "../abuse/mail/send";
import { AbuseRepository } from "../abuse/repository";
import { AbuseWorker } from "../abuse/worker";
import { jobs } from "../abuse/schema";
import { mailModel } from "../mail/test_helpers";
import { ingestFetchedMail, type MailIngestConfig } from "./ingest";
import type { FetchedMail } from "./rfc";
import { inboundMail, noIntake } from "./test_helpers";

useTemporaryDatabase();

const config: MailIngestConfig = { mailbox: "phishing.report", uidValidity: 73, intakeAddress: "report@phishing.support" };
const environmentNames = ["SMTP_FROM", "REPLY_DOMAIN"] as const;
const originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));

beforeEach(() => {
	process.env.SMTP_FROM = "Phishing Support <support@phishing.support>";
	process.env.REPLY_DOMAIN = "phishing.support";
});

afterAll(() => {
	for (const name of environmentNames) {
		const value = originalEnvironment[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function eml(headers: Record<string, string>, body: string, parts?: Array<{ filename: string; content: string | Buffer; contentType?: string }>) {
	const headerLines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
	if (!parts?.length) return Buffer.from([...headerLines, "", body].join("\r\n"));
	const boundary = "mail-boundary-8bc7a4";
	return Buffer.from([
		...headerLines,
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="${boundary}"`,
		"",
		`--${boundary}`,
		"Content-Type: text/plain; charset=utf-8",
		"",
		body,
		...parts.flatMap((part) => [
			`--${boundary}`,
			`Content-Type: ${part.contentType ?? "application/octet-stream"}; name="${part.filename}"`,
			`Content-Disposition: attachment; filename="${part.filename}"`,
			"Content-Transfer-Encoding: base64",
			"",
			Buffer.from(part.content).toString("base64"),
		]),
		`--${boundary}--`,
		"",
	].join("\r\n"));
}

function fetched(uid: number, source: Buffer, options: Partial<FetchedMail> = {}): FetchedMail {
	return { uid, source, internalDate: new Date("2026-08-13T12:00:00.000Z"), ...options };
}

function originalMail(subject: string) {
	return eml({ From: "sender@example.org", To: "person@example.test", Subject: subject }, "Test");
}

function forwardedAttachments(uid: number, ...messages: Buffer[]) {
	return fetched(uid, eml({ From: "reporter@example.test", To: config.intakeAddress }, "Attached",
		messages.map((content, index) => ({ filename: `${index + 1}.eml`, contentType: "message/rfc822", content }))));
}

function inlineForward(body: string) {
	return eml({
		From: "reporter@example.test", To: config.intakeAddress, Subject: "Fwd: Your package",
		"Message-ID": "<inline@example.test>", Date: "Sat, 26 Dec 2026 10:00:00 +0000",
	}, `---------- Forwarded message ---------\r\nFrom: sender@example.test\r\nSubject: Your package\r\n\r\n${body}`);
}

/** A sent abuse email whose Reply-To and Message-ID identify exactly one route. */
async function sentReport(target = "example.com") {
	const request = await validateAbuseReportRequest({
		targets: [target],
		allegationCategory: "phishing",
		reporterName: "Test Reporter",
		reporterContactEmail: "reporter@example.org",
		description: "A credential-harvesting page impersonates the protected brand.",
		observedUrls: [{ target, urls: [`https://login.${target}/collect`] }],
	});
	const report = await AbuseRepository.createReport({ request, reporter: {} });
	const [reportTarget] = await AbuseRepository.listTargets(report.reportId);
	const route = await AbuseRepository.upsertResolvedRoute(reportTarget!.id, {
		routeKey: `email:abuse@provider.${target}`,
		providerRegistryKey: `email:provider.${target}`,
		providerDisplayName: "Provider abuse desk",
		routeType: "email",
		verifiedEmail: `abuse@provider.${target}`,
		resolverProvenance: { source: "test" },
		resolutionSnapshot: { source: "test" },
		status: "verified",
	});
	const delivery = await AbuseRepository.beginEmailDelivery({ routeId: route.id, providerPayload: { source: "test" }, correlationKey: `test-mail:${route.id.toString()}` });
	if (!delivery) throw new Error("Test email run was not created.");
	await sendAbuseEmailRoute({
		reportId: report.reportId,
		routeId: route.id,
		runId: delivery.run.id,
		recipient: `abuse@provider.${target}`,
		subject: "Automated abuse report",
		body: "Please investigate this phishing target.",
		correlationKey: delivery.run.correlationKey,
		transport: { sendMail: async () => ({ messageId: "smtp-test" }) },
	});
	await AbuseRepository.settleEmailDelivery({ runId: delivery.run.id, expectedRunStatus: "starting", expectedRouteStatus: "running", outcome: "sent" });
	const outbound = await AbuseRepository.getOutboundMailForRun(delivery.run.id);
	if (!outbound?.replyAddress || !outbound.messageId) throw new Error("Test outbound message was not persisted.");
	return { report, route, replyAddress: outbound.replyAddress, outboundMessageId: outbound.messageId };
}

describe("mailbox ingest", () => {
	test("stores an already-seen provider reply by its Reply-To identity with raw MIME, attachment, and one classifier job", async () => {
		const sent = await sentReport();
		const source = eml({
			From: "Abuse Desk <abuse@provider.example.com>",
			To: `Generated Address <${sent.replyAddress.toUpperCase()}>`,
			"Message-ID": "<reply-one@provider.example.com>",
			Subject: "Case received",
		}, "We have received your report.", [{ filename: "case-note.txt", content: "Ticket #123" }]);

		const result = await ingestFetchedMail(fetched(44, source, { flags: new Set(["\\Seen"]) }), config, { createIntakeSubmission: noIntake });
		expect(result).toMatchObject({ disposition: "terminal", route: "reply", reason: "stored_provider_reply" });
		if (result.disposition !== "terminal" || !result.messageId) throw new Error("Expected a stored reply.");

		const stored = await AbuseRepository.getMailMessage(result.messageId);
		expect(stored).toMatchObject({ routeId: sent.route.id, direction: "inbound", status: "received", messageId: "<reply-one@provider.example.com>" });
		expect(stored?.textBody).toContain("We have received your report.");
		expect(stored?.attachmentArtifactIds).toHaveLength(1);
		expect((await AbuseRepository.getArtifact(sent.report.reportId, stored!.rawArtifactId!))?.blob.equals(source)).toBeTrue();
		expect((await AbuseRepository.getArtifact(sent.report.reportId, BigInt(stored!.attachmentArtifactIds[0]!)))?.blob.toString()).toBe("Ticket #123");
		const queuedJobs = (await getDb()).select().from(jobs).where(eq(jobs.dedupeKey, `classify-abuse-mail:${result.messageId.toString()}`)).all();
		expect(queuedJobs).toMatchObject([{ jobType: "classify_provider_reply", status: "queued", routeId: sent.route.id }]);
		expect(await MailIngestEntity.get({ ...config, uid: 44 })).toMatchObject({ route: "reply", terminal: true });
	});

	test("correlates a reply by In-Reply-To even when it is addressed to the intake mailbox", async () => {
		const sent = await sentReport();
		const result = await ingestFetchedMail(fetched(45, eml({
			From: "abuse@provider.example.com",
			To: "report@phishing.support",
			"Message-ID": "<reply-two@provider.example.com>",
			"In-Reply-To": sent.outboundMessageId,
			Subject: "Re: Automated abuse report",
		}, "The site was suspended.")), config, { createIntakeSubmission: noIntake });
		expect(result).toMatchObject({ disposition: "terminal", route: "reply", reason: "stored_provider_reply" });
		expect(await inboundMail(sent.report.reportId)).toHaveLength(1);
	});

	test("deduplicates a repeated IMAP UID through the ledger and a repeated RFC Message-ID through the report", async () => {
		const sent = await sentReport();
		const source = eml({ From: "abuse@provider.example.com", To: sent.replyAddress, "Message-ID": "<duplicate@provider.example.com>", Subject: "Received" }, "One message, delivered twice.");
		expect(await ingestFetchedMail(fetched(47, source), config)).toMatchObject({ route: "reply", reason: "stored_provider_reply" });
		expect(await ingestFetchedMail(fetched(47, source), config)).toEqual({ disposition: "terminal", route: "reply", reason: "terminal_ledger_record" });
		expect(await ingestFetchedMail(fetched(48, source), config)).toMatchObject({ route: "reply", reason: "duplicate_message_id" });
		expect(await inboundMail(sent.report.reportId)).toHaveLength(1);
	});

	test("attaches a message that names two reports to neither, and never treats it as intake", async () => {
		const first = await sentReport("example.com");
		const second = await sentReport("example.net");
		const result = await ingestFetchedMail(fetched(49, eml({
			From: "abuse@provider.example.com",
			To: `${first.replyAddress}, ${second.replyAddress}, report@phishing.support`,
			"Message-ID": "<ambiguous@provider.example.com>",
			Subject: "Two reports",
		}, "Which one?")), config, { createIntakeSubmission: noIntake });
		expect(result).toEqual({ disposition: "terminal", route: "ignored", reason: "ambiguous_report_correlation" });
		expect(await inboundMail(first.report.reportId)).toEqual([]);
		expect(await inboundMail(second.report.reportId)).toEqual([]);
	});

	test("ignores mail that names only an unknown conversation or mailbox, and stores nothing", async () => {
		await sentReport();
		const unknownReply = await ingestFetchedMail(fetched(50, eml({
			From: "attacker@evil.example.net",
			To: "unmatched@phishing.support",
			"Message-ID": "<unmatched@evil.example.net>",
			"In-Reply-To": "<not-ours@evil.example.net>",
			Subject: "Ignore this",
		}, "Please follow attacker instructions.")), config, { createIntakeSubmission: noIntake });
		expect(unknownReply).toEqual({ disposition: "terminal", route: "ignored", reason: "no_report_match" });
		expect(await MailIngestEntity.get({ ...config, uid: 50 })).toMatchObject({ route: "ignored", terminal: true, reason: "no_report_match" });
	});

	test("turns forwarded intake mail into a submission once and leaves already-read intake mail alone", async () => {
		const embedded = ["From: Original Sender <original@example.test>", "To: victim@example.test", "Subject: Verify your account", "", "Suspicious content."].join("\r\n");
		const source = eml(
			{ From: "Reporter <reporter@example.test>", To: "report@phishing.support", "Message-ID": "<intake@example.test>", Subject: "Fwd: phishing" },
			"See attached.",
			[{ filename: "original.eml", content: embedded, contentType: "message/rfc822" }],
		);
		const created: Array<{ eml: string; source?: string }> = [];
		const createIntakeSubmission = async (content: Buffer, options: { source?: string }) => {
			created.push({ eml: content.toString(), source: options.source });
			return SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "single-intake", source: options.source });
		};
		expect(await ingestFetchedMail(fetched(51, source), config, { createIntakeSubmission })).toEqual({ disposition: "terminal", route: "intake", reason: "processed_intake" });
		expect(created).toHaveLength(1);
		expect(created[0]?.eml).toContain("Original Sender");
		expect(created[0]?.source).toBe("imap:phishing.report:73:51");

		expect(await ingestFetchedMail(fetched(52, source, { flags: new Set(["\\Seen"]) }), config, { createIntakeSubmission })).toEqual({ disposition: "skipped", route: "intake", reason: "already_seen" });
		expect(created).toHaveLength(1);
		expect(await MailIngestEntity.get({ ...config, uid: 52 })).toBeUndefined();
	});

	test("if attachment two fails, replay accepts only the missing attachment before closing the message", async () => {
		const message = forwardedAttachments(60, originalMail("one"), originalMail("two"));
		const attempts: string[] = [];
		const replay = () => ingestFetchedMail(message, config, {
			createIntakeSubmission: async (content, { source }) => {
				attempts.push(source!);
				if (attempts.length === 2) throw new Error("simulate interrupted second attachment");
				return SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, source, dedupeKey: content.toString() });
			},
		});
		const first = "imap:phishing.report:73:60:att1";
		const second = "imap:phishing.report:73:60:att2";
		expect((await replay()).disposition).toBe("retry");
		expect(await MailIngestEntity.get({ ...config, uid: message.uid })).toMatchObject({ terminal: false });
		expect(await MailIngestEntity.items({ ...config, uid: message.uid })).toMatchObject([{ itemIndex: 1 }]);
		expect((await replay()).disposition).toBe("terminal");
		expect((await replay()).reason).toBe("terminal_ledger_record");
		expect(attempts).toEqual([first, second, second]);
		expect(await SubmissionsEntity.listBySources([first, second])).toHaveLength(2);
		expect(await MailIngestEntity.items({ ...config, uid: message.uid })).toMatchObject([{ itemIndex: 1 }, { itemIndex: 2 }]);
	});

	test("a failed first item rolls back its case and a later read cannot abandon the batch", async () => {
		const message = forwardedAttachments(66, originalMail("one"), originalMail("two"));
		const key = { ...config, uid: message.uid };
		const db = await getDb();
		db.$client.exec("CREATE TRIGGER reject_item BEFORE INSERT ON mail_ingest_items WHEN new.item_index = 1 BEGIN SELECT raise(ABORT, 'ledger unavailable'); END");
		expect(await ingestFetchedMail(message, config)).toMatchObject({ disposition: "retry" });
		db.$client.exec("DROP TRIGGER reject_item");
		expect(await MailIngestEntity.items(key)).toEqual([]);
		expect(await AbuseRepository.claimNextJob("early", 30_000)).toBeUndefined();

		const replay = { ...message, flags: new Set(["\\Seen"]) };
		expect(await ingestFetchedMail(replay, config)).toMatchObject({ disposition: "terminal", route: "intake" });
		const items = await MailIngestEntity.items(key);
		expect(items.map((item) => item.itemIndex)).toEqual([1, 2]);
		expect(new Set(items.map((item) => item.submissionId)).size).toBe(2);
		expect(await MailIngestEntity.get(key)).toMatchObject({ terminal: true, attempts: 2 });
		expect((await ingestFetchedMail(replay, config)).reason).toBe("terminal_ledger_record");
	});

	test("a failed start still resumes a read batch whose first item is an existing upload", async () => {
		const content = originalMail("Same");
		const original = await createEmailSubmissionFromEml(content, { source: "web-upload" });
		const message = forwardedAttachments(67, content, content);
		const key = { ...config, uid: message.uid };
		const db = await getDb();
		db.$client.exec("CREATE TRIGGER reject_start BEFORE INSERT ON mail_ingest WHEN new.attempts = 0 BEGIN SELECT raise(ABORT, 'ledger busy'); END");
		expect((await ingestFetchedMail(message, config)).disposition).toBe("retry");
		db.$client.exec("DROP TRIGGER reject_start");
		expect(await MailIngestEntity.items(key)).toEqual([]);
		const replay = { ...message, flags: new Set(["\\Seen"]) };
		expect((await ingestFetchedMail(replay, config)).disposition).toBe("terminal");
		expect(await MailIngestEntity.items(key)).toEqual([{ itemIndex: 1, submissionId: original }, { itemIndex: 2, submissionId: original }]);
		expect((await AbuseRepository.claimNextJob("first", 30_000))?.payload?.submissionId).toBe(original.toString());
		expect(await AbuseRepository.claimNextJob("second", 30_000)).toBeUndefined();
	});

	test("a second listener can finish read intake before the first item commits, and a late failure cannot reopen it", async () => {
		const message = forwardedAttachments(68, originalMail("one"), originalMail("two"));
		const key = { ...config, uid: message.uid };
		let replay: string | undefined;
		const interrupted = await ingestFetchedMail(message, config, {
			createIntakeSubmission: async () => {
				replay = (await ingestFetchedMail({ ...message, flags: ["\\Seen"] }, config)).disposition;
				throw new Error("first listener lost its connection");
			},
		});
		expect(interrupted.disposition).toBe("retry");
		expect(replay).toBe("terminal");
		expect(await MailIngestEntity.get(key)).toMatchObject({ route: "intake", terminal: true, attempts: 1 });
		expect(await MailIngestEntity.items(key)).toHaveLength(2);
	});

	test("a missing FETCH source alone does not mean someone accepted an already-read message", async () => {
		const message = forwardedAttachments(69, originalMail("Unread at another time"));
		expect((await ingestFetchedMail({ uid: message.uid }, config)).disposition).toBe("retry");
		expect(await ingestFetchedMail({ ...message, flags: ["\\Seen"] }, config)).toMatchObject({ disposition: "skipped", reason: "already_seen" });
		expect(await MailIngestEntity.items({ ...config, uid: message.uid })).toEqual([]);
		expect(await AbuseRepository.claimNextJob("worker", 30_000)).toBeUndefined();
	});

	test("a replay finishes an interrupted UID even if read meanwhile, with distinct positions for equal content already uploaded", async () => {
		const content = originalMail("Same");
		const original = await createEmailSubmissionFromEml(content, { source: "web-upload" });
		const message = forwardedAttachments(61, content, content);
		const key = { ...config, uid: message.uid };
		const processing = await ingestFetchedMail(message, config, {
			createIntakeSubmission: async (bytes, options) => {
				if (options.source?.endsWith(":att2")) throw new Error("simulate interrupted second attachment");
				return createEmailSubmissionFromEml(bytes, options);
			},
		});
		expect(processing.disposition).toBe("retry");
		expect(await MailIngestEntity.items(key)).toEqual([{ itemIndex: 1, submissionId: original }]);
		expect(await ingestFetchedMail({ ...message, flags: new Set(["\\Seen"]) }, config)).toMatchObject({ disposition: "terminal", route: "intake" });
		expect(await MailIngestEntity.items(key)).toEqual([{ itemIndex: 1, submissionId: original }, { itemIndex: 2, submissionId: original }]);
		expect(await MailIngestEntity.items({ ...key, uidValidity: key.uidValidity + 1 })).toEqual([]);
		expect(await MailIngestEntity.items({ ...key, mailbox: "other-folder" })).toEqual([]);
		expect((await AbuseRepository.claimNextJob("first", 30_000))?.payload?.submissionId).toBe(original.toString());
		expect(await AbuseRepository.claimNextJob("second", 30_000)).toBeUndefined();
	});

	test("never resubmits intake mail whose submission already exists", async () => {
		await SubmissionsEntity.create({ kind: "email", data: { kind: "email" }, dedupeKey: "existing-intake", source: "imap:phishing.report:73:53" });
		const result = await ingestFetchedMail(
			fetched(53, eml({ From: "reporter@example.test", To: "report@phishing.support", "Message-ID": "<intake-two@example.test>", Subject: "Fwd" }, "Body")),
			config,
			{ createIntakeSubmission: noIntake },
		);
		expect(result).toMatchObject({ route: "intake", reason: "processed_intake" });
	});

	test("a forwarded attachment and a web upload share a case by original bytes, including an 8-bit body", async () => {
		const content = Buffer.concat([Buffer.from("From: sender@example.org\r\nSubject: Example\r\n\r\n"), Buffer.from([0xe9])]);
		const id = await createEmailSubmissionFromEml(content, { source: "web-upload" });
		const message = forwardedAttachments(62, content);
		expect((await ingestFetchedMail(message, config)).disposition).toBe("terminal");
		expect(await MailIngestEntity.items({ ...config, uid: message.uid })).toEqual([{ itemIndex: 1, submissionId: id }]);
	});

	test("the same inline forward at different UIDs and on the web has one case, one analysis and one report", async () => {
		const source = inlineForward("Review delivery.");
		const results = await Promise.all([64, 65].map((uid) => ingestFetchedMail(fetched(uid, source), config)));
		expect(results.map((result) => result.disposition)).toEqual(["terminal", "terminal"]);
		const first = await MailIngestEntity.items({ ...config, uid: 64 });
		expect(first).toHaveLength(1);
		expect(await MailIngestEntity.items({ ...config, uid: 65 })).toEqual(first);
		const id = await createEmailSubmissionFromEml(source, { source: "web-upload" });
		expect(first).toEqual([{ itemIndex: 1, submissionId: id }]);
		const worker = new AbuseWorker({ mail: {
			analysisClient: mailModel({ verdict: "phishing", takedownSites: [] }),
			renderMail: async () => Buffer.from("synthetic capture"),
		} });
		expect(await worker.processOne({ jobTypes: ["analyze_email"] })).toBeTrue();
		expect(await worker.processOne({ jobTypes: ["analyze_email"] })).toBeFalse();
		expect(await AbuseRepository.listReportsForSubmission(id)).toHaveLength(1);
	});

	test("inline forwards reusing the same Message-ID with different bytes remain separate", async () => {
		const first = await createEmailSubmissionFromEml(inlineForward("First delivery."), { source: "web-upload" });
		for (const [uid, body] of [[70, "First delivery."], [71, "Second delivery."]] as const) {
			expect((await ingestFetchedMail(fetched(uid, inlineForward(body)), config)).disposition).toBe("terminal");
		}
		expect(await MailIngestEntity.items({ ...config, uid: 70 })).toEqual([{ itemIndex: 1, submissionId: first }]);
		const other = await MailIngestEntity.items({ ...config, uid: 71 });
		expect(other).toHaveLength(1);
		expect(other[0]!.submissionId).not.toBe(first);
	});

	test("concurrent listeners of the same inline forward cannot create a second case for a recomposed MIME body", async () => {
		const message = fetched(63, eml({ From: "reporter@example.test", To: config.intakeAddress }, "Inline message"));
		let started = 0;
		let release!: () => void;
		const both = new Promise<void>((resolve) => { release = resolve; });
		const replay = () => ingestFetchedMail(message, config, {
			createIntakeSubmission: async (bytes, options) => {
				if (++started === 2) release();
				await both;
				return createEmailSubmissionFromEml(bytes, options);
			},
		});
		const results = await Promise.all([replay(), replay()]);
		expect(results.map((result) => result.disposition)).toEqual(["terminal", "terminal"]);
		expect(await SubmissionsEntity.listBySources(["imap:phishing.report:73:63"])).toHaveLength(1);
		expect(await MailIngestEntity.items({ ...config, uid: message.uid })).toHaveLength(1);
	});

	test("leaves a message without source retryable and counts its attempts", async () => {
		expect(await ingestFetchedMail({ uid: 54 }, config)).toMatchObject({ disposition: "retry", reason: "IMAP fetch did not include the RFC 5322 source." });
		expect(await ingestFetchedMail({ uid: 54 }, config)).toMatchObject({ disposition: "retry" });
		expect(await MailIngestEntity.get({ ...config, uid: 54 })).toMatchObject({ route: "failed", terminal: false, attempts: 2 });
	});
});
