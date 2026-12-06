import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../../db/test_helpers";
import { validateAbuseReportRequest } from "../contracts";
import { createAbuseEmailDraft, type AbuseEmailDraft } from "../mail/draft";
import { sendAbuseEmailRoute } from "../mail/send";
import { AbuseRepository } from "../repository";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { emailRoute } from "../providers";
import { reportConfirmedEmailPhishing } from "../submission_reports";
import { EMAIL_DRAFT_INTEGRITY_FAILURE, requeueEmailRoutesWithUnreadableDraft, sendEmail } from "./email";
import { getDb } from "../../db";
import { jobs } from "../schema";
import { eq } from "drizzle-orm";
import { resolveReport } from "./resolution";

useTemporaryDatabase();

const originalAbuseSmtpFrom = process.env.SMTP_FROM;
const originalAbuseReplyDomain = process.env.REPLY_DOMAIN;

beforeEach(() => {
	process.env.SMTP_FROM = "support@phishing.support";
	process.env.REPLY_DOMAIN = "phishing.support";
});

afterAll(() => {
	if (originalAbuseSmtpFrom === undefined) delete process.env.SMTP_FROM;
	else process.env.SMTP_FROM = originalAbuseSmtpFrom;
	if (originalAbuseReplyDomain === undefined) delete process.env.REPLY_DOMAIN;
	else process.env.REPLY_DOMAIN = originalAbuseReplyDomain;
});

async function setupRoute(recipient = "abuse@provider.example") {
	const request = await validateAbuseReportRequest({
		targets: ["example.com"],
		allegationCategory: "phishing",
		reporterName: "Test Reporter",
		reporterContactEmail: "reporter@example.org",
		description: "A long analyst report that must never be copied verbatim into a provider email. It identifies a credential collection page and includes many forensic details.",
		observedUrls: [{ target: "example.com", urls: ["https://login.example.com/collect"] }],
	});
	const created = await AbuseRepository.createReport({ request, reporter: {} });
	const [target] = await AbuseRepository.listTargets(created.reportId);
	if (!target) throw new Error("Target was not created.");
	const route = await AbuseRepository.upsertResolvedRoute(target.id, {
		routeKey: `email:${recipient}`,
		providerRegistryKey: `email:${recipient.split("@")[1]}`,
		providerDisplayName: "Provider Abuse Desk",
		routeType: "email",
		verifiedEmail: recipient,
		resolverProvenance: { source: "test" },
		resolutionSnapshot: { registrar: { identity: { organization: "Provider Example LLC" } } },
		status: "verified",
	});
	return { created, route };
}

