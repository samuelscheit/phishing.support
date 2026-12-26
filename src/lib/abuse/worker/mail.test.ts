import { describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { AbuseMailClassification } from "../schema";

let nextClassification: { classification: AbuseMailClassification; confidence: number; rationale: string } = {
	classification: "acknowledged",
	confidence: 0.99,
	rationale: "Auto-acknowledgement.",
};
let nextClassificationError: Error | undefined;

mock.module("../mail/reply", () => ({
	...require("../mail/reply"),
	classifyProviderReply: async () => {
		if (nextClassificationError) throw nextClassificationError;
		return nextClassification;
	},
	extractVerifiedProviderLinks: async () => [],
}));

import { getDb } from "../../db";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { recordSiteCheck } from "../../liveness/repository";
import { DAY_MS, HOUR_MS } from "../../util/date_time";
import { AbuseRepository } from "../repository";
import { routeFixture } from "../providers/kit/testing";
import { abuseMailMessages, abuseProviderRoutes, abuseProviderRuns, abuseReports, jobs } from "../schema";
import { AbuseWorker } from "./";
import { JOB_POLICY } from "./jobs";
import { classifyReply, ensureDecisionFollowUps } from "./mail";

useTemporaryDatabase();

let uidCounter = 100;

async function setupEmailRoute(email = "abuse@nicenic.net") {
	const { created, route } = await routeFixture({ mailbox: email, providerName: "NiceNIC" });
	await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "verified", to: "awaiting_provider_reply" });
	return { reportId: created.reportId, route };
}

async function ingestInboundReply(params: { reportId: bigint; routeId: bigint; from?: string; subject?: string; textBody: string }) {
	const uid = ++uidCounter;
	const { id } = await AbuseRepository.persistInboundMailWithArtifacts({
		reportId: params.reportId,
		routeId: params.routeId,
		kind: "reply",
		fromAddress: params.from ?? "abuse@nicenic.net",
		toAddresses: ["abuse-token@reply.phishing.support"],
		subject: params.subject ?? "Re: Abuse report for studiofork.net",
		textBody: params.textBody,
		messageId: `<inbound-${uid}@nicenic.net>`,
		mailbox: "INBOX",
		uidValidity: 1,
		uid,
		rawMime: { name: `reply-${uid}.eml`, buffer: Buffer.from(`Subject: ${params.subject ?? "Re: Abuse"}\r\n\r\n${params.textBody}`) },
		attachments: [],
	});
	return id;
}

async function decisionFollowUpJobs(routeId: bigint) {
	return (await getDb()).select().from(jobs).where(eq(jobs.routeId, routeId)).all()
		.filter((job) => job.jobType === "follow_up_provider_decision");
}

