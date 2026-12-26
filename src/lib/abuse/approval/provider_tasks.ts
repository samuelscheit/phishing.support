import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

import { getDb, type DbExecutor } from "../../db";
import { submissions } from "../../db/schema";
import { getProviderSubmissionProvider } from "../providers";
import { cleanMailText } from "../mail/clean_text";
import { decisionFollowUpKey, questionReplyKey } from "../mail/correlation";
import { PROVIDER_TASK_REVIEWED, questionsForReview, questionTaskKey } from "./questions";
import { reportHref } from "../report_href";
import { abuseEvents, abuseMailMessages, abuseProviderRoutes, abuseProviderRuns, abuseReports, abuseTargets, jobs } from "../schema";
import { RECEIPT_LOOKUPS_MS, receiptLookupJob } from "../worker/schedule";
import { recordEvent } from "../persistence/shared";
import { insertQueuedJob } from "../persistence/jobs";
import { OperatorActionError } from "./operator_error";

type RouteTask = {
	key: string;
	routeId: string;
	reportId: string;
	provider: string;
	target: string;
	caseHref: string;
	at: string;
	reason: string;
};

export type ProviderTask = RouteTask & (
	| { kind: "blocked" }
	| { kind: "question"; subject: string; questionId: string; previousAnswer?: string }
	| { kind: "reply_receipt"; questionId: string }
	| { kind: "receipt"; canLookUp: boolean; runId?: string }
);

/** Provider work is independent of the report's aggregate status. Read only the
 * current run and its diagnostic, leaving the full captured payload on disk. */
function providerTasks(db: DbExecutor, now: Date, only?: bigint, exceptJob?: bigint): ProviderTask[] {
	const rows = db.select({
		routeId: abuseProviderRoutes.id,
		reportId: abuseReports.id,
		submissionId: abuseReports.submissionId,
		campaignId: abuseReports.campaignId,
		status: abuseProviderRoutes.status,
		provider: abuseProviderRoutes.providerDisplayName,
		providerKey: abuseProviderRoutes.providerRegistryKey,
		target: abuseTargets.normalizedTarget,
		updatedAt: abuseProviderRoutes.updatedAt,
	}).from(abuseProviderRoutes)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseProviderRoutes.reportId))
		.innerJoin(abuseTargets, eq(abuseTargets.id, abuseProviderRoutes.targetId))
		.leftJoin(submissions, eq(submissions.id, abuseReports.submissionId))
		.where(and(
			only !== undefined ? eq(abuseProviderRoutes.id, only) : undefined,
			ne(abuseReports.status, "canceled"),
			or(ne(submissions.status, "retracted"), isNull(abuseReports.submissionId)),
			or(
				inArray(abuseProviderRoutes.status, ["unknown_external_state", "needs_human"]),
				and(
					inArray(abuseProviderRoutes.status, ["acknowledged", "awaiting_provider_reply", "submitted", "provider_rejected"]),
					inArray(abuseProviderRoutes.id, db.select({ id: abuseMailMessages.routeId }).from(abuseMailMessages)
						.where(and(eq(abuseMailMessages.direction, "inbound"), eq(abuseMailMessages.classification, "needs_more_information")))),
				),
			),
		)).orderBy(asc(abuseProviderRoutes.updatedAt), asc(abuseProviderRoutes.id)).all();
	if (!rows.length) return [];
	const ids = rows.map((row) => row.routeId);
	const runs = Map.groupBy(db.select({
		routeId: abuseProviderRuns.routeId, id: abuseProviderRuns.id, started: abuseProviderRuns.createdAt,
		status: abuseProviderRuns.executionStatus, reason: abuseProviderRuns.failureReason,
	}).from(abuseProviderRuns).where(inArray(abuseProviderRuns.routeId, ids))
		.orderBy(desc(abuseProviderRuns.createdAt), desc(abuseProviderRuns.id)).all(), (run) => run.routeId);
	const work = Map.groupBy(db.select({ id: jobs.id, jobType: jobs.jobType, routeId: jobs.routeId, runId: jobs.runId, dedupeKey: jobs.dedupeKey, status: jobs.status, messageId: sql<string | null>`json_extract(${jobs.payload}, '$.messageId')` }).from(jobs)
		.where(and(inArray(jobs.routeId, ids), inArray(jobs.jobType, ["find_provider_receipt", "follow_up_provider_decision", "answer_provider_question"])))
		.orderBy(desc(jobs.id)).all(), (job) => job.routeId);
	const messages = Map.groupBy(db.select({
		id: abuseMailMessages.id, routeId: abuseMailMessages.routeId, messageId: abuseMailMessages.messageId, inReplyTo: abuseMailMessages.inReplyTo,
		correlationKey: abuseMailMessages.correlationKey, direction: abuseMailMessages.direction, classification: abuseMailMessages.classification,
		subject: abuseMailMessages.subject, textBody: abuseMailMessages.textBody, occurredAt: abuseMailMessages.occurredAt, status: abuseMailMessages.status,
	}).from(abuseMailMessages).where(and(inArray(abuseMailMessages.routeId, ids), or(
		inArray(abuseMailMessages.classification, ["needs_more_information", "action_taken"]),
		eq(abuseMailMessages.direction, "outbound"),
	))).orderBy(asc(abuseMailMessages.occurredAt), asc(abuseMailMessages.id)).all(), (message) => message.routeId);
	const decisions = db.select({
		routeId: abuseEvents.routeId, eventType: abuseEvents.eventType,
		key: sql<string | null>`json_extract(${abuseEvents.data}, '$.key')`,
	}).from(abuseEvents).where(and(inArray(abuseEvents.routeId, ids), or(
		eq(abuseEvents.eventType, PROVIDER_TASK_REVIEWED),
		and(eq(abuseEvents.eventType, "provider_decision.not_answered"),
			sql`json_extract(${abuseEvents.data}, '$.state') = 'needs_more_information'`,
			sql`json_extract(${abuseEvents.data}, '$.confirmedByLiveness') = 1`),
	))).all();
	const settled = new Set(decisions.filter((row) => row.eventType === PROVIDER_TASK_REVIEWED).map((row) => row.key));
	const confirmed = new Set(decisions.filter((row) => row.eventType === "provider_decision.not_answered").map((row) => row.routeId));
	const tasks: ProviderTask[] = [];
	for (const row of rows) {
		const run = runs.get(row.routeId)?.[0];
		const common = {
			routeId: String(row.routeId), reportId: String(row.reportId), provider: row.provider, target: row.target,
			caseHref: row.campaignId ? `/operator/campaigns/${row.campaignId}` : reportHref(row),
		};
		const key = `${row.status}:${row.routeId}:${run?.id ?? row.updatedAt.getTime()}`;
		if (row.status === "needs_human") {
			tasks.push({ ...common, key, kind: "blocked", at: row.updatedAt.toISOString(), reason: run?.reason ?? "The provider route needs manual attention." });
			continue;
		}
		const jobsForRoute = work.get(row.routeId) ?? [];
		if (row.status !== "unknown_external_state") {
			const auto = jobsForRoute.find((job) => job.dedupeKey === decisionFollowUpKey(row.routeId, "needs_more_information")
				&& !(exceptJob && job.status === "queued"));
			for (const { question, pending, previousAnswer } of questionsForReview(messages.get(row.routeId) ?? [], auto, confirmed.has(row.routeId))) {
				const questionId = String(question.id);
				const at = question.occurredAt.toISOString();
				const reply = jobsForRoute.find((job) => job.dedupeKey === questionReplyKey(row.routeId, question.id));
				if (!pending && reply && reply.id !== exceptJob && (reply.status === "queued" || reply.status === "running")) continue;
				if (pending || reply?.status === "unknown_external_state") {
					tasks.push({ ...common, at, key: `reply-receipt:${questionId}`, kind: "reply_receipt", questionId,
						reason: "A reply is on record but delivery is uncertain. Check the provider thread before closing this task." });
				} else {
					tasks.push({
						...common, at, key: questionTaskKey(question.id), kind: "question", questionId,
						subject: question.subject ?? "", reason: cleanMailText(question.textBody ?? "").main || question.subject || "The provider requested more information.",
						...(previousAnswer ? { previousAnswer } : {}),
					});
				}
			}
			continue;
		}
		if (jobsForRoute.some((job) => job.jobType === "find_provider_receipt" && (!job.runId || job.runId === run?.id)
			&& (job.status === "queued" || job.status === "running"))) continue;
		const canLookUp = run?.status === "unknown_external_state" && Boolean(getProviderSubmissionProvider(row.providerKey)?.findSubmission);
		const at = canLookUp && run ? new Date(run.started.getTime() + RECEIPT_LOOKUPS_MS.at(-1)!) : row.updatedAt;
		if (at > now) continue;
		tasks.push({
			...common, key, kind: "receipt", canLookUp, ...(run ? { runId: String(run.id) } : {}),
			at: at.toISOString(), reason: run?.reason ?? "A submission may have reached the provider. No receipt is recorded.",
		});
	}
	return tasks.filter((task) => !settled.has(task.key)).sort((a, b) => a.at.localeCompare(b.at));
}

