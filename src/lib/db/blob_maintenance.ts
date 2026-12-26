import type { Database } from "bun:sqlite";
import { mkdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { isDiskDatabase } from "./file";

/**
 * Keep the snapshot's blobs alive until copied, even if a concurrent writer
 * deletes their last row. Exclude the whole sweep, including candidates listed
 * before the snapshot. An interrupted process leaves a lock for an operator
 * to check (docs/operations/backup.md). A long copy never loses its lock.
 */
export async function withBlobMaintenance<T>(fileName: string, run: () => Promise<T>): Promise<T> {
	if (!isDiskDatabase(fileName)) return run();
	const lock = join(dirname(fileName), ".blob-maintenance.lock");
	try {
		mkdirSync(lock, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		throw new Error(`Blob maintenance is busy at ${lock}. See docs/operations/backup.md for stale lock recovery.`);
	}
	try {
		return await run();
	} finally {
		rmdirSync(lock);
	}
}

/** Blob owners share content. Keep different sizes for one hash visible to the integrity check. */
export function referencedBlobs(client: Database) {
	// A snapshot before migration 0050 has no raw input table. Never migrate it to inspect it.
	const inputs = client.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'email_inputs'").get();
	return client.query<{ sha256: string; size: number | bigint }, []>(`
		SELECT sha256, size FROM artifacts
		UNION SELECT sha256, size FROM abuse_artifacts
		${inputs ? "UNION SELECT sha256, size FROM email_inputs" : ""}
		ORDER BY sha256
	`).iterate();
}
