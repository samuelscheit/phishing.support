import { expect, test } from "bun:test";

import { useTemporaryDatabase } from "../../db/test_helpers";
import { DAY_MS } from "../../util/date_time";
import { scheduleEscalation } from "../escalation/run";
import { day, DOMAIN, reported } from "../escalation/run.fixtures";
import { operatorInbox } from "./inbox";
import { AbuseRepository } from "../repository";
import { listProviderTasks, recordProviderReview, verifyProviderReceipt } from "./provider_tasks";

useTemporaryDatabase();

async function mixedDelivery() {
	const { reportId, targetId, host } = await reported();
	const extra = (provider: string, status: "needs_human" | "running") => AbuseRepository.upsertResolvedRoute(targetId, {
		routeKey: provider, providerRegistryKey: provider, providerDisplayName: provider, routeType: "provider_submission",
		status, resolverProvenance: {}, resolutionSnapshot: {},
	});
	const blocked = await extra("manual-provider", "needs_human");
	const uncertain = await extra("cloudflare", "running");
	const run = await AbuseRepository.createProviderRun({ routeId: uncertain.id, providerPayload: { target: DOMAIN }, executionStatus: "starting" });
	await AbuseRepository.markUnknownExternalState({ routeId: uncertain.id, runId: run.id, error: "No response" });
	return { reportId, blocked, uncertain, run, host };
}

test("a successful route does not hide a blocked neighbor, and automatic receipt lookups get their full window", async () => {
	const { reportId, blocked, uncertain, run } = await mixedDelivery();
	expect((await AbuseRepository.getReport(reportId))?.status).toBe("partially_submitted");
	const final = new Date(run.createdAt.getTime() + DAY_MS);
	expect(await listProviderTasks(new Date(final.getTime() - 1))).toMatchObject([{ kind: "blocked", routeId: String(blocked.id) }]);
	const tasks = await listProviderTasks(final);
	expect(tasks).toHaveLength(2);
	expect(tasks.find((task) => task.kind === "receipt")).toMatchObject({
		routeId: String(uncertain.id), at: final.toISOString(), canLookUp: true, runId: String(run.id),
	});
	expect(await AbuseRepository.reconcileProviderRun({
		runId: run.id, providerRegistryKey: "cloudflare", confirmationId: "late-receipt", submittedTargets: [DOMAIN],
	})).toBeTrue();
	expect(await listProviderTasks(final)).toMatchObject([{ kind: "blocked", routeId: String(blocked.id) }]);
});