export async function listProviderTasks(now = new Date()): Promise<ProviderTask[]> {
	const db = await getDb();
	return db.transaction((tx) => providerTasks(tx, now));
}

export type TaskRef = { routeId: bigint; key: string; activeMs?: number };

export function currentTask(db: DbExecutor, ref: TaskRef, now: Date, exceptJob?: bigint) {
	const task = providerTasks(db, now, ref.routeId, exceptJob).find((candidate) => candidate.key === ref.key);
	if (!task) throw new OperatorActionError("This task has changed or was already handled. Refresh the inbox.");
	return task;
}

/** Never offer a send retry for an uncertain external result. */
export async function verifyProviderReceipt(ref: TaskRef, now = new Date()): Promise<void> {
	const db = await getDb();
	db.transaction((tx) => {
		const task = currentTask(tx, ref, now);
		if (task.kind !== "receipt" || !task.canLookUp || !task.runId) throw new OperatorActionError("This route has no automatic receipt lookup.");
		insertQueuedJob(tx, receiptLookupJob({ id: ref.routeId, reportId: BigInt(task.reportId) }, BigInt(task.runId), now));
	}, { behavior: "immediate" });
}

/** A human can record the result of looking into a route. The note closes this
 * task only. It never asserts that the provider accepted or acted on a report. */
export async function recordProviderReview(ref: TaskRef, note: string): Promise<void> {
	if (!note.trim() || note.trim().length > 2_000) throw new OperatorActionError("Add a review note of up to 2,000 characters.");
	const db = await getDb();
	db.transaction((tx) => {
		const task = currentTask(tx, ref, new Date());
		recordEvent(tx, {
			eventType: PROVIDER_TASK_REVIEWED, reportId: BigInt(task.reportId), routeId: ref.routeId,
			data: { key: task.key, kind: task.kind, openedAt: task.at, note: note.trim(), activeMs: ref.activeMs },
		});
	}, { behavior: "immediate" });
}
