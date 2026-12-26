import { expect, test } from "bun:test";
import { existsSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";

import { createBackup, verifyBackup } from "./backup";
import { blobFilePath, readBlob, writeBlob } from "./blobs";
import { compactDatabaseStorage, pruneOrphanBlobs } from "./compact_storage";
import { getDb } from "./index";
import { useTemporaryDatabase } from "./test_helpers";

const { fileName } = useTemporaryDatabase();

test.each([pruneOrphanBlobs, compactDatabaseStorage])("%p preserves an old queued input until its last owner is gone", async (sweep) => {
	const db = (await getDb()).$client;
	const input = writeBlob(Buffer.from("still queued"));
	db.exec(`INSERT INTO submissions (id, kind, data, dedupe_key, status) VALUES (10, 'email', '{"kind":"email"}', 'mail', 'queued')`);
	db.run("INSERT INTO email_inputs (submission_id, sha256, size) VALUES (10, ?, ?)", [input.sha256, input.size]);
	const path = blobFilePath(input.sha256);
	utimesSync(path, 1, 1);
	expect((await sweep()).orphanBlobsRemoved).toBe(0);
	expect(readBlob(input.sha256).toString()).toBe("still queued");

	db.run("DELETE FROM submissions WHERE id = 10");
	expect((await sweep()).orphanBlobsRemoved).toBe(1);
	expect(existsSync(path)).toBeFalse();
});

test("a later deletion cannot orphan a file while the snapshot is still copying it", async () => {
	const db = (await getDb()).$client;
	const evidence = writeBlob(Buffer.from("needed by the snapshot"));
	utimesSync(blobFilePath(evidence.sha256), 1, 1);
	db.run("INSERT INTO artifacts (id, kind, sha256, size) VALUES (10, 'capture', ?, ?)", [evidence.sha256, evidence.size]);
	const archive = join(dirname(fileName), "copy");
	const copying = createBackup(fileName, archive);

	db.run("DELETE FROM artifacts WHERE id = 10");
	const later = writeBlob(Buffer.from("too late for this snapshot"));
	db.run("INSERT INTO artifacts (id, kind, sha256, size) VALUES (11, 'capture', ?, ?)", [later.sha256, later.size]);
	await expect(pruneOrphanBlobs()).rejects.toThrow("maintenance is busy");
	await copying;

	expect((await pruneOrphanBlobs()).orphanBlobsRemoved).toBe(1);
	expect((await verifyBackup(archive)).blobs).toEqual([evidence]);
	expect(readBlob(evidence.sha256, join(archive, "database.sqlite")).toString()).toBe("needed by the snapshot");
	expect(readBlob(later.sha256).toString()).toBe("too late for this snapshot");
});
