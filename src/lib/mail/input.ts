import { and, eq } from "drizzle-orm";
import type { DbExecutor } from "../db";
import { readBlob } from "../db/blobs";
import { artifacts, emailInputs } from "../db/schema";
import { sha256Hex } from "../util/hash";

class EmailSourceError extends Error {
	readonly retryable = false;
}

/** Source is private during intake. A completed case has a retained MIME artifact for another assessment. */
export function emailSourceRef(db: DbExecutor, submissionId: bigint) {
	return db.select({ sha256: emailInputs.sha256, size: emailInputs.size }).from(emailInputs).where(eq(emailInputs.submissionId, submissionId)).get()
		?? db.select({ sha256: artifacts.sha256, size: artifacts.size }).from(artifacts)
			.where(and(eq(artifacts.submissionId, submissionId), eq(artifacts.kind, "eml"))).get();
}

export function readEmailSource(db: DbExecutor, submissionId: bigint): Buffer {
	const source = emailSourceRef(db, submissionId);
	if (!source) throw new EmailSourceError("The original email artifact is unavailable.");
	const bytes = readBlob(source.sha256);
	if (source.size !== bytes.byteLength || sha256Hex(bytes) !== source.sha256) {
		throw new EmailSourceError("The retained email failed its integrity check.");
	}
	return bytes;
}
