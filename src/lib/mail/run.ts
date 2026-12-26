import { eq } from "drizzle-orm";
import type { Job } from "../abuse/schema";
import { getDb, type DbExecutor } from "../db";
import { parseId } from "../db/ids";
import { MailAttempt } from "./attempt";
import { readEmailSource } from "./input";
import { SubmissionsEntity } from "../db/entities/submissions";
import { submissions } from "../db/schema";
import { analyzeMail, finishReportedMail, parseMail, type MailAnalysisDependencies } from "./ai";
import { cleanPrivateInformation } from "./redaction";
import { retryMailLinks, saveMailLinksIn } from "./links";

/** A terminal error ends an unreported analysis, never an existing report or someone else's attempt. */
export function failEmailJobIn(tx: DbExecutor, job: Job, info: string): void {
	const id = parseId(String(job.payload?.submissionId ?? ""));
	if (id === undefined) return;
	const row = tx.select({ data: submissions.data, status: submissions.status }).from(submissions).where(eq(submissions.id, id)).get();
	if (row?.data.kind !== "email" || row.status === "retracted") return;
	const mail = row.data.email;
	if (job.jobType === "retry_email_links") {
		if (!mail?.retryingLinks) return;
	} else if (row.status !== "queued" && row.status !== "running") return;
	const reported = row.status === "reported" || SubmissionsEntity.hasReport(tx, id);
	SubmissionsEntity.failRunningAnalysisRunsIn(tx, id, info);
	const interrupted = MailAttempt.interruptedLinks(job, reported);
	if (mail && interrupted) {
		saveMailLinksIn(tx, id, mail, interrupted, reported);
	} else if (mail?.retryingLinks) {
		const { retryingLinks: _pending, ...email } = mail;
		SubmissionsEntity.updateIn(tx, id, { data: { kind: "email", email } });
	} else {
		SubmissionsEntity.updateIn(tx, id, { status: reported ? "reported" : "failed", info });
	}
}

export async function runEmailJob(job: Job, dependencies: MailAnalysisDependencies = {}): Promise<void> {
	const db = await getDb();
	const attempt = new MailAttempt(db, job, dependencies.signal);
	const { id } = attempt;
	const submission = await SubmissionsEntity.get(id);
	if (submission?.data.kind !== "email" || !attempt.owns(db)) return;
	if (job.jobType === "retry_email_links") return retryMailLinks(id, attempt, dependencies.createWebsite);
	if (submission.status === "running") {
		db.transaction((tx) => {
			attempt.assertCurrent(tx);
			SubmissionsEntity.failRunningAnalysisRunsIn(tx, id, "Interrupted email analysis. Resuming from saved evidence.");
		}, { behavior: "immediate" });
	}
	const work = { ...dependencies, attempt };
	if (SubmissionsEntity.hasReport(db, id)) {
		const mail = submission.data.email ?? cleanPrivateInformation(await parseMail(readEmailSource(db, id)));
		return finishReportedMail(id, mail, work);
	}
	await analyzeMail(readEmailSource(db, id), id, work);
}
