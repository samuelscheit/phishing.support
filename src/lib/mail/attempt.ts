import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { jobs, type Job } from "../abuse/schema";
import { parseJobBigInt } from "../abuse/worker/shared";
import type { DbExecutor, getDb } from "../db";
import { analysisRuns, submissions, type AnalysisRunKind, type EmailLink } from "../db/schema";
import { extractResponseOutputText } from "../openai/response";

type LinkProgress = { urls: string[]; results: EmailLink[]; requiresReport: boolean };
type MailProgress = {
	submissionId: string;
	analysis?: string;
	classification?: string;
	links?: LinkProgress;
};

/** A job's saved stages survive lease changes. A manual retry starts a new job with no previous verdict. */
export class MailAttempt {
	readonly id: bigint;
	private readonly progress: MailProgress;

	constructor(private readonly db: Awaited<ReturnType<typeof getDb>>, private readonly job: Job, readonly signal?: AbortSignal) {
		this.id = parseJobBigInt(job.payload?.submissionId, "payload.submissionId");
		this.progress = { ...job.payload, submissionId: this.id.toString() };
	}

	owns(tx: DbExecutor): boolean {
		return !!this.job.leaseOwner && !!tx.select({ id: jobs.id }).from(jobs)
			.innerJoin(submissions, eq(submissions.id, this.id))
			.where(and(
				eq(jobs.id, this.job.id), eq(jobs.leaseOwner, this.job.leaseOwner),
				eq(jobs.status, "running"), gt(jobs.leaseExpiresAt, new Date()), eq(submissions.kind, "email"),
				this.job.jobType === "retry_email_links"
					? and(inArray(submissions.status, ["failed", "reported", "collected"]), sql`json_extract(${submissions.data}, '$.email.retryingLinks') = 1`)
					: inArray(submissions.status, ["queued", "running"]),
			)).get();
	}

	/** Use inside each write transaction and immediately before each external operation. */
	readonly assertCurrent = (tx: DbExecutor = this.db) => {
		this.signal?.throwIfAborted();
		if (!this.owns(tx)) throw new Error("Email analysis no longer owns this case.");
	};

	completed(kind: AnalysisRunKind): string | undefined {
		const runId = this.progress[kind];
		if (!runId) return;
		const row = this.db.select({ output: analysisRuns.output }).from(analysisRuns).where(and(
			eq(analysisRuns.id, BigInt(runId)), eq(analysisRuns.submissionId, this.id),
			eq(analysisRuns.analysisKind, kind), eq(analysisRuns.status, "completed"),
		)).get();
		return row ? extractResponseOutputText(row) : undefined;
	}

	recordRun(tx: DbExecutor, kind: AnalysisRunKind, runId: bigint) {
		this.progress[kind] = runId.toString();
		this.saveIn(tx);
	}

	/** Pin the exact URL set before a report can be created or any links handed off. */
	beginLinks(urls: string[], requiresReport = false): LinkProgress {
		if (!this.progress.links) {
			this.progress.links = { urls, results: [], requiresReport };
			this.save();
		}
		return this.progress.links;
	}

	/** The failure transaction reads the job with its latest committed checkpoints. */
	static interruptedLinks(job: Job, reported: boolean): EmailLink[] | undefined {
		const links = (job.payload as MailProgress | null)?.links;
		if (!links?.urls.length || (links.requiresReport && !reported)) return;
		return links.urls.map((url, index) => links.results[index] ?? { url, error: "Opening this case was interrupted. Try again." });
	}

	recordLink(result: EmailLink) {
		this.progress.links!.results.push(result);
		this.save();
	}

	private save() {
		this.db.transaction((tx) => this.saveIn(tx), { behavior: "immediate" });
	}

	private saveIn(tx: DbExecutor) {
		this.assertCurrent(tx);
		tx.update(jobs).set({ payload: this.progress, updatedAt: new Date() }).where(eq(jobs.id, this.job.id)).run();
	}
}
