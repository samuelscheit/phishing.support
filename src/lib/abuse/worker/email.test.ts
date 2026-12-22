import crypto from "node:crypto";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import sharp from "sharp";

import { useTemporaryDatabase } from "../../db/test_helpers";
import { validateAbuseReportRequest } from "../contracts";
import { createAbuseEmailDraft, type AbuseEmailDraft } from "../mail/draft";
import { sendAbuseEmailRoute } from "../mail/send";
import { AbuseRepository } from "../repository";
import { websiteReportSubject } from "../persistence/reports";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { emailRoute } from "../providers";
import { reportConfirmedEmailPhishing } from "../submission_reports";
import {
	formatLicenseVerificationProof,
	LICENSE_VERIFICATION_EVIDENCE_NAME,
	licenseVerificationEvidenceAttachment,
} from "../../license_verification/report";
import type { LicenseVerificationResult } from "../../license_verification/types";
import {
	EMAIL_DRAFT_INTEGRITY_FAILURE,
	PermanentDeliveryError,
	readSendEmailPayload,
	requeueEmailRoutesWithUnreadableDraft,
	sendEmail,
} from "./email";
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

describe("durable email draft allowlist parity", () => {
	test("sends registrar draft containing sibling group hosts without failing read-back", async () => {
		const sub1 = 390121288896617501n;
		const sub2 = 390121288896617502n;
		await SubmissionsEntity.create({ id: sub1, kind: "website", data: { kind: "website", website: { url: "https://a.kifayat-cash.pro/" } }, dedupeKey: "sibling-host-1" });
		await SubmissionsEntity.create({ id: sub2, kind: "website", data: { kind: "website", website: { url: "https://b.kifayat-cash.pro/" } }, dedupeKey: "sibling-host-2" });

		const firstReq = await validateAbuseReportRequest({
			targets: ["a.kifayat-cash.pro"],
			allegationCategory: "phishing",
			description: "First phishing host on kifayat-cash.pro.",
			observedUrls: [{ target: "a.kifayat-cash.pro", urls: ["https://a.kifayat-cash.pro/"] }],
		});
		const anchor = await AbuseRepository.createReport({
			request: firstReq,
			reporter: {},
			submissionId: sub1,
			subject: websiteReportSubject("https://a.kifayat-cash.pro/"),
		});
		const secondReq = await validateAbuseReportRequest({
			targets: ["b.kifayat-cash.pro"],
			allegationCategory: "phishing",
			description: "Sibling phishing host on kifayat-cash.pro.",
			observedUrls: [{ target: "b.kifayat-cash.pro", urls: ["https://b.kifayat-cash.pro/"] }],
		});
		await AbuseRepository.createReport({
			request: secondReq,
			reporter: {},
			submissionId: sub2,
			subject: websiteReportSubject("https://b.kifayat-cash.pro/"),
		});

		const [target] = await AbuseRepository.listTargets(anchor.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "email:abuse@registrar.example",
			providerRegistryKey: "email:registrar.example",
			providerDisplayName: "Example Registrar",
			routeType: "email",
			verifiedEmail: "abuse@registrar.example",
			resolverProvenance: { source: "domain_rdap", email: "abuse@registrar.example" },
			resolutionSnapshot: { registrar: { identity: { organization: "Example Registrar LLC" } } },
			status: "verified",
		});

		let sentBody: string | undefined;
		await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: (input) => createAbuseEmailDraft(input, { generateSummary: async () => "Both hosts on kifayat-cash.pro serve a credential phishing kit." }),
			send: async (params) => {
				sentBody = params.body;
				return { messageId: 10n, status: "sent", rfcMessageId: "<sibling@phishing.support>" };
			},
		});

		expect(sentBody).toContain("Other hosts of kifayat-cash.pro reported to us");
		expect(sentBody).toContain("- https://b.kifayat-cash.pro/");
	});

	test("sends draft containing accessSteps URLs with trailing punctuation (e.g. GA _gl parameter)", async () => {
		const submissionId = 389937690151229058n;
		const gaLandingUrl = "https://gpt.electronic-links.com/?_gl=1*1a2b3c4*_ga*MTIzNDU2Nzg5MC4xNzAwMDAwMDAw.";
		await SubmissionsEntity.create({
			id: submissionId,
			kind: "website",
			data: {
				kind: "website",
				website: {
					url: gaLandingUrl,
					routes: [{
						hops: [
							{ index: 0, url: gaLandingUrl, hostname: "gpt.electronic-links.com", status: 200, contentCaptured: true },
							{ index: 1, url: "https://gpt.ycelect.com/login", hostname: "gpt.ycelect.com", status: 200, contentCaptured: true },
						],
						visit: {
							accessSteps: [
								{ actor: "agent", pageUrl: gaLandingUrl, action: "open", value: gaLandingUrl, at: "2026-12-10T10:00:00.000Z" },
								{ actor: "agent", pageUrl: "https://gpt.ycelect.com/login", action: "click", field: "Continue", at: "2026-12-10T10:00:05.000Z" },
							],
						},
					}],
				},
			},
			dedupeKey: "access-steps-ga-gl",
		});

		const request = await validateAbuseReportRequest({
			targets: ["gpt.ycelect.com"],
			allegationCategory: "phishing",
			description: "Phishing flow reached through an external tracking redirect.",
			observedUrls: [{ target: "gpt.ycelect.com", urls: ["https://gpt.ycelect.com/login"] }],
		});
		const created = await AbuseRepository.createReport({ request, reporter: {}, submissionId });
		const [target] = await AbuseRepository.listTargets(created.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "email:abuse@provider.example",
			providerRegistryKey: "email:provider.example",
			providerDisplayName: "Provider",
			routeType: "email",
			verifiedEmail: "abuse@provider.example",
			resolverProvenance: { source: "domain_rdap", email: "abuse@provider.example" },
			resolutionSnapshot: {},
			status: "verified",
		});

		let sentBody: string | undefined;
		await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: (input) => createAbuseEmailDraft(input, { generateSummary: async () => "The page presents a credential harvesting login flow." }),
			send: async (params) => {
				sentBody = params.body;
				return { messageId: 11n, status: "sent", rfcMessageId: "<access@phishing.support>" };
			},
		});

		expect(sentBody).toContain("How to reach the content");
		expect(sentBody).toContain(`1. Open ${gaLandingUrl}`);
	});

	test("sends draft containing verified license impersonation proof even when report.description includes the same proof", async () => {
		const licenseResult: LicenseVerificationResult = {
			impersonationConfirmed: true,
			findings: [{
				kind: "forged_regulator_seal_host",
				confidence: "high",
				regulator: "Curaçao Gaming Control Board",
				claimedHost: "www.celtra.com",
				officialHosts: ["cert.gcb.cw", "cert.cga.cw"],
				evidence: {
					detail: "Site displays a forged regulator validation seal pointing to an unrelated domain.",
					verifyUrl: "https://www.celtra.com/privacy",
					sourceUrl: "https://crypto.g16g.com/footer",
					registryUrl: "https://cert.gcb.cw/registry",
					excerpt: "Licensed and regulated by Curacao Gaming Control Board under certificate 8048/JAZ.",
				},
				secondaryReportDomains: [],
			}],
			secondaryReportDomains: [],
			checkedRegulators: ["Curaçao Gaming Control Board"],
		};
		const proof = formatLicenseVerificationProof(licenseResult);
		const request = await validateAbuseReportRequest({
			targets: ["crypto.g16g.com"],
			allegationCategory: "impersonation",
			description: `The site displays a forged gaming regulator seal.\n\n${proof}`,
			observedUrls: [{ target: "crypto.g16g.com", urls: ["https://crypto.g16g.com/"] }],
		});
		const created = await AbuseRepository.createReport({ request, reporter: {} });
		const licenseAttachment = licenseVerificationEvidenceAttachment({
			targetDomain: "crypto.g16g.com",
			primaryUrl: "https://crypto.g16g.com/",
			result: licenseResult,
		});
		await AbuseRepository.saveArtifact({
			reportId: created.reportId,
			name: LICENSE_VERIFICATION_EVIDENCE_NAME,
			kind: "user_evidence_original",
			mimeType: licenseAttachment.mimeType,
			buffer: licenseAttachment.buffer,
		});

		const [target] = await AbuseRepository.listTargets(created.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "email:abuse@provider.example",
			providerRegistryKey: "email:provider.example",
			providerDisplayName: "Provider",
			routeType: "email",
			verifiedEmail: "abuse@provider.example",
			resolverProvenance: { source: "domain_rdap", email: "abuse@provider.example" },
			resolutionSnapshot: {},
			status: "verified",
		});

		let sentBody: string | undefined;
		await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: (input) => createAbuseEmailDraft(input, { generateSummary: async () => "crypto.g16g.com displays a forged regulator verification seal." }),
			send: async (params) => {
				sentBody = params.body;
				return { messageId: 12n, status: "sent", rfcMessageId: "<license@phishing.support>" };
			},
		});

		expect(sentBody).toContain("Verified regulator / corporate license impersonation:");
		expect(sentBody).toContain("Forged seal/validator URL: https://www.celtra.com/privacy");
		expect(sentBody).toContain("Official registry checked: https://cert.gcb.cw/registry");
	});

	test("still rejects drafts containing untrusted URLs injected from report description", async () => {
		const { route } = await setupRoute("abuse@untrusted-check.example");
		let markedUnknown = false;
		await expect(sendEmail(route.id, {
			markUnknownExternal: async () => { markedUnknown = true; },
			createDraft: async () => ({
				subject: "[Phishing Support] Abuse report for example.com",
				body: "Hello Provider Example LLC Abuse Team,\n\nPlease visit https://attacker-injected.example/exfil.\n\nRegards,\nThe phishing.support team",
				recipientLabel: "Provider Example LLC",
			}),
			send: async () => { throw new Error("should never reach SMTP"); },
		})).rejects.toThrow(EMAIL_DRAFT_INTEGRITY_FAILURE);
		expect(markedUnknown).toBe(true);
	});
});