describe("attached files", () => {
	async function sentAttachments(recipient: string, options: { attachmentsAsText?: boolean; hostsUnlinked?: boolean } = {}) {
		const { created, route } = await setupRoute(recipient);
		await AbuseRepository.saveArtifact({ reportId: created.reportId, routeId: route.id, name: "phishing-email.eml", kind: "referral_attachment", mimeType: "message/rfc822", buffer: Buffer.from("Subject: lure\r\n\r\nhttps://login.example.com/collect") });
		await AbuseRepository.saveArtifact({ reportId: created.reportId, routeId: route.id, name: "website.png", kind: "referral_attachment", mimeType: "image/png", buffer: Buffer.from("png") });
		const sent: Array<{ filename: string; mimeType: string }> = [];
		const xarf: unknown[] = [];
		const names: string[][] = [];
		const mails: Array<{ subject: string; body: string }> = [];
		await sendEmail(route.id, {
			markUnknownExternal: async () => undefined,
			createDraft: async (input) => {
				names.push(input.attachmentNames ?? []);
				return { subject: "[Phishing Support] Abuse report for example.com", body: "Hello,\n\nA report on https://login.example.com/collect.\n\nAbout us: https://phishing.support\n\nRegards,\nThe phishing.support team", recipientLabel: "Provider" };
			},
			send: async (params) => {
				mails.push({ subject: params.subject, body: params.body });
				sent.push(...(params.attachments ?? []).map(({ filename, mimeType }) => ({ filename, mimeType })));
				const report = (params.attachments ?? []).find((file) => file.filename.startsWith("xarf.json"));
				if (report) xarf.push(JSON.parse(report.content.toString("utf8")));
				if (params.xarf) xarf.push(params.xarf);
				return { messageId: 998n, status: "sent", rfcMessageId: "<attachments@phishing.support>" };
			},
		}, options);
		return { sent: sent.sort((a, b) => a.filename.localeCompare(b.filename)), names: names.flat().sort(), xarf, mails };
	}

	test("the resend after a spam filter refused the report unlinks the reported hosts and leaves out the files that hold them as links", async () => {
		const { sent, names, xarf, mails } = await sentAttachments("abuse@provider.example", { hostsUnlinked: true });
		expect(sent).toEqual([{ filename: "website.png", mimeType: "image/png" }]);
		expect(names).toEqual(["website.png"]);
		expect(xarf).toEqual([]);
		expect(mails).toHaveLength(1);
		expect(mails[0]!.subject).toBe("[Phishing Support] Abuse report for example . com");
		expect(mails[0]!.body).toContain("A report on login . example . com/collect.");
		expect(mails[0]!.body).toContain("About us: https://phishing.support");
		expect(mails[0]!.body).not.toMatch(/(?:^|[^ ])example\.com/);
	});

	test("a plain retry of the unlinked resend stays unlinked and still leaves the files out", async () => {
		const { route } = await setupRoute("abuse@retry-unlinked.example");
		await AbuseRepository.saveArtifact({ reportId: route.reportId, routeId: route.id, name: "phishing-email.eml", kind: "referral_attachment", mimeType: "message/rfc822", buffer: Buffer.from("Subject: lure\r\n\r\nhttps://login.example.com/collect") });
		await AbuseRepository.saveArtifact({ reportId: route.reportId, routeId: route.id, name: "website.png", kind: "referral_attachment", mimeType: "image/png", buffer: Buffer.from("png") });
		const sends: Array<{ body: string; files: string[] }> = [];
		const worker: Parameters<typeof sendEmail>[1] = {
			markUnknownExternal: async () => undefined,
			createDraft: async () => ({ subject: "[Phishing Support] Abuse report for example.com", body: "Hello,\n\nA report on https://login.example.com/collect.\n\nRegards,\nThe phishing.support team", recipientLabel: "Provider" }),
			send: async (params) => {
				sends.push({ body: params.body, files: (params.attachments ?? []).map((file) => file.filename).sort() });
				if (sends.length > 1) return { messageId: 997n, status: "sent", rfcMessageId: "<retry@phishing.support>" };
				const messageId = await AbuseRepository.createOutboundMail({
					reportId: params.reportId, routeId: params.routeId, runId: params.runId, fromAddress: "support@phishing.support", toAddresses: [params.recipient],
					subject: params.subject, textBody: params.body, messageId: "<unlinked@phishing.support>", replyAddress: "abuse-unlinked@phishing.support", correlationKey: params.correlationKey,
					rawArtifactId: await AbuseRepository.saveArtifact({ reportId: params.reportId, routeId: params.routeId, runId: params.runId, name: "outbound.eml", kind: "outbound_mail_mime", mimeType: "message/rfc822", buffer: Buffer.from("raw") }),
					attachmentArtifactIds: [],
				});
				await AbuseRepository.settleOutboundMail({ messageId, status: "failed", error: "451 try again" });
				return { messageId, status: "failed", error: "451 try again", rfcMessageId: "<unlinked@phishing.support>" };
			},
		};
		// The unlinked resend meets a failure; the plain retry for it carries no option.
		await expect(sendEmail(route.id, worker, { redraft: true, hostsUnlinked: true })).rejects.toThrow("451 try again");
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "delivery_failed" });
		await sendEmail(route.id, worker);
		expect(sends).toHaveLength(2);
		for (const send of sends) {
			expect(send.files).toEqual(["website.png"]);
			expect(send.body).toContain("A report on login . example . com/collect.");
		}
	});

	test("an ordinary mailbox gets the phishing mail, the screenshot and xarf.json, which refers to the files rather than holding them", async () => {
		const { sent, names, xarf } = await sentAttachments("abuse@provider.example");
		expect(sent).toEqual([{ filename: "phishing-email.eml", mimeType: "message/rfc822" }, { filename: "website.png", mimeType: "image/png" }, { filename: "xarf.json", mimeType: "application/json" }]);
		// The draft lists the evidence, not the machine-readable report.
		expect(names).toEqual(["phishing-email.eml", "website.png"]);
		expect(xarf).toHaveLength(1);
		expect(xarf[0]).toMatchObject({ category: "content", type: "phishing", url: "https://login.example.com/collect" });
		expect(xarf[0]).not.toHaveProperty("evidence");
	});

	test("goes as text to a server known to refuse attached files, and the draft names the text file", async () => {
		const { sent, names } = await sentAttachments("abuse@hostzealot.com");
		expect(sent).toEqual([{ filename: "phishing-email.eml.txt", mimeType: "text/plain" }, { filename: "website.png", mimeType: "image/png" }, { filename: "xarf.json.txt", mimeType: "text/plain" }]);
		expect(names).toEqual(["phishing-email.eml.txt", "website.png"]);
	});

	test("goes as text on the resend after a server refused an attachment", async () => {
		const { sent } = await sentAttachments("abuse@provider.example", { attachmentsAsText: true });
		expect(sent.map((file) => file.filename)).toEqual(["phishing-email.eml.txt", "website.png", "xarf.json.txt"]);
	});

	test("a mailbox that reads nothing but XARF gets the XARF-only mail with the files inside the report", async () => {
		const { sent, xarf } = await sentAttachments("abuse@digitalocean.com");
		expect(sent.map((file) => file.filename)).toEqual(["phishing-email.eml", "website.png"]);
		expect(xarf).toHaveLength(1);
		expect((xarf[0] as { evidence: Array<{ description: string }> }).evidence.map((item) => item.description).sort()).toEqual(["phishing-email.eml", "website.png"]);
	});
});

