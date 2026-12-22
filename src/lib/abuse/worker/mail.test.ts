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
import { AbuseRepository } from "../repository";
import { routeFixture } from "../providers/kit/testing";
import { jobs } from "../schema";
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