describe("email reply classification and decision follow-up queueing", () => {
	test("a generic mailbox reporting action schedules the same single recheck as a provider portal", async () => {
		const { reportId, route } = await setupEmailRoute("abuse@host.example");
		await AbuseRepository.setTargetResolution({ targetId: route.targetId, status: "resolved" });
		// The next regular check is a day away. The action should bring it forward.
		const now = Date.now();
		(await getDb()).update(abuseReports).set({ createdAt: new Date(now - 2 * DAY_MS) }).where(eq(abuseReports.id, reportId)).run();
		await recordSiteCheck({ reportId, targetId: route.targetId }, {
			url: "https://studiofork.net/signin", state: "online", checkedAt: new Date(now - 60_000), domainStatuses: [], resolvedAddresses: [],
		});
		const checks = async () => (await AbuseRepository.listActiveJobsForReport(reportId)).filter((job) => job.jobType === "check_site_liveness");
		nextClassification = { classification: "acknowledged", confidence: 1, rationale: "Only a receipt." };
		await classifyReply(await ingestInboundReply({ reportId, routeId: route.id, textBody: "Thank you for the report." }));
		expect(await checks()).toHaveLength(0);

		nextClassification = { classification: "action_taken", confidence: 1, rationale: "The provider says it suspended the site." };
		const messageId = await ingestInboundReply({ reportId, routeId: route.id, textBody: "Our team suspended this site." });
		await classifyReply(messageId);
		await classifyReply(messageId);
		const message = await AbuseRepository.getMailMessage(messageId);
		const scheduled = await checks();
		expect(scheduled).toHaveLength(1);
		expect(scheduled[0]!.nextAttemptAt.getTime()).toBe(message!.occurredAt.getTime() + HOUR_MS);
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(0);
	});

	test("auto-ack followed by needs_more_information enqueues decision follow-up once without rejecting the route", async () => {
		const { reportId, route } = await setupEmailRoute();

		nextClassification = { classification: "acknowledged", confidence: 0.99, rationale: "Ticket created." };
		const ackId = await ingestInboundReply({ reportId, routeId: route.id, textBody: "We received your abuse report and opened ticket #1234." });
		await classifyReply(ackId);
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("acknowledged");
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(0);

		nextClassification = { classification: "needs_more_information", confidence: 0.97, rationale: "Provider asked for screenshots and phishing evidence." };
		const moreInfoId = await ingestInboundReply({ reportId, routeId: route.id, textBody: "Please provide screenshots and concrete evidence showing phishing on studiofork.net." });
		await classifyReply(moreInfoId);

		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("acknowledged");
		const queued = await decisionFollowUpJobs(route.id);
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({
			reportId,
			routeId: route.id,
			dedupeKey: `decision-follow-up:${route.id.toString()}:needs_more_information`,
			payload: {
				state: "needs_more_information",
				detail: "Provider asked for screenshots and phishing evidence.",
				messageId: moreInfoId.toString(),
			},
		});

		// A second needs_more_information reply on the same route does not enqueue a duplicate follow-up job.
		const secondMoreInfoId = await ingestInboundReply({ reportId, routeId: route.id, textBody: "Still waiting for more evidence." });
		await classifyReply(secondMoreInfoId);
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(1);
	});

	test("needs_more_information directly from awaiting_provider_reply transitions to acknowledged and enqueues follow-up", async () => {
		const { reportId, route } = await setupEmailRoute();

		nextClassification = { classification: "needs_more_information", confidence: 0.95, rationale: "Asked for full URLs." };
		const msgId = await ingestInboundReply({ reportId, routeId: route.id, textBody: "Please send the exact phishing URLs." });
		await classifyReply(msgId);

		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("acknowledged");
		const queued = await decisionFollowUpJobs(route.id);
		expect(queued).toHaveLength(1);
		expect(queued[0]?.payload).toMatchObject({ state: "needs_more_information", messageId: msgId.toString() });
	});

	test("substantive rejected reply after auto-ack keeps acknowledged delivery status and enqueues follow-up", async () => {
		const { reportId, route } = await setupEmailRoute();

		nextClassification = { classification: "acknowledged", confidence: 0.99, rationale: "Received." };
		await classifyReply(await ingestInboundReply({ reportId, routeId: route.id, textBody: "Auto-reply: ticket received." }));
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("acknowledged");

		nextClassification = { classification: "rejected", confidence: 0.96, rationale: "Provider claimed no malicious content was found." };
		const rejectedId = await ingestInboundReply({ reportId, routeId: route.id, textBody: "We reviewed studiofork.net and did not find abusive content." });
		await classifyReply(rejectedId);

		// Delivery status stays `acknowledged` (immutable); the rejection is recorded on the message and enqueues decision follow-up.
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("acknowledged");
		expect((await AbuseRepository.getMailMessage(rejectedId))?.classification).toBe("rejected");
		const queued = await decisionFollowUpJobs(route.id);
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({
			dedupeKey: `decision-follow-up:${route.id.toString()}:rejected`,
			payload: {
				state: "rejected",
				detail: "Provider claimed no malicious content was found.",
				messageId: rejectedId.toString(),
			},
		});
	});

	test("not_monitored and empty rejected replies do not enqueue decision follow-up", async () => {
		const { reportId, route } = await setupEmailRoute();

		nextClassification = { classification: "not_monitored", confidence: 0.99, rationale: "Mailbox unmonitored." };
		await classifyReply(await ingestInboundReply({ reportId, routeId: route.id, textBody: "This inbox is not monitored." }));
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("provider_rejected");
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(0);

		const emptyRoute = await setupEmailRoute("abuse@other-registrar.example");
		nextClassification = { classification: "rejected", confidence: 0.9, rationale: "Empty." };
		await classifyReply(await ingestInboundReply({ reportId: emptyRoute.reportId, routeId: emptyRoute.route.id, textBody: "   " }));
		expect((await AbuseRepository.getRoute(emptyRoute.route.id))?.status).toBe("provider_rejected");
		expect(await decisionFollowUpJobs(emptyRoute.route.id)).toHaveLength(0);
	});

	test("exhausting retries on classify_provider_reply fails only the classification job and preserves delivered route and report status", async () => {
		expect(JOB_POLICY.classify_provider_reply.supplementary).toBe(true);
		const { reportId, route } = await setupEmailRoute("abuse@delivered-keep.example.com");
		await AbuseRepository.recomputeReportStatus(reportId);
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("awaiting_provider_reply");
		expect((await AbuseRepository.getReport(reportId))?.status).toBe("waiting_provider");

		const replyId = await ingestInboundReply({
			reportId,
			routeId: route.id,
			from: "abuse@delivered-keep.example.com",
			textBody: "Thank you, we have suspended the reported domain.",
		});
		const job = await AbuseRepository.enqueueJob({
			jobType: "classify_provider_reply",
			reportId,
			routeId: route.id,
			payload: { messageId: replyId.toString() },
			dedupeKey: `classify-exhaust:${replyId.toString()}`,
		});
		// Put the job on its final retry so the next transient failure exhausts retries.
		const db = await getDb();
		db.update(jobs).set({ retryCount: 20 }).where(eq(jobs.id, job.id)).run();

		nextClassificationError = Object.assign(new Error("503 Service Unavailable"), { status: 503 });
		const worker = new AbuseWorker({ pollMs: 5 });
		try {
			await worker.start();
			const deadline = Date.now() + 3_000;
			while (Date.now() < deadline) {
				const current = db.select().from(jobs).where(eq(jobs.id, job.id)).get();
				if (current?.status === "failed") break;
				await Bun.sleep(10);
			}
		} finally {
			nextClassificationError = undefined;
			await worker.stop();
		}

		expect(db.select().from(jobs).where(eq(jobs.id, job.id)).get()).toMatchObject({ status: "failed" });
		// Delivered route and report MUST remain awaiting_provider_reply / waiting_provider (NOT flipped to failed).
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("awaiting_provider_reply");
		expect((await AbuseRepository.getReport(reportId))?.status).toBe("waiting_provider");
	});
});

