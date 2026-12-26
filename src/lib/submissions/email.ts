import { desc, eq } from "drizzle-orm";
import { activeJobByDedupeKey } from "@/lib/abuse/persistence/jobs";
import { jobs } from "@/lib/abuse/schema";
import { getDb, type DbExecutor } from "@/lib/db";
import { writeBlob } from "@/lib/db/blobs";
import { emailInputs, submissions, type SubmissionStatus } from "@/lib/db/schema";
import { emailJobKey, queueEmailIn } from "@/lib/mail/queue";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { generateId } from "@/lib/db/ids";
import { readEmailSource, emailSourceRef } from "@/lib/mail/input";
import { SubmissionRetriesEntity } from "@/lib/db/entities/submission_retries";
import type { ReporterMetadata } from "@/lib/http/reporter_headers";

import { claimRetry, getRetryableSubmission, MANUAL_RETRY_COOLDOWN_MS, SubmissionRetryError } from "./retry";
import { sha256Hex } from "../util/hash";

export { SubmissionRetryError } from "./retry";

type RetryResult = { status: SubmissionStatus; linksQueued?: true };

const emailKey = (sha256: string) => `email:${sha256}`;

/** A retry for pages that could not be handed off never reopens a reported mail. */
async function retryFailedLinks(id: bigint): Promise<RetryResult | undefined> {
	const db = await getDb();
	return db.transaction((tx) => {
		const submission = tx.select().from(submissions).where(eq(submissions.id, id)).get();
		if (!submission || !["reported", "collected", "failed"].includes(submission.status) || submission.data.kind !== "email") return;
		const email = submission.data.email;
		if (!email?.linkedWebsites?.some((link) => "error" in link)) return;
		const key = emailJobKey(id, "retry_email_links");
		if (activeJobByDedupeKey(tx, key)) throw new SubmissionRetryError("The failed links are already being retried.");
		const last = tx.select({ at: jobs.createdAt }).from(jobs).where(eq(jobs.dedupeKey, key)).orderBy(desc(jobs.createdAt)).get();
		if (last && Date.now() - last.at.getTime() < MANUAL_RETRY_COOLDOWN_MS) {
			throw new SubmissionRetryError("These links were just retried. Please wait ten minutes between attempts.");
		}
		SubmissionsEntity.updateIn(tx, id, { data: { kind: "email", email: { ...email, retryingLinks: true } } });
		queueEmailIn(tx, submission, "retry_email_links");
		return { status: submission.status, linksQueued: true as const };
	}, { behavior: "immediate" });
}

export type EmailSubmissionOptions = ReporterMetadata & {
	source?: string;
	/** Digest of the original envelope when an inline forward had to be recomposed. */
	intakeKey?: string;
	/** A mailbox position is accepted with its case, never in a later write. */
	onAccepted?: (tx: DbExecutor, submissionId: bigint) => void;
};

/** One exact source message is idempotent; unrelated mail from the same sender is not. */
export function emailSubmissionDedupeKey(emlContent: string | Buffer): string {
	return emailKey(sha256Hex(emlContent));
}

/** Store the private source before the receipt. An interrupted write can leave only an unreferenced blob. */
export async function createEmailSubmissionFromEml(emlContent: string | Buffer, { intakeKey, onAccepted, ...options }: EmailSubmissionOptions = {}): Promise<bigint> {
	const db = await getDb();
	const input = writeBlob(typeof emlContent === "string" ? Buffer.from(emlContent) : emlContent);
	return db.transaction((tx) => {
		// An inline forward is recomposed with a new MIME Message-ID on each parse.
		// Concurrent listeners must agree on its immutable mailbox position before comparing bytes.
		const previous = options.source?.startsWith("imap:") ? SubmissionsEntity.findEmailBySource(tx, options.source) : undefined;
		const id = generateId();
		const submissionId = previous ?? SubmissionsEntity.createIn(tx, {
			kind: "email", data: { kind: "email" }, status: "queued",
			id, dedupeKey: emailKey(intakeKey ?? input.sha256), ...options,
		});
		const attachInput = () => {
			tx.insert(emailInputs).values({ submissionId, ...input }).run();
			queueEmailIn(tx, { id: submissionId, ...options });
		};
		if (submissionId === id) attachInput();
		else if (!emailSourceRef(tx, submissionId) && !activeJobByDedupeKey(tx, emailJobKey(submissionId))) {
			// A crash before any MIME bytes were saved is repaired by re-upload, under the same retry guard.
			SubmissionRetriesEntity.claimIn(tx, {
				submissionId, from: "failed", to: "queued", trigger: "automatic", onClaim: attachInput,
			});
		}
		onAccepted?.(tx, submissionId);
		return submissionId;
	}, { behavior: "immediate" });
}

/** Retry the smallest unfinished unit. A received report prevents a second analysis. */
export async function retryEmailAnalysis(submissionId: bigint): Promise<RetryResult> {
	const links = await retryFailedLinks(submissionId);
	if (links) return links;

	const { submission } = await getRetryableSubmission(submissionId, "email");
	try {
		readEmailSource(await getDb(), submissionId);
	} catch {
		throw new SubmissionRetryError("The original email artifact is unavailable or damaged.");
	}
	await claimRetry(submission, "manual", {
		to: "queued",
		onClaim: (tx) => {
			if (activeJobByDedupeKey(tx, emailJobKey(submissionId))) throw new SubmissionRetryError("The email is already being analyzed.");
			queueEmailIn(tx, submission);
		},
	});
	return { status: "queued" };
}