describe("email worker draft boundary", () => {
	test("persists and sends the provider-facing draft rather than the stored analysis", async () => {
		const { created, route } = await setupRoute();
		const draft: AbuseEmailDraft = {
			subject: "[Phishing Support] Abuse report for example.com",
			body: "Hello Provider Example LLC Abuse Team,\n\nThis is a concise recipient-specific report.\n\nRegards,\nThe phishing.support team",
			recipientLabel: "Provider Example LLC",
		};
		let sent: { subject: string; body: string } | undefined;
		await sendEmail(route.id, {
			markUnknownExternal: async () => undefined,
			createDraft: async () => draft,
			send: async (params) => {
				sent = { subject: params.subject, body: params.body };
				return { messageId: 999n, status: "sent", rfcMessageId: "<test@phishing.support>" };
			},
		});

		expect(sent).toEqual({ subject: draft.subject, body: draft.body });
		const [run] = await AbuseRepository.listProviderRunsForReport(created.reportId);
		expect(run?.providerPayload).toMatchObject({
			kind: "verified_email_report",
			email: draft,
		});
		expect(run?.providerPayload).not.toHaveProperty("description");
		expect(JSON.stringify(run?.providerPayload)).not.toContain("A long analyst report");
	});

	test("hands the personalized draft to the canonical MIME/SMTP boundary", async () => {
		const { created, route } = await setupRoute();
		let rawMime: string | undefined;
		await sendEmail(route.id, {
			markUnknownExternal: async () => undefined,
			createDraft: async (input) => createAbuseEmailDraft(input, { generateSummary: async () => "The captured page impersonates a trusted service and requests credentials." }),
			send: async (params) => sendAbuseEmailRoute({
				...params,
				transport: {
					sendMail: async ({ raw }) => {
						rawMime = raw.toString("utf8");
						return { messageId: "smtp-provider-draft-boundary" };
					},
				},
			}),
		});

		expect(rawMime).toContain("Hello Provider Example LLC Abuse Team,");
		expect(rawMime).toContain("The captured page impersonates a trusted service");
		expect(rawMime).not.toContain("A long analyst report that must never be copied");
		expect(rawMime).not.toContain("## Verdict");
		expect(await AbuseRepository.getReport(created.reportId)).toMatchObject({ status: "waiting_provider" });
	});

	test("uses the immutable stored draft on a safe delivery retry instead of generating a new one", async () => {
		const { created, route } = await setupRoute();
		const firstDraft: AbuseEmailDraft = {
			subject: "[Phishing Support] Abuse report for example.com",
			body: "Hello Provider Example LLC Abuse Team,\n\nFirst immutable draft.\n\nRegards,\nThe phishing.support team",
			recipientLabel: "Provider Example LLC",
		};
		let createCalls = 0;
		let attempt = 0;
		const sentBodies: string[] = [];
		const services = {
			markUnknownExternal: async () => undefined,
			createDraft: async () => {
				createCalls += 1;
				return firstDraft;
			},
			send: async (params: { body: string; runId: bigint; reportId: bigint; routeId: bigint; recipient: string; subject: string; correlationKey: string; replyAddress?: string }) => {
				attempt += 1;
				sentBodies.push(params.body);
				if (attempt === 1) {
					const messageId = await AbuseRepository.createOutboundMail({
						reportId: params.reportId,
						routeId: params.routeId,
						runId: params.runId,
						fromAddress: "support@phishing.support",
						toAddresses: [params.recipient],
						subject: params.subject,
						textBody: params.body,
						messageId: "<first@phishing.support>",
						replyAddress: "abuse-retry@phishing.support",
						correlationKey: params.correlationKey,
						rawArtifactId: await AbuseRepository.saveArtifact({ reportId: params.reportId, routeId: params.routeId, runId: params.runId, name: "outbound.eml", kind: "outbound_mail_mime", mimeType: "message/rfc822", buffer: Buffer.from("raw") }),
						attachmentArtifactIds: [],
					});
					await AbuseRepository.settleOutboundMail({ messageId, status: "failed", error: "recipient rejected" });
					return { messageId, status: "failed" as const, error: "recipient rejected", rfcMessageId: "<first@phishing.support>" };
				}
				return { messageId: 1001n, status: "sent" as const, rfcMessageId: "<retry@phishing.support>" };
			},
		};

		await expect(sendEmail(route.id, services)).rejects.toThrow("recipient rejected");
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "delivery_failed" });
		await sendEmail(route.id, services);
		expect(createCalls).toBe(1);
		expect(sentBodies).toEqual([firstDraft.body, firstDraft.body]);
		expect(await AbuseRepository.getReport(created.reportId)).toMatchObject({ status: "waiting_provider" });
	});

	test("the resend after our relay refused the report is drafted anew, live URLs included", async () => {
		const { created, route } = await setupRoute();
		// The refused draft predates the case tag and the hosting address; the provider never saw it.
		const refused: AbuseEmailDraft = {
			subject: "[Phishing Support] Abuse report for example.com",
			body: "Hello Provider Example LLC Abuse Team,\n\nObserved URLs:\n- https://login.example.com/collect\n\nRegards,\nThe phishing.support team",
			recipientLabel: "Provider Example LLC",
		};
		const current: AbuseEmailDraft = {
			subject: "[Phishing Support] [PS-0123456789ab] Abuse report for example.com",
			body: "Hello Provider Example LLC Abuse Team,\n\nTarget: example.com\nHosting IP address: 192.0.2.10 (example.com resolved to 192.0.2.10 on 2026-11-19)\nObserved URLs:\n- https://login.example.com/collect\n\nRegards,\nThe phishing.support team",
			recipientLabel: "Provider Example LLC",
		};
		const drafts = [refused, current];
		const sentBodies: string[] = [];
		const sentSubjects: string[] = [];
		const services = {
			markUnknownExternal: async () => undefined,
			createDraft: async () => drafts.shift()!,
			send: async (params: { body: string; runId: bigint; reportId: bigint; routeId: bigint; recipient: string; subject: string; correlationKey: string }) => {
				sentBodies.push(params.body);
				sentSubjects.push(params.subject);
				if (sentBodies.length > 1) return { messageId: 1002n, status: "sent" as const, rfcMessageId: "<resend@phishing.support>" };
				const messageId = await AbuseRepository.createOutboundMail({
					reportId: params.reportId, routeId: params.routeId, runId: params.runId, fromAddress: "support@phishing.support", toAddresses: [params.recipient],
					subject: params.subject, textBody: params.body, messageId: "<refused@phishing.support>", replyAddress: "abuse-relay@phishing.support",
					correlationKey: params.correlationKey, rawArtifactId: await AbuseRepository.saveArtifact({ reportId: params.reportId, routeId: params.routeId, runId: params.runId, name: "outbound.eml", kind: "outbound_mail_mime", mimeType: "message/rfc822", buffer: Buffer.from("raw") }), attachmentArtifactIds: [],
				});
				await AbuseRepository.settleOutboundMail({ messageId, status: "failed", error: "550 5.7.1 [CS101] Message rejected due to local policy" });
				return { messageId, status: "failed" as const, error: "550 5.7.1 [CS101] Message rejected due to local policy", rfcMessageId: "<refused@phishing.support>" };
			},
		};
		await expect(sendEmail(route.id, services)).rejects.toThrow("CS101");
		await sendEmail(route.id, services, { redraft: true });
		expect(drafts).toEqual([]);
		expect(sentSubjects).toEqual([refused.subject, current.subject]);
		expect(sentBodies[1]).toContain("Hosting IP address: 192.0.2.10");
		// The run now holds the draft that was sent, for any later retry.
		const run = await AbuseRepository.getProviderRunByCorrelationKey(`email-run:${route.id.toString()}`);
		expect((run!.providerPayload as { email: AbuseEmailDraft }).email).toEqual(current);
		expect(sentBodies[0]).toContain("https://login.example.com/collect");
		expect(sentBodies[1]).toContain("- https://login.example.com/collect\n");
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "awaiting_provider_reply" });
	});

	test("fails closed instead of completing a stale job while an email route is still running", async () => {
		const { created, route } = await setupRoute();
		const draft: AbuseEmailDraft = {
			subject: "[Phishing Support] Abuse report for example.com",
			body: "Hello Provider Example LLC Abuse Team,\n\nA durable draft.",
			recipientLabel: "Provider Example LLC",
		};
		const execution = await AbuseRepository.beginEmailDelivery({
			routeId: route.id,
			providerPayload: {
				kind: "verified_email_report",
				target: "example.com",
				observedUrls: ["https://login.example.com/collect"],
				recipient: "abuse@provider.example",
				email: draft,
			},
			correlationKey: `email-run:${route.id.toString()}`,
		});
		if (!execution) throw new Error("The test email route could not be claimed.");
		await expect(sendEmail(route.id, {
			markUnknownExternal: async (params) => AbuseRepository.markUnknownExternalState(params),
		})).rejects.toThrow("delivery reconciliation is required");
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "unknown_external_state" });
		expect(await AbuseRepository.getProviderRun(execution.run.id)).toMatchObject({ executionStatus: "unknown_external_state" });
		expect(await AbuseRepository.getReport(created.reportId)).toMatchObject({ status: "failed" });
	});
});