describe("provider notification classification", () => {
	async function notification(supplemental: string, from: string, textBody: string) {
		const { created, route } = await routeFixture({ mailbox: { supplemental }, providerName: supplemental });
		const uid = ++uidCounter;
		const { id } = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: created.reportId,
			routeId: route.id,
			kind: "notification",
			fromAddress: from,
			toAddresses: ["support@phishing.support"],
			subject: "Provider notification",
			textBody,
			messageId: `<notification-${uid}@provider.example>`,
			mailbox: "phishing.support",
			uidValidity: 1,
			uid,
			rawMime: { name: `notification-${uid}.eml`, buffer: Buffer.from(`Subject: Provider notification\r\n\r\n${textBody}`) },
			attachments: [],
		});
		await classifyReply(id);
		return { message: await AbuseRepository.getMailMessage(id), route: await AbuseRepository.getRoute(route.id), before: route };
	}

	test("a NameSilo result in wording its rules do not know goes to the reply classifier, so a refusal never passes for a receipt", async () => {
		nextClassification = { classification: "rejected", confidence: 0.93, rationale: "NameSilo found no violation and takes no action." };
		const { message, route, before } = await notification("namesilo", "support@namesilo.com", "Hello, Thank you for reporting domain: trylevo.app After reviewing the content we did not find a violation of our policies and will not take any action at this time.");
		expect(message).toMatchObject({ classification: "rejected", disposition: "NameSilo found no violation and takes no action." });
		// A notification never moves its route by itself.
		expect(route?.status).toBe(before.status);
	});

	test("a NameSilo suspension is stored as the action it states, without the classifier", async () => {
		nextClassification = { classification: "ambiguous", confidence: 0, rationale: "must not be asked" };
		const { message } = await notification("namesilo", "support@namesilo.com", "Hello, Thank you for reporting domain: trylevo.app We have placed the domain on ClientHold status");
		expect(message).toMatchObject({ classification: "action_taken", disposition: "provider_notification" });
	});

	test("a receipt its provider names is stored as one, without the classifier", async () => {
		nextClassification = { classification: "rejected", confidence: 0.9, rationale: "must not be asked" };
		const { message } = await notification("netcraft", "noreply@netcraft.com", "Thanks for the report! We'll review your submission shortly. Click the link below to check your submission's progress.");
		expect(message).toMatchObject({ classification: "acknowledged", disposition: "provider_notification" });
	});

	test("a GNAME supplement-materials notification classified as needs_more_information enqueues decision follow-up once", async () => {
		const { created, route } = await routeFixture({ mailbox: { supplemental: "gname" }, providerName: "GNAME Abuse Complaint" });
		const storeAndClassify = async (textBody: string) => {
			const uid = ++uidCounter;
			const { id } = await AbuseRepository.persistInboundMailWithArtifacts({
				reportId: created.reportId,
				routeId: route.id,
				kind: "notification",
				fromAddress: "gname@gname.net",
				toAddresses: ["chrome_hedger.4f@icloud.com"],
				subject: "GNAME: Abuse Complaint Processing Notice",
				textBody,
				messageId: `<gname-notif-${uid}@alibaba.com>`,
				mailbox: "INBOX",
				uidValidity: 1,
				uid,
				rawMime: { name: `gname-${uid}.eml`, buffer: Buffer.from(`Subject: GNAME\r\n\r\n${textBody}`) },
				attachments: [],
			});
			await classifyReply(id);
			return id;
		};

		// A plain receipt does not trigger follow-up.
		nextClassification = { classification: "acknowledged", confidence: 0.98, rationale: "Receipt." };
		await storeAndClassify("Your complaint has been submitted successfully! Case No.: GW2026120620097055.");
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(0);

		// A supplement request triggers follow_up_provider_decision once.
		nextClassification = { classification: "needs_more_information", confidence: 0.99, rationale: "GNAME requested supporting screenshots." };
		const supplementId = await storeAndClassify("Your abuse report case (No.GW2026120620097055) requires supporting evidence: https://www.gname.com/abuse/token/NjE4YTJWY2hPbWxscEI4YXU1ZjNqNmdWWmdyK25odUJNdkJ6SWs4ZUovNDM4Y1ZNVlRJSzJyaDBwZVhiVDUwZ3EwNysyaHR2S1E=");
		const queued = await decisionFollowUpJobs(route.id);
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({
			reportId: created.reportId,
			routeId: route.id,
			dedupeKey: `decision-follow-up:${route.id.toString()}:needs_more_information`,
			payload: {
				state: "needs_more_information",
				detail: "GNAME requested supporting screenshots.",
				messageId: supplementId.toString(),
			},
		});

		// A duplicate supplement notice does not enqueue a second job.
		await storeAndClassify("Reminder: please supplement materials.");
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(1);
	});

	test("ensureDecisionFollowUps backfills recent classified GNAME needs_more_information notifications idempotently", async () => {
		const { created, route } = await routeFixture({ mailbox: { supplemental: "gname" }, providerName: "GNAME Abuse Complaint" });
		await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "verified", to: "running" });
		await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "running", to: "submitted" });
		const uid = ++uidCounter;
		const { id } = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: created.reportId,
			routeId: route.id,
			kind: "notification",
			fromAddress: "gname@gname.net",
			toAddresses: ["chrome_hedger.4f@icloud.com"],
			subject: "[GNAME] Abuse report update: GW2026120820475110",
			textBody: "Please provide supporting evidence: https://www.gname.com/abuse/token/NjE4YTJWY2hPbWxscEI4YXU1ZjNqNmdWWmdyK25odUJNdkJ6SWs4ZUovNDM4Y1ZNVlRJSzJyaDBwZVhiVDUwZ3EwNysyaHR2S1E=",
			messageId: `<gname-backfill-${uid}@alibaba.com>`,
			mailbox: "INBOX",
			uidValidity: 1,
			uid,
			rawMime: { name: `gname-backfill-${uid}.eml`, buffer: Buffer.from("Subject: GNAME\r\n\r\nPlease supplement") },
			attachments: [],
			occurredAt: new Date(),
		});
		// Simulate classification having happened on an older deploy before 12a34f98.
		await AbuseRepository.setMailClassification(id, "needs_more_information", "Requested supporting evidence.");
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(0);

		await ensureDecisionFollowUps();
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(1);
		// Second run is idempotent.
		await ensureDecisionFollowUps();
		expect(await decisionFollowUpJobs(route.id)).toHaveLength(1);
	});
});