test("checking an ambiguous send queues a single receipt lookup and cannot submit the report again", async () => {
	const { uncertain, run, blocked } = await mixedDelivery();
	const now = new Date(run.createdAt.getTime() + DAY_MS);
	const tasks = await listProviderTasks(now);
	const receipt = tasks.find((task) => task.kind === "receipt")!;
	const ref = { routeId: uncertain.id, key: receipt.key };
	const attempts = await Promise.allSettled([verifyProviderReceipt(ref, now), verifyProviderReceipt(ref, now)]);
	expect(attempts.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
	expect(await listProviderTasks(now)).toMatchObject([{ kind: "blocked", routeId: String(blocked.id) }]);
	const receiptJob = await AbuseRepository.latestJobByDedupeKey(`find-provider-receipt:${run.id}`);
	expect(receiptJob).toMatchObject({ status: "queued", jobType: "find_provider_receipt", runId: run.id });
	expect((await AbuseRepository.listEvents(uncertain.reportId)).filter((event) => event.routeId === uncertain.id && event.eventType === "job.queued").map((event) => event.data)).toEqual([{ jobType: "find_provider_receipt" }]);
	await expect(verifyProviderReceipt({ ...ref, routeId: blocked.id }, now)).rejects.toThrow(/changed|lookup/i);
});

async function ask(routeId: bigint, id: string, text: string) {
	const route = (await AbuseRepository.getRoute(routeId))!;
	const [message] = await AbuseRepository.recordProviderCorrespondence({ route, messages: [{
		id, subject: "A question about the case", body: text, sentAt: new Date(), from: "Provider", classification: "needs_more_information",
	}] });
	return message!.id;
}

test("duplicate copies collapse but a new question reopens review after one automatic answer", async () => {
	const { reportId, host, registrar } = await reported();
	const first = await ask(host, "q1", "Please attach the screenshot.");
	await ask(host, "copy", "Please   attach the screenshot.\n\n> Original report");
	expect(await listProviderTasks()).toMatchObject([{ kind: "question", questionId: String(first) }]);
	const run = await AbuseRepository.getLatestProviderRunForRoute(host);
	const reply = await AbuseRepository.createOutboundProviderMessage({
		reportId, routeId: host, runId: run!.id, to: "Provider", subject: "Answer", textBody: "The screenshot is attached.",
		correlationKey: `decision-follow-up:${host}:needs_more_information`,
	});
	await AbuseRepository.settleOutboundMail({ messageId: reply, status: "sent" });
	expect(await listProviderTasks()).toEqual([]);
	const second = await ask(host, "q2", "Which URL was visited?");
	await ask(host, "q2-copy", "Which URL was visited?");
	const independent = await ask(registrar, "same-text", "Which URL was visited?");
	const tasks = await listProviderTasks();
	expect(tasks).toHaveLength(2);
	expect(tasks.find((task) => task.routeId === String(host))).toMatchObject({
		kind: "question", questionId: String(second), reason: "Which URL was visited?", previousAnswer: "The screenshot is attached.",
	});
	expect(tasks.find((task) => task.routeId === String(registrar))).toMatchObject({ questionId: String(independent) });
});

test("operator notes close only the reviewed request, preserve the provider outcome, and are committed exactly once", async () => {
	const { reportId, host } = await reported();
	await ask(host, "q1", "Share a screenshot.");
	const [task] = await listProviderTasks();
	const ref = { routeId: host, key: task!.key };
	await expect(recordProviderReview(ref, "   ")).rejects.toThrow(/note/i);
	const reviewed = await Promise.allSettled([recordProviderReview(ref, "Answered over the phone."), recordProviderReview(ref, "Handled.")]);
	expect(reviewed.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
	expect(await listProviderTasks()).toEqual([]);
	expect((await AbuseRepository.getRoute(host))?.status).toBe("awaiting_provider_reply");
	const events = (await AbuseRepository.listEvents(reportId)).filter((event) => event.eventType === "operator.task_reviewed");
	expect(events).toHaveLength(1);
	expect(events[0]!.data).toMatchObject({ key: task!.key, openedAt: task!.at, note: expect.any(String) });
	await ask(host, "new", "When did this happen?");
	expect(await listProviderTasks()).toMatchObject([{ kind: "question", reason: "When did this happen?" }]);
});

test("the oldest human task and decision times exclude an automatic escalation", async () => {
	const { reportId, targetId, host } = await reported();
	await scheduleEscalation({ reportId, targetId }, day(1));
	const automatic = await operatorInbox(day(1));
	expect(automatic.tasks).toEqual([]);
	expect(automatic.scheduled.length).toBeGreaterThan(0);
	expect(automatic.metrics.oldestAt).toBeUndefined();
	await ask(host, "q", "Could you include the time?");
	const inbox = await operatorInbox();
	expect(inbox.tasks).toHaveLength(1);
	expect(inbox.metrics.oldestAt).toBe(inbox.tasks[0]!.at);
	await recordProviderReview({ routeId: host, key: inbox.tasks[0]!.key }, "Answered manually.");
	const settled = await operatorInbox();
	expect(settled.tasks).toEqual([]);
	expect(settled.metrics).toMatchObject({ decisions: 1, medianMinutes: 0 });
});

test("the automated decision keeps its own question until it settles and uncertainty permits verification only", async () => {
	const { reportId, host } = await reported();
	const question = await ask(host, "q", "Could you include the time?");
	const queued = await AbuseRepository.enqueueJobOnce({
		reportId, routeId: host, jobType: "follow_up_provider_decision",
		dedupeKey: `decision-follow-up:${host}:needs_more_information`,
		payload: { messageId: String(question), state: "needs_more_information" },
	});
	expect(await listProviderTasks()).toEqual([]);
	const worker = await AbuseRepository.claimNextJob("test", 60_000, { jobTypes: ["follow_up_provider_decision"] });
	expect(worker?.id).toBe(queued.id);
	expect(await listProviderTasks()).toEqual([]);
	await AbuseRepository.markJobUnknownExternalState({ jobId: worker!.id, owner: worker!.leaseOwner, error: "No response" });
	expect(await listProviderTasks()).toMatchObject([{ kind: "reply_receipt", questionId: String(question) }]);
});

test("foreground review minutes are counted once per case separately from the time in the queue", async () => {
	const { reportId, host, registrar } = await reported();
	const at = new Date(Date.now() - 3_600_000);
	for (const [id, routeId] of [["first", host], ["second", registrar]] as const) {
		const route = (await AbuseRepository.getRoute(routeId))!;
		await AbuseRepository.recordProviderCorrespondence({ route, messages: [{
			id, subject: "Information", body: "Which date?", sentAt: at, from: "Provider", classification: "needs_more_information",
		}] });
	}
	for (const task of await listProviderTasks()) {
		await recordProviderReview({ routeId: BigInt(task.routeId), key: task.key, activeMs: 45_000 }, "Handled directly.");
	}
	const { metrics } = await operatorInbox();
	expect(metrics).toMatchObject({ decisions: 2, medianMinutes: 60, providerReview: { cases: 1, minutesPerCase: 1.5 } });
	expect((await AbuseRepository.listEvents(reportId)).filter((event) => event.eventType === "operator.task_reviewed")).toHaveLength(2);
	expect((await operatorInbox(new Date(Date.now() + 8 * DAY_MS))).metrics.providerReview).toBeUndefined();
});

test("a completed decision confirmed by the site check stays closed without swallowing a later distinct request", async () => {
	const { reportId, host } = await reported();
	await ask(host, "q", "Could you include the time?");
	await AbuseRepository.appendEvent({
		reportId, routeId: host, eventType: "provider_decision.not_answered",
		data: { state: "needs_more_information", confirmedByLiveness: true },
	});
	expect(await listProviderTasks()).toEqual([]);
	const other = await ask(host, "q2", "Is there a new incident?");
	expect(await listProviderTasks()).toMatchObject([{ kind: "question", questionId: String(other) }]);
});

test("a pending lookup remains automatic even without a dedupe key", async () => {
	const { uncertain, run, blocked } = await mixedDelivery();
	await AbuseRepository.enqueueJob({ reportId: run.reportId, routeId: uncertain.id, runId: run.id, jobType: "find_provider_receipt" });
	const now = new Date(run.createdAt.getTime() + DAY_MS);
	expect(await listProviderTasks(now)).toMatchObject([{ kind: "blocked", routeId: String(blocked.id) }]);
});
