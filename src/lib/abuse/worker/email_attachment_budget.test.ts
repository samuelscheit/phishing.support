import crypto from "node:crypto";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import sharp from "sharp";

import { getDb } from "../../db";
import { validateAbuseReportRequest } from "../contracts";
import { createAbuseEmailDraft } from "../mail/draft";
import { AbuseRepository } from "../repository";
import { abuseArtifacts, jobs } from "../schema";
import { approveDraftedMail } from "../approval/drafted_mail";
import { listProviderTasks } from "../approval/provider_tasks";
import { campaignFixtures, kit, telegram } from "../../campaign/mail_testing";
import { CampaignRepository } from "../../campaign/repository";
import { prepareComplaint } from "../../referral/service";
import { PermanentDeliveryError, readSendEmailPayload, sendEmail } from "./email";
import { useEmailWorker } from "./email.fixtures";

useEmailWorker();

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

	const { memberOf, reportedSite, campaignOf } = campaignFixtures();

	async function approvedReferralRouteWithCsvs(siteIdBase: bigint) {
		await reportedSite(siteIdBase, `dhl-budget-${siteIdBase}-a.example.com`, "abuse@hostinger.example");
		await reportedSite(siteIdBase + 1n, `dhl-budget-${siteIdBase}-b.example.com`, "abuse@hostinger.example");
		await CampaignRepository.recordIndicators(memberOf(siteIdBase), [telegram("7001"), kit("b".repeat(64))]);
		await CampaignRepository.recordIndicators(memberOf(siteIdBase + 1n), [telegram("7001"), kit("b".repeat(64))]);
		const campaignId = await campaignOf(siteIdBase);
		const route = await prepareComplaint(campaignId, "by-zcb", {
			complainant: () => ({ name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] }),
		});
		await approveDraftedMail(route.id, { revision: route.draftRevision });
		const attachments = await AbuseRepository.listRouteArtifacts(route.id, ["referral_attachment"]);
		const sitesCsv = attachments.find((att) => att.name === "sites.csv")!.blob;
		const indicatorsCsv = attachments.find((att) => att.name === "indicators.csv")!.blob;
		return { reportId: route.reportId, route, sitesCsv, indicatorsCsv };
	}

	test("holds an approved referral email for operator review with zero SMTP sends when mandatory referral CSVs exceed the attachment budget", async () => {
		const { reportId, route, sitesCsv } = await approvedReferralRouteWithCsvs(701n);
		let smtpCalls = 0;
		const caught = await sendEmail(route.id, {
			maxAttachmentsRawBytes: sitesCsv.byteLength,
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			send: async () => {
				smtpCalls += 1;
				return { messageId: 1n, status: "sent", rfcMessageId: "<never@phishing.support>" };
			},
		}).catch((error: unknown) => error);

		expect(caught).toBeInstanceOf(PermanentDeliveryError);
		expect((caught as PermanentDeliveryError).retryable).toBe(false);
		expect((caught as Error).message).toContain("indicators.csv");
		expect(smtpCalls).toBe(0);
		expect(await AbuseRepository.listMailForReport(reportId)).toEqual([]);
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("needs_human");
		expect((await AbuseRepository.getReport(reportId))?.status).toBe("needs_human");
		const tasks = await listProviderTasks();
		expect(tasks).toContainEqual(expect.objectContaining({
			kind: "blocked",
			routeId: String(route.id),
			reason: expect.stringContaining("indicators.csv"),
		}));
	});

	test("delivers both mandatory approved referral CSVs intact byte-for-byte when the attachment budget is sufficient", async () => {
		const { route, sitesCsv, indicatorsCsv } = await approvedReferralRouteWithCsvs(711n);
		let sentAttachments: Array<{ filename: string; mimeType: string; content: Buffer }> = [];
		await sendEmail(route.id, {
			maxAttachmentsRawBytes: sitesCsv.byteLength + indicatorsCsv.byteLength,
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			send: async (params) => {
				sentAttachments = [...(params.attachments ?? [])];
				return { messageId: 2n, status: "sent", rfcMessageId: "<referral-ok@phishing.support>" };
			},
		});

		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("awaiting_provider_reply");
		const byName = new Map(sentAttachments.map((att) => [att.filename, att]));
		expect(byName.get("sites.csv")?.content.equals(sitesCsv)).toBe(true);
		expect(byName.get("indicators.csv")?.content.equals(indicatorsCsv)).toBe(true);
	});

	test("holds an approved referral email for operator review with zero SMTP sends when a mandatory referral attachment fails integrity verification", async () => {
		const { reportId, route } = await approvedReferralRouteWithCsvs(721n);
		const attachments = await AbuseRepository.listRouteArtifacts(route.id, ["referral_attachment"]);
		const indicators = attachments.find((att) => att.name === "indicators.csv")!;
		// Corrupt the recorded size metadata so blob integrity check fails.
		(await getDb()).update(abuseArtifacts).set({ size: indicators.size + 100 }).where(eq(abuseArtifacts.id, indicators.id)).run();

		let smtpCalls = 0;
		const caught = await sendEmail(route.id, {
			markUnknownExternal: async () => { throw new Error("unexpected markUnknownExternal"); },
			send: async () => {
				smtpCalls += 1;
				return { messageId: 3n, status: "sent", rfcMessageId: "<never-corrupt@phishing.support>" };
			},
		}).catch((error: unknown) => error);

		expect(caught).toBeInstanceOf(PermanentDeliveryError);
		expect((caught as Error).message).toContain("indicators.csv");
		expect(smtpCalls).toBe(0);
		expect(await AbuseRepository.listMailForReport(reportId)).toEqual([]);
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("needs_human");
		expect(await listProviderTasks()).toContainEqual(expect.objectContaining({
			kind: "blocked",
			routeId: String(route.id),
			reason: expect.stringContaining("indicators.csv"),
		}));
	});
});