describe("unknown_external_state reconciliation security and precision", () => {
	async function setupUnknownExternalEmailRoute(options: { email?: string; authority?: boolean; priorFailedSameReplyAddress?: boolean } = {}) {
		const email = options.email ?? (options.authority ? "cybercrime@gensta-ba.bayern.de" : "abuse@nicenic.net");
		const { created, route } = await routeFixture({ mailbox: email, providerName: options.authority ? "ZCB" : "NiceNIC" });
		const db = await getDb();
		if (options.authority) {
			db.update(abuseProviderRoutes).set({
				routeKey: `authority:by-zcb:${route.id.toString()}`,
				providerRegistryKey: "authority:by-zcb",
				resolutionSnapshot: {
					approvalDraft: { subject: "Strafanzeige", body: "Text" },
					authorityId: "by-zcb",
					filingKind: "complaint",
				},
			}).where(eq(abuseProviderRoutes.id, route.id)).run();
		}
		const correlationKey = `email-run:${route.id.toString()}`;
		const delivery = (await AbuseRepository.beginEmailDelivery({ routeId: route.id, providerPayload: { source: "test" }, correlationKey }))!;
		const replyAddress = `abuse-${route.id.toString(16).padStart(24, "a")}@phishing.support`;
		const saveRaw = (name: string) => AbuseRepository.saveArtifact({
			reportId: created.reportId,
			routeId: route.id,
			runId: delivery.run.id,
			name,
			kind: "outbound_mail_mime",
			mimeType: "message/rfc822",
			buffer: Buffer.from("Subject: Abuse report\r\n\r\nBody"),
		});
		if (options.priorFailedSameReplyAddress) {
			const attempt1Id = await AbuseRepository.createOutboundMail({
				reportId: created.reportId,
				routeId: route.id,
				runId: delivery.run.id,
				fromAddress: "support@phishing.support",
				toAddresses: [email],
				subject: "Abuse report",
				textBody: "Attempt 1",
				messageId: `<attempt-1-${route.id.toString()}@phishing.support>`,
				replyAddress,
				correlationKey,
				rawArtifactId: await saveRaw(`attempt-1-${route.id.toString()}.eml`),
				attachmentArtifactIds: [],
			});
			await AbuseRepository.settleOutboundMail({ messageId: attempt1Id, status: "failed", error: "451 temporary bounce" });
		}
		const pendingMessageId = `<pending-${route.id.toString()}@phishing.support>`;
		const pendingOutboundId = await AbuseRepository.createOutboundMail({
			reportId: created.reportId,
			routeId: route.id,
			runId: delivery.run.id,
			fromAddress: "support@phishing.support",
			toAddresses: [email],
			subject: "Abuse report",
			textBody: "Pending attempt",
			messageId: pendingMessageId,
			replyAddress,
			correlationKey,
			rawArtifactId: await saveRaw(`pending-${route.id.toString()}.eml`),
			attachmentArtifactIds: [],
		});
		await AbuseRepository.markUnknownExternalState({
			routeId: route.id,
			runId: delivery.run.id,
			error: "socket hang up after DATA",
			reason: "smtp_ambiguous",
		});
		return { reportId: created.reportId, routeId: route.id, runId: delivery.run.id, replyAddress, pendingMessageId, pendingOutboundId };
	}

	test("forged reply from unrelated sender domain with exact replyAddress and In-Reply-To does NOT reconcile unknown_external_state", async () => {
		const ctx = await setupUnknownExternalEmailRoute({ email: "abuse@nicenic.net" });
		const uid = ++uidCounter;
		const { id } = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: ctx.reportId,
			routeId: ctx.routeId,
			kind: "reply",
			fromAddress: "attacker@evil.example",
			toAddresses: [ctx.replyAddress],
			subject: "Re: Abuse report",
			textBody: "Confirmed and suspended.",
			messageId: `<forged-${uid}@evil.example>`,
			inReplyTo: ctx.pendingMessageId,
			references: [ctx.pendingMessageId],
			mailbox: "INBOX",
			uidValidity: 1,
			uid,
			rawMime: { name: `forged-${uid}.eml`, buffer: Buffer.from("From: attacker@evil.example\r\n\r\nConfirmed.") },
			attachments: [],
		});
		nextClassification = { classification: "acknowledged", confidence: 0.99, rationale: "Acknowledged." };
		await classifyReply(id);

		expect((await AbuseRepository.getRoute(ctx.routeId))?.status).toBe("unknown_external_state");
		expect((await AbuseRepository.getMailMessage(ctx.pendingOutboundId))?.status).toBe("pending");
		const db = await getDb();
		expect(db.select().from(abuseProviderRuns).where(eq(abuseProviderRuns.id, ctx.runId)).get()?.executionStatus).toBe("unknown_external_state");
	});

	test("header-stripped reply to shared replyAddress does NOT reconcile pending Attempt 2 when Attempt 1 failed with the same replyAddress", async () => {
		const ctx = await setupUnknownExternalEmailRoute({ email: "abuse@nicenic.net", priorFailedSameReplyAddress: true });
		const uid = ++uidCounter;
		const { id } = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: ctx.reportId,
			routeId: ctx.routeId,
			kind: "reply",
			fromAddress: "abuse@nicenic.net",
			toAddresses: [ctx.replyAddress],
			subject: "Re: Abuse report",
			textBody: "Ticket received.",
			messageId: `<stripped-${uid}@nicenic.net>`,
			mailbox: "INBOX",
			uidValidity: 1,
			uid,
			rawMime: { name: `stripped-${uid}.eml`, buffer: Buffer.from("From: abuse@nicenic.net\r\n\r\nTicket received.") },
			attachments: [],
		});
		nextClassification = { classification: "acknowledged", confidence: 0.99, rationale: "Acknowledged." };
		await classifyReply(id);

		expect((await AbuseRepository.getRoute(ctx.routeId))?.status).toBe("unknown_external_state");
		expect((await AbuseRepository.getMailMessage(ctx.pendingOutboundId))?.status).toBe("pending");
		const db = await getDb();
		expect(db.select().from(abuseMailMessages).where(eq(abuseMailMessages.id, ctx.pendingOutboundId)).get()?.status).toBe("pending");

		// A threaded reply referencing Attempt 2's exact Message-ID DOES reconcile Attempt 2.
		const exactUid = ++uidCounter;
		const { id: exactId } = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: ctx.reportId,
			routeId: ctx.routeId,
			kind: "reply",
			fromAddress: "abuse@nicenic.net",
			toAddresses: [ctx.replyAddress],
			subject: "Re: Abuse report",
			textBody: "Ticket received for attempt 2.",
			messageId: `<exact-${exactUid}@nicenic.net>`,
			inReplyTo: ctx.pendingMessageId,
			references: [ctx.pendingMessageId],
			mailbox: "INBOX",
			uidValidity: 1,
			uid: exactUid,
			rawMime: { name: `exact-${exactUid}.eml`, buffer: Buffer.from("From: abuse@nicenic.net\r\n\r\nTicket received.") },
			attachments: [],
		});
		await classifyReply(exactId);
		expect((await AbuseRepository.getRoute(ctx.routeId))?.status).toBe("acknowledged");
		expect((await AbuseRepository.getMailMessage(ctx.pendingOutboundId))?.status).toBe("sent");
	});

	test("authority route in unknown_external_state maps rejected/not_monitored to provider_rejected and leaves ambiguous unchanged", async () => {
		for (const classification of ["rejected", "not_monitored"] as const) {
			const ctx = await setupUnknownExternalEmailRoute({ authority: true });
			const uid = ++uidCounter;
			const { id } = await AbuseRepository.persistInboundMailWithArtifacts({
				reportId: ctx.reportId,
				routeId: ctx.routeId,
				kind: "reply",
				fromAddress: "cybercrime@gensta-ba.bayern.de",
				toAddresses: [ctx.replyAddress],
				subject: "AW: Strafanzeige",
				textBody: classification === "not_monitored" ? "Dieses Postfach wird nicht überwacht." : "Wir lehnen die Bearbeitung ab.",
				messageId: `<auth-${classification}-${uid}@justiz.bayern.de>`,
				inReplyTo: ctx.pendingMessageId,
				references: [ctx.pendingMessageId],
				mailbox: "INBOX",
				uidValidity: 1,
				uid,
				rawMime: { name: `auth-${uid}.eml`, buffer: Buffer.from("AW: Strafanzeige") },
				attachments: [],
			});
			nextClassification = { classification, confidence: 0.98, rationale: `Authority ${classification}.` };
			await classifyReply(id);
			expect((await AbuseRepository.getRoute(ctx.routeId))?.status).toBe("provider_rejected");
		}

		const ambiguousCtx = await setupUnknownExternalEmailRoute({ authority: true });
		const uid = ++uidCounter;
		const { id: ambiguousId } = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: ambiguousCtx.reportId,
			routeId: ambiguousCtx.routeId,
			kind: "reply",
			fromAddress: "cybercrime@gensta-ba.bayern.de",
			toAddresses: [ambiguousCtx.replyAddress],
			subject: "AW: Strafanzeige",
			textBody: "Wir melden uns.",
			messageId: `<auth-ambiguous-${uid}@justiz.bayern.de>`,
			inReplyTo: ambiguousCtx.pendingMessageId,
			references: [ambiguousCtx.pendingMessageId],
			mailbox: "INBOX",
			uidValidity: 1,
			uid,
			rawMime: { name: `auth-amb-${uid}.eml`, buffer: Buffer.from("AW: Strafanzeige") },
			attachments: [],
		});
		nextClassification = { classification: "ambiguous", confidence: 0.2, rationale: "Unclear." };
		await classifyReply(ambiguousId);
		expect((await AbuseRepository.getRoute(ambiguousCtx.routeId))?.status).toBe("unknown_external_state");
		expect((await AbuseRepository.getMailMessage(ambiguousCtx.pendingOutboundId))?.status).toBe("pending");
	});
});