describe("outbound attachment byte budget and permanent 5xx handling (#76)", () => {
	async function routeWithEvidence(evidence: Array<{ filename: string; mimeType: string; buffer: Buffer }>, recipient = "abuse@size-limit.example.com") {
		const request = await validateAbuseReportRequest({
			targets: ["oversized.example.com"],
			allegationCategory: "phishing",
			description: "Confirmed credential phishing on oversized.example.com.",
			observedUrls: [{ target: "oversized.example.com", urls: ["https://oversized.example.com/login"] }],
		});
		const created = await AbuseRepository.createReport({ request, reporter: {} });
		for (const item of evidence) {
			await AbuseRepository.saveArtifact({
				reportId: created.reportId,
				name: item.filename,
				kind: "user_evidence_original",
				mimeType: item.mimeType,
				buffer: item.buffer,
			});
		}
		const [target] = await AbuseRepository.listTargets(created.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: `email:${recipient}`,
			providerRegistryKey: `email:${recipient.split("@")[1]}`,
			providerDisplayName: "Size Limit Provider",
			routeType: "email",
			verifiedEmail: recipient,
			resolverProvenance: { source: "domain_rdap", email: recipient },
			resolutionSnapshot: {},
			status: "verified",
		});
		return { reportId: created.reportId, route };
	}

	async function noisyPng(width: number, height: number): Promise<Buffer> {
		const raw = crypto.randomBytes(width * height * 3);
		return sharp(raw, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
	}

	test("compresses oversized PNG screenshots to JPEG and drops excess step screenshots before drafting", async () => {
		const landing = await noisyPng(360, 260);
		const step1 = await noisyPng(360, 260);
		const step2 = await noisyPng(360, 260);
		const eml = Buffer.from("From: phish@oversized.example.com\r\nSubject: Verify\r\n\r\nVerify now.");
		const { route } = await routeWithEvidence([
			{ filename: "phishing-email.eml", mimeType: "message/rfc822", buffer: eml },
			{ filename: "landing.png", mimeType: "image/png", buffer: landing },
			{ filename: "step-1.png", mimeType: "image/png", buffer: step1 },
			{ filename: "step-2.png", mimeType: "image/png", buffer: step2 },
		]);

		let draftedNames: string[] = [];
		let sentAttachments: Array<{ filename: string; mimeType: string; content: Buffer }> = [];
		await sendEmail(route.id, {
			maxAttachmentsRawBytes: 90_000,
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: async (input) => {
				draftedNames = [...(input.attachmentNames ?? [])];
				return createAbuseEmailDraft(input, { generateSummary: async () => "Credential phishing on oversized.example.com." });
			},
			send: async (params) => {
				sentAttachments = [...(params.attachments ?? [])];
				return { messageId: 1n, status: "sent", rfcMessageId: "<budgeted@phishing.support>" };
			},
		});

		expect(draftedNames).toContain("phishing-email.eml");
		expect(draftedNames).toContain("landing.jpg");
		expect(draftedNames.length).toBeLessThan(4);
		const nonXarfSent = sentAttachments.filter((att) => att.filename !== "xarf.json");
		expect(nonXarfSent.map((att) => att.filename)).toEqual(draftedNames);
		expect(nonXarfSent.reduce((sum, att) => sum + att.content.byteLength, 0)).toBeLessThanOrEqual(90_000);
	});

	test("on permanent 552 5.3.4 size rejection with screenshots, queues one screenshot-free resend instead of retrying blindly", async () => {
		const { route } = await routeWithEvidence([
			{ filename: "evidence.json", mimeType: "application/json", buffer: Buffer.from('{"ok":true}') },
			{ filename: "landing.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
		]);
		const draft = async (input: Parameters<typeof createAbuseEmailDraft>[0]) =>
			createAbuseEmailDraft(input, { generateSummary: async () => "Credential phishing on oversized.example.com." });

		// First attempt hits 552 5.3.4 permanent rejection -> settles delivery_failed, enqueues ONE `size-resend` job, does NOT throw.
		await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: draft,
			send: async (params) => {
				const rawArtifactId = await AbuseRepository.saveArtifact({
					reportId: params.reportId,
					routeId: params.routeId,
					runId: params.runId,
					name: "outbound-too-big.eml",
					kind: "outbound_mail_mime",
					mimeType: "message/rfc822",
					buffer: Buffer.from("raw"),
				});
				const messageId = await AbuseRepository.createOutboundMail({
					reportId: params.reportId,
					routeId: params.routeId,
					runId: params.runId,
					fromAddress: "support@phishing.support",
					toAddresses: [params.recipient],
					subject: params.subject,
					textBody: params.body,
					messageId: "<too-big-1@phishing.support>",
					replyAddress: "abuse-size@phishing.support",
					correlationKey: params.correlationKey,
					rawArtifactId,
					attachmentArtifactIds: [],
				});
				await AbuseRepository.settleOutboundMail({ messageId, status: "failed", error: "552 5.3.4 Error: message file too big" });
				return {
					messageId,
					status: "failed",
					error: "552 5.3.4 Error: message file too big",
					rfcMessageId: "<too-big-1@phishing.support>",
					rejection: "permanent",
				};
			},
		});

		const queued = (await getDb()).select().from(jobs).where(eq(jobs.routeId, route.id)).all().filter((job) => job.jobType === "send_email");
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({ dedupeKey: `size-resend:${route.id.toString()}`, payload: { retryReason: "message_too_big" } });
		const retryOptions = readSendEmailPayload(queued[0]!.payload);
		expect(retryOptions).toEqual({ redraft: true, omitScreenshots: true });

		// Running the screenshot-free resend sheds all images while retaining JSON/XARF evidence.
		let resentFiles: string[] = [];
		await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: draft,
			send: async (params) => {
				resentFiles = (params.attachments ?? []).map((att) => att.filename);
				const rawArtifactId = await AbuseRepository.saveArtifact({
					reportId: params.reportId,
					routeId: params.routeId,
					runId: params.runId,
					name: "outbound-too-big-2.eml",
					kind: "outbound_mail_mime",
					mimeType: "message/rfc822",
					buffer: Buffer.from("raw-2"),
				});
				const messageId = await AbuseRepository.createOutboundMail({
					reportId: params.reportId,
					routeId: params.routeId,
					runId: params.runId,
					fromAddress: "support@phishing.support",
					toAddresses: [params.recipient],
					subject: params.subject,
					textBody: params.body,
					messageId: "<too-big-2@phishing.support>",
					replyAddress: "abuse-size@phishing.support",
					correlationKey: params.correlationKey,
					rawArtifactId,
					attachmentArtifactIds: [],
				});
				await AbuseRepository.settleOutboundMail({ messageId, status: "sent" });
				return { messageId, status: "sent", rfcMessageId: "<too-big-2@phishing.support>" };
			},
		}, retryOptions);
		expect(resentFiles).toEqual(["evidence.json", "xarf.json"]);

		// Mark the size-resend job completed and simulate a subsequent temporary DSN bounce
		// returning the route to `delivery_failed` for a plain retry (`options = {}`).
		const db = await getDb();
		db.update(jobs).set({ status: "completed" }).where(eq(jobs.id, queued[0]!.id)).run();
		const run = (await AbuseRepository.getProviderRunByCorrelationKey(`email-run:${route.id.toString()}`))!;
		expect(run.providerPayload).toMatchObject({ omitScreenshots: true });
		const outbound2 = (await AbuseRepository.getOutboundMailForRun(run.id))!;
		await AbuseRepository.settleOutboundMail({ messageId: outbound2.id, status: "failed", error: "451 4.7.1 Greylisted" });
		await AbuseRepository.settleEmailDelivery({
			runId: run.id,
			expectedRunStatus: "delivered",
			expectedRouteStatus: "awaiting_provider_reply",
			outcome: "failed",
			failureReason: "451 4.7.1 Greylisted",
		});

		// A plain bounce retry (`options = {}`) MUST keep screenshots omitted via persisted `omitScreenshots: true`.
		let plainRetryFiles: string[] = [];
		await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: draft,
			send: async (params) => {
				plainRetryFiles = (params.attachments ?? []).map((att) => att.filename);
				return { messageId: 3n, status: "sent", rfcMessageId: "<too-big-3@phishing.support>" };
			},
		});
		expect(plainRetryFiles).toEqual(["evidence.json", "xarf.json"]);
	});

	test("throws PermanentDeliveryError on a second 552 5.3.4 when size-resend already completed instead of silently returning success", async () => {
		const { route } = await routeWithEvidence([
			{ filename: "evidence.json", mimeType: "application/json", buffer: Buffer.from('{"ok":true}') },
			{ filename: "landing.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
		], "abuse@completed-size-resend.example.com");
		const priorJob = await AbuseRepository.enqueueJobOnce({
			jobType: "send_email",
			reportId: route.reportId,
			routeId: route.id,
			payload: { retryReason: "message_too_big" },
			dedupeKey: `size-resend:${route.id.toString()}`,
		});
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, priorJob.id)).run();

		const caught = await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: (input) => createAbuseEmailDraft(input, { generateSummary: async () => "Credential phishing on oversized.example.com." }),
			send: async () => ({
				messageId: 1n,
				status: "failed",
				error: "552 5.3.4 Error: message file too big",
				rfcMessageId: "<too-big-again@phishing.support>",
				rejection: "permanent",
			}),
		}).catch((error: unknown) => error);
		expect(caught).toBeInstanceOf(PermanentDeliveryError);
		expect((caught as PermanentDeliveryError).retryable).toBe(false);
	});

	test("preserves XARF messaging metadata and header excerpt when an email-phishing .eml exceeds the attachment budget", async () => {
		const oversizedEml = Buffer.from([
			"Return-Path: <sender@phish-mail.example.com>",
			"Received: from relay.phish-mail.example.com (199.102.178.227) by mx.victim.example.org; Tue, 22 Dec 2026 10:00:00 +0000",
			"From: \"Account Team\" <sender@phish-mail.example.com>",
			"To: victim@example.org",
			"Subject: Action required on your wallet",
			"Message-ID: <oversized-xarf@phish-mail.example.com>",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Please verify at https://wallet-check.example.com/login.\r\n",
			"A".repeat(200_000),
		].join("\r\n"));

		const request = await validateAbuseReportRequest({
			targets: ["199.102.178.227"],
			allegationCategory: "phishing",
			description: "Phishing email sent from 199.102.178.227.",
			observedUrls: [],
		});
		const created = await AbuseRepository.createReport({ request, reporter: {} });
		await AbuseRepository.saveArtifact({
			reportId: created.reportId,
			name: "phishing-email.eml",
			kind: "user_evidence_original",
			mimeType: "message/rfc822",
			buffer: oversizedEml,
		});
		const [target] = await AbuseRepository.listTargets(created.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "email:abuse@isp-xarf.example.com",
			providerRegistryKey: "email:isp-xarf.example.com",
			providerDisplayName: "ISP XARF Desk",
			routeType: "email",
			verifiedEmail: "abuse@isp-xarf.example.com",
			resolverProvenance: { source: "ip_rdap", email: "abuse@isp-xarf.example.com" },
			resolutionSnapshot: {},
			status: "verified",
		});

		let sentAttachments: Array<{ filename: string; mimeType: string; content: Buffer }> = [];
		let sentBody = "";
		await sendEmail(route.id, {
			maxAttachmentsRawBytes: 8_192,
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: (input) => createAbuseEmailDraft(input, { generateSummary: async () => "Phishing email sent from 199.102.178.227." }),
			send: async (params) => {
				sentAttachments = [...(params.attachments ?? [])];
				sentBody = params.body;
				return { messageId: 99n, status: "sent", rfcMessageId: "<oversized-eml-xarf@phishing.support>" };
			},
		});

		expect(sentAttachments.map((att) => att.filename)).toEqual(["phishing-email-headers.txt", "xarf.json"]);
		const excerpt = sentAttachments.find((att) => att.filename === "phishing-email-headers.txt")!;
		expect(excerpt.mimeType).toBe("text/plain");
		expect(excerpt.content.byteLength).toBeLessThanOrEqual(8_192);
		expect(excerpt.content.toString("utf8")).toContain("Return-Path: <sender@phish-mail.example.com>");
		expect(excerpt.content.toString("utf8")).toContain("Subject: Action required on your wallet");

		const xarfFile = sentAttachments.find((att) => att.filename === "xarf.json")!;
		const xarfJson = JSON.parse(xarfFile.content.toString("utf8")) as Record<string, unknown>;
		expect(xarfJson).toMatchObject({
			category: "messaging",
			type: "spam",
			smtp_from: "sender@phish-mail.example.com",
			subject: "Action required on your wallet",
		});
		expect(sentBody).toContain("phishing email");
	});

	test("stops immediately with non-retryable PermanentDeliveryError on permanent 5xx rejection (and after screenshot-free retry)", async () => {
		const { route } = await routeWithEvidence([
			{ filename: "evidence.json", mimeType: "application/json", buffer: Buffer.from('{"ok":true}') },
		], "abuse@permanent-550.example.com");

		const caught = await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			createDraft: (input) => createAbuseEmailDraft(input, { generateSummary: async () => "Credential phishing on oversized.example.com." }),
			send: async (params) => {
				const rawArtifactId = await AbuseRepository.saveArtifact({
					reportId: params.reportId,
					routeId: params.routeId,
					runId: params.runId,
					name: "outbound-perm-550.eml",
					kind: "outbound_mail_mime",
					mimeType: "message/rfc822",
					buffer: Buffer.from("raw"),
				});
				const messageId = await AbuseRepository.createOutboundMail({
					reportId: params.reportId,
					routeId: params.routeId,
					runId: params.runId,
					fromAddress: "support@phishing.support",
					toAddresses: [params.recipient],
					subject: params.subject,
					textBody: params.body,
					messageId: "<perm-550@phishing.support>",
					replyAddress: "abuse-perm@phishing.support",
					correlationKey: params.correlationKey,
					rawArtifactId,
					attachmentArtifactIds: [],
				});
				await AbuseRepository.settleOutboundMail({ messageId, status: "failed", error: "550 5.1.1 User unknown" });
				return {
					messageId,
					status: "failed",
					error: "550 5.1.1 User unknown",
					rfcMessageId: "<perm-550@phishing.support>",
					rejection: "permanent",
				};
			},
		}).catch((error: unknown) => error);

		expect(caught).toBeInstanceOf(PermanentDeliveryError);
		expect((caught as PermanentDeliveryError).retryable).toBe(false);
		const queued = (await getDb()).select().from(jobs).where(eq(jobs.routeId, route.id)).all().filter((job) => job.jobType === "send_email");
		expect(queued).toEqual([]);
	});
});
