import { z } from "zod";

import { getDb, type DbExecutor } from "../../db";
import { sendOperatorFollowUp } from "../followup/route_notice";
import { questionReplyKey } from "../mail/correlation";
import { insertQueuedJob } from "../persistence/jobs";
import { recordEvent } from "../persistence/shared";
import { AbuseRepository } from "../repository";
import type { Job } from "../schema";
import { OperatorActionError } from "./operator_error";
import { ANSWER_APPROVED } from "./questions";
import { currentTask, type TaskRef } from "./provider_tasks";

const SUMMARY = "An operator answered the provider’s request for information.";
export const replyBody = z.string().trim().min(1).max(20_000).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/);
export const reviewedRevision = z.string().regex(/^[0-9a-f]{64}$/);

type Delivery = NonNullable<Parameters<typeof sendOperatorFollowUp>[1]>;
export type ReplyPreview = { to: string; subject: string; body: string; channel: "email" | "form"; revision: string };

function openQuestion(db: DbExecutor, ref: TaskRef, jobId?: bigint) {
	const task = currentTask(db, ref, new Date(), jobId);
	if (task.kind !== "question") throw new OperatorActionError("Only a new, unanswered question can receive a reply.");
	return task;
}

/** Resolve the same thread, provider, address, subject and final text the worker will use. */
export async function previewProviderAnswer(ref: TaskRef, body: string, deps: Delivery = {}): Promise<ReplyPreview> {
	const parsed = replyBody.safeParse(body);
	if (!parsed.success) throw new OperatorActionError("Write a reply of up to 20,000 characters.");
	const db = await getDb();
	const task = db.transaction((tx) => openQuestion(tx, ref));
	const plan = await sendOperatorFollowUp({
		routeId: ref.routeId, questionId: BigInt(task.questionId), body: parsed.data, summary: SUMMARY, dryRun: true,
	}, deps);
	if (plan.status !== "would_send" || !plan.review) {
		throw new OperatorActionError(plan.status === "no_channel"
			? "This provider has no verified channel for a text reply. Respond manually and record the result here."
			: "A reply is on record already. Check its delivery before taking further action.");
	}
	return { to: plan.to, subject: plan.subject, channel: plan.channel, ...plan.review };
}

/** Store the complete reviewed preview, including its recipient, with the job. */
export async function approveProviderAnswer(ref: TaskRef, body: string, revision: string, deps: Delivery = {}): Promise<void> {
	const preview = await previewProviderAnswer(ref, body, deps);
	if (preview.revision !== revision) throw new OperatorActionError("The reply or destination changed. Review it again.");
	const db = await getDb();
	db.transaction((tx) => {
		const task = openQuestion(tx, ref);
		const reportId = BigInt(task.reportId);
		const job = insertQueuedJob(tx, {
			jobType: "answer_provider_question", routeId: ref.routeId, reportId,
			dedupeKey: questionReplyKey(ref.routeId, BigInt(task.questionId)),
			payload: { key: task.key, original: body.trim(), preview },
		});
		recordEvent(tx, { reportId, routeId: ref.routeId, jobId: job.id, eventType: ANSWER_APPROVED,
			data: { key: task.key, openedAt: task.at, activeMs: ref.activeMs, revision, to: preview.to, channel: preview.channel } });
	}, { behavior: "immediate" });
}

const stored = z.object({
	key: z.string(),
	original: replyBody,
	preview: z.object({ channel: z.enum(["form", "email"]), to: z.string(), subject: z.string(), body: z.string(), revision: reviewedRevision }),
});

/** An approved reply never follows the address of a later inbound message.
 * A lost acknowledgment leaves the outbound marker in place for review. */
export async function dispatchProviderAnswer(job: Job, deps: Delivery = {}): Promise<void> {
	const { key, original, preview } = stored.parse(job.payload);
	if (!job.routeId || !job.reportId) throw new Error("Missing provider reply route or report.");
	const ref = { routeId: job.routeId, key };
	const db = await getDb();
	try {
		const question = db.transaction((tx) => openQuestion(tx, ref, job.id));
		if (question.reportId !== String(job.reportId)) throw new OperatorActionError("The approved report changed.");
		const outcome = await sendOperatorFollowUp({
			routeId: ref.routeId, questionId: BigInt(question.questionId), summary: SUMMARY, body: original, approvedRevision: preview.revision,
		}, deps);
		if (outcome.status === "no_channel") throw new OperatorActionError("The provider no longer accepts this reply.");
	} catch (error) {
		if (!(error instanceof OperatorActionError)) throw error;
		// A completed review or a changed thread makes the queued decision obsolete.
		await AbuseRepository.appendEvent({ reportId: job.reportId, routeId: job.routeId, jobId: job.id,
			eventType: "operator.answer_skipped", data: { key, reason: error.message } });
	}
}
