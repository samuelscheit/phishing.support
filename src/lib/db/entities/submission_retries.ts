import { and, count, desc, eq, max, sql } from "drizzle-orm";
import { caseFinding } from "@/lib/submissions/finding";
import { getDb, type Transaction } from "../index";
import { analysisRuns, submissionRetries, submissions, type Submission, type SubmissionRetry, type SubmissionRetryTrigger, type SubmissionStatus } from "../schema";
import { generateId } from "../ids";
import { SubmissionsEntity } from "./submissions";

/** A retry with the case as it stands now and how often that case was retried in all. */
export type SubmissionRetryWithCase = SubmissionRetry & {
	submission: Pick<Submission, "kind" | "source" | "data" | "status" | "info">;
	caseRetryCount: number;
};

type RetryClaim = {
	submissionId: bigint;
	from: SubmissionStatus;
	to: SubmissionStatus;
	trigger: SubmissionRetryTrigger;
	onClaim?: (tx: Transaction) => void;
};

export class SubmissionRetriesEntity {
	/**
	 * Claim a case for a retry: move it from `from` to `to` and record the
	 * retry with the info and finding it had, in one transaction. Only the
	 * request that moves it records a retry; a concurrent one finds the case no
	 * longer at `from` and gets false.
	 */
	static async claim(params: RetryClaim): Promise<boolean> {
		const db = await getDb();
		return db.transaction((tx) => this.claimIn(tx, params), { behavior: "immediate" });
	}

	static claimIn(tx: Transaction, params: RetryClaim): boolean {
		const before = tx
			.select({ info: submissions.info, data: submissions.data })
			.from(submissions)
			.where(and(eq(submissions.id, params.submissionId), eq(submissions.status, params.from)))
			.get();
		// Preflight ran before validating the retained input. Recheck under the write lock.
		if (!before || SubmissionsEntity.hasReport(tx, params.submissionId)) return false;
		if (tx.select({ id: analysisRuns.id }).from(analysisRuns).where(and(
			eq(analysisRuns.submissionId, params.submissionId), eq(analysisRuns.status, "running"),
		)).get()) return false;
		const now = new Date();
		tx.update(submissions).set({ status: params.to, info: null, updatedAt: now }).where(eq(submissions.id, params.submissionId)).run();
		tx.insert(submissionRetries).values({
			id: generateId(),
			submissionId: params.submissionId,
			fromStatus: params.from,
			previousInfo: before.info,
			previousFinding: caseFinding(before.data) ?? null,
			trigger: params.trigger,
			createdAt: now,
		}).run();
		params.onClaim?.(tx);
		return true;
	}

	static async listForSubmission(submissionId: bigint): Promise<SubmissionRetry[]> {
		const db = await getDb();
		return db.select().from(submissionRetries).where(eq(submissionRetries.submissionId, submissionId)).orderBy(desc(submissionRetries.createdAt), desc(submissionRetries.id));
	}

	/** How often a case was analyzed again, and when last. */
	static async summaryForSubmission(submissionId: bigint): Promise<{ count: number; lastAt: Date | null }> {
		const db = await getDb();
		const [row] = await db
			.select({ count: count(), lastAt: max(submissionRetries.createdAt) })
			.from(submissionRetries)
			.where(eq(submissionRetries.submissionId, submissionId));
		return { count: row?.count ?? 0, lastAt: row?.lastAt ?? null };
	}

	/** The newest retries of every case, each with its case now. */
	static async listRecent(limit = 200): Promise<SubmissionRetryWithCase[]> {
		const db = await getDb();
		const caseRetryCount = sql<number>`(SELECT count(*) FROM ${submissionRetries} AS "all_retries" WHERE "all_retries"."submission_id" = ${submissionRetries.submissionId})`.mapWith(Number);
		const rows = await db
			.select({
				retry: submissionRetries,
				submission: { kind: submissions.kind, source: submissions.source, data: submissions.data, status: submissions.status, info: submissions.info },
				caseRetryCount,
			})
			.from(submissionRetries)
			.innerJoin(submissions, eq(submissions.id, submissionRetries.submissionId))
			.orderBy(desc(submissionRetries.createdAt), desc(submissionRetries.id))
			.limit(limit);
		return rows.map(({ retry, submission, caseRetryCount }) => ({ ...retry, submission, caseRetryCount }));
	}
}
