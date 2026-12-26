import { activeJobByDedupeKey, insertQueuedJob } from "../abuse/persistence/jobs";
import type { DbExecutor } from "../db";
import type { Submission } from "../db/schema";
import { fairKeyOf } from "../website/visit_queue/queue";

type MailJob = "analyze_email" | "retry_email_links";

export function emailJobKey(id: bigint, type: MailJob = "analyze_email"): string {
	return `${type}:${id}`;
}

/** Jobs for one message share a serial key. The worker adds run references and link outcomes, never the source bytes. */
export function queueEmailIn(
	tx: DbExecutor,
	submission: Pick<Submission, "id"> & Partial<Pick<Submission, "reporterIp" | "source">>,
	jobType: MailJob = "analyze_email",
) {
	const dedupeKey = emailJobKey(submission.id, jobType);
	return activeJobByDedupeKey(tx, dedupeKey) ?? insertQueuedJob(tx, {
		jobType, dedupeKey,
		fairKey: fairKeyOf(submission),
		serialKey: `email:${submission.id}`,
		payload: { submissionId: submission.id.toString() },
	});
}