describe("a draft that fails its own read-back", () => {
	// Routes 387585192157519514 and 17 others (2026-11-27 to 12-05): the access steps told the reviewer to
	// open the kit's blob: document; the link check read the https URL inside it as unapproved.
	const unreadable: AbuseEmailDraft = {
		subject: "[Phishing Support] Abuse report for example.com",
		body: "Hello Provider Example LLC Abuse Team,\n\nHow to reach the content:\n1. Open blob:https://kit.example/0b4cdbae-10cb-4b48-929f-18ee4d23afa9#\n2. Click \"Next\"\n\nRegards,\nThe phishing.support team",
		recipientLabel: "Provider Example LLC",
	};
	const readable: AbuseEmailDraft = { ...unreadable, body: "Hello Provider Example LLC Abuse Team,\n\nObserved URLs:\n- https://login.example.com/collect\n\nRegards,\nThe phishing.support team" };
	const sendJobsOf = async (routeId: bigint) => (await getDb()).select().from(jobs).where(eq(jobs.routeId, routeId)).all().filter((job) => job.jobType === "send_email");

	/** A route whose send stopped on the draft, as the worker leaves it: route, run and job unresolved. */
	async function strandedRoute(recipient = "abuse@provider.example") {
		const { created, route } = await setupRoute(recipient);
		const job = await AbuseRepository.enqueueJob({ jobType: "send_email", reportId: created.reportId, routeId: route.id, payload: {}, dedupeKey: `email:${route.id.toString()}` });
		const claimed = await AbuseRepository.claimNextJob("test-worker", 60_000, { jobTypes: ["send_email"] });
		expect(claimed?.id).toBe(job.id);
		let sends = 0;
		await expect(sendEmail(route.id, {
			markUnknownExternal: (params) => AbuseRepository.markUnknownExternalState(params),
			createDraft: async () => unreadable,
			send: async () => {
				sends += 1;
				return { messageId: 1n, status: "sent" as const, rfcMessageId: "<never@phishing.support>" };
			},
		})).rejects.toThrow(EMAIL_DRAFT_INTEGRITY_FAILURE);
		await AbuseRepository.markJobUnknownExternalState({ jobId: job.id, owner: "test-worker", error: EMAIL_DRAFT_INTEGRITY_FAILURE });
		expect(sends).toBe(0);
		const run = await AbuseRepository.getProviderRunByCorrelationKey(`email-run:${route.id.toString()}`);
		expect(run).toMatchObject({ executionStatus: "unknown_external_state", failureReason: EMAIL_DRAFT_INTEGRITY_FAILURE });
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "unknown_external_state" });
		return { created, route, run: run!, job };
	}

	test("is sent anew once requeued: the stranded run is retired, the job queued again, and the next send opens a fresh run", async () => {
		const { created, route, run, job } = await strandedRoute();
		expect(await AbuseRepository.getReport(created.reportId)).toMatchObject({ status: "failed" });

		expect(await requeueEmailRoutesWithUnreadableDraft([route.id], "blob: access steps fixed")).toEqual([route.id]);
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "verified" });
		expect(await AbuseRepository.getProviderRun(run.id)).toMatchObject({ executionStatus: "failed", correlationKey: `email-run:${route.id.toString()}:never-sent:${run.id.toString()}` });
		expect(await sendJobsOf(route.id)).toEqual([expect.objectContaining({ id: job.id, status: "queued", unknownExternalState: false, lastError: null, retryCount: 0 })]);
		expect(await AbuseRepository.getReport(created.reportId)).not.toMatchObject({ status: "failed" });
		const events = await AbuseRepository.listEvents(created.reportId);
		expect(events.find((event) => event.eventType === "provider_run.requeued_never_sent")?.data).toMatchObject({ jobIds: [job.id.toString()], reason: "blob: access steps fixed" });

		const sent: string[] = [];
		await sendEmail(route.id, {
			markUnknownExternal: (params) => AbuseRepository.markUnknownExternalState(params),
			createDraft: async () => readable,
			send: async (params) => {
				sent.push(params.body);
				return { messageId: 2n, status: "sent" as const, rfcMessageId: "<sent@phishing.support>" };
			},
		});
		expect(sent).toEqual([readable.body]);
		const fresh = await AbuseRepository.getProviderRunByCorrelationKey(`email-run:${route.id.toString()}`);
		expect(fresh).toMatchObject({ executionStatus: "delivered" });
		expect(fresh!.id).not.toBe(run.id);
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "awaiting_provider_reply" });
		// Done once: the route is no longer stranded.
		expect(await requeueEmailRoutesWithUnreadableDraft([route.id], "again")).toEqual([]);
	});

	test("queues a send when the stranded route has no unresolved job", async () => {
		const { route, job } = await strandedRoute();
		(await getDb()).update(jobs).set({ status: "failed" }).where(eq(jobs.id, job.id)).run();
		expect(await requeueEmailRoutesWithUnreadableDraft([route.id], "fixed")).toEqual([route.id]);
		const queued = (await sendJobsOf(route.id)).filter((candidate) => candidate.status === "queued");
		expect(queued).toEqual([expect.objectContaining({ dedupeKey: `email:${route.id.toString()}`, payload: {} })]);
		expect(queued[0]!.id).not.toBe(job.id);
	});

	test("leaves a route alone that was not named, whose run holds an outbound mail, or that failed otherwise", async () => {
		const unnamed = await strandedRoute("abuse@unnamed.example");
		const mailed = await strandedRoute("abuse@mailed.example");
		await AbuseRepository.createOutboundMail({
			reportId: mailed.created.reportId, routeId: mailed.route.id, runId: mailed.run.id, fromAddress: "support@phishing.support", toAddresses: ["abuse@mailed.example"],
			subject: unreadable.subject, textBody: unreadable.body, messageId: "<maybe@phishing.support>", replyAddress: "abuse-maybe@phishing.support", correlationKey: mailed.run.correlationKey,
			rawArtifactId: await AbuseRepository.saveArtifact({ reportId: mailed.created.reportId, routeId: mailed.route.id, runId: mailed.run.id, name: "outbound.eml", kind: "outbound_mail_mime", mimeType: "message/rfc822", buffer: Buffer.from("raw") }), attachmentArtifactIds: [],
		});
		const { route: other } = await setupRoute("abuse@other.example");
		const execution = await AbuseRepository.beginEmailDelivery({ routeId: other.id, correlationKey: `email-run:${other.id.toString()}`, providerPayload: { kind: "verified_email_report", email: readable } });
		await AbuseRepository.markUnknownExternalState({ routeId: other.id, runId: execution!.run.id, error: "SMTP delivery may have crossed the provider boundary: socket closed", reason: "smtp_delivery_ambiguous" });

		expect(await requeueEmailRoutesWithUnreadableDraft([mailed.route.id, other.id], "fixed")).toEqual([]);
		expect(await requeueEmailRoutesWithUnreadableDraft([], "fixed")).toEqual([]);
		for (const routeId of [unnamed.route.id, mailed.route.id, other.id]) expect(await AbuseRepository.getRoute(routeId)).toMatchObject({ status: "unknown_external_state" });
		expect(await AbuseRepository.getProviderRun(mailed.run.id)).toMatchObject({ executionStatus: "unknown_external_state", correlationKey: `email-run:${mailed.route.id.toString()}` });
		expect(await sendJobsOf(mailed.route.id)).toEqual([expect.objectContaining({ status: "unknown_external_state" })]);
	});
});

describe("email submission reporting", () => {
	test("resolves the sending IP to its abuse contact and mails it the phishing message with an email-specific draft", async () => {
		const submissionId = 372818777718394942n;
		await SubmissionsEntity.create({ id: submissionId, kind: "email", data: { kind: "email" }, dedupeKey: "email-worker-sending-ip" });
		const eml = "From: Wallet <notice@express.example.com>\r\nTo: [redacted]\r\nSubject: Verify\r\n\r\nVerify your wallet.";
		const created = await reportConfirmedEmailPhishing({ submissionId, analysisText: "The email impersonates a wallet provider.", redactedEml: eml, sendingIp: "199.102.178.225", reporter: {} });

		await resolveReport(created.reportId, async (target) => target.targetType === "ip"
			? {
				status: "resolved",
				resolverSnapshot: { source: "test" },
				routes: [emailRoute({ email: "abuse@medallia.com", providerName: "Medallia", provenance: { source: "ip_rdap" }, snapshot: { allocationOwner: { organization: "Medallia, Inc." } } })],
			}
			: { status: "no_route", disposition: "no_mail_report_provider", resolverSnapshot: {}, routes: [] });
		const routes = await AbuseRepository.listRoutes(created.reportId);
		const mailRoute = routes.find((route) => route.routeType === "email");
		expect(mailRoute).toMatchObject({ verifiedEmail: "abuse@medallia.com", status: "verified" });

		let sent: { attachments: Array<{ filename: string; mimeType: string; content: Buffer }>; body: string } | undefined;
		await sendEmail(mailRoute!.id, {
			markUnknownExternal: async () => undefined,
			createDraft: async (input) => createAbuseEmailDraft(input, { generateSummary: async () => "The email impersonates a wallet provider and links to a credential page." }),
			send: async (params) => {
				sent = { attachments: params.attachments ?? [], body: params.body };
				return { messageId: 1n, status: "sent", rfcMessageId: "<sent@phishing.support>" };
			},
		});
		expect(sent?.attachments.map((attachment) => [attachment.filename, attachment.mimeType])).toEqual([["phishing-email.eml", "message/rfc822"], ["xarf.json", "application/json"]]);
		expect(sent?.attachments[0]?.content.toString()).toBe(eml);
		// The sending address is reported for the mail it sent, never as a page it serves.
		const xarf = JSON.parse(sent!.attachments[1]!.content.toString("utf8"));
		expect(xarf).toMatchObject({ category: "messaging", type: "spam", protocol: "smtp", source_identifier: "199.102.178.225", source_port: 25, smtp_from: "notice@express.example.com", sender_name: "Wallet", subject: "Verify" });
		expect(xarf).not.toHaveProperty("url");
		expect(sent?.body).toContain("reporting a phishing email that was sent from 199.102.178.225 to Medallia, Inc.");
		expect(sent?.body).toContain(`Case details: https://phishing.support/submissions/${submissionId.toString()}`);
	});
});
