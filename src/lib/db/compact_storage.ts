import type { Database } from "bun:sqlite";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { startPeriodicTask } from "../util/async";
import { referencedBlobs, withBlobMaintenance } from "./blob_maintenance";
import { blobDirectory } from "./blobs";
import { stripInputImages } from "./entities/analysis_runs";
import { databaseFileName, isDiskDatabase } from "./file";
import { getDb } from "./index";

const BATCH_SIZE = 50;
/** A blob younger than this may belong to a row still being written (blobs are stored before their rows). */
const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;
/** How often the worker sweeps orphaned blobs left behind by deleted submissions. */
const ORPHAN_BLOB_PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type OrphanBlobPurge = {
	/** Blob files no row names any more, removed. */
	orphanBlobsRemoved: number;
	orphanBytesRemoved: number;
};

export type StorageCompaction = OrphanBlobPurge & {
	/** Analysis runs whose stored input lost the screenshots it carried. */
	runsCompacted: number;
	/** Bytes of run input those screenshots took. */
	inputBytesFreed: number;
	databaseBytesBefore: number;
	databaseBytesAfter: number;
};

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The database file with its WAL; 0 for an in-memory database. */
function databaseBytes(fileName: string): number {
	if (!isDiskDatabase(fileName)) return 0;
	return [fileName, `${fileName}-wal`].reduce((total, path) => {
		try {
			return total + statSync(path).size;
		} catch {
			return total;
		}
	}, 0);
}

/** Strip the screenshots runs stored before inputs were stripped on write (`stripInputImages`). */
function compactRunInputs(client: Database): { runsCompacted: number; inputBytesFreed: number } {
	const batch = client.query<{ id: bigint; input: string }, [bigint]>(
		`SELECT id, input FROM analysis_runs
		WHERE input IS NOT NULL AND (instr(input, '"input_image"') > 0 OR instr(input, 'data:image/') > 0) AND id > ?
		ORDER BY id LIMIT ${BATCH_SIZE}`,
	);
	const update = client.prepare<void, [string, bigint]>("UPDATE analysis_runs SET input = ? WHERE id = ?");
	let runsCompacted = 0;
	let inputBytesFreed = 0;
	let after = -(2n ** 63n);
	for (;;) {
		const rows = batch.all(after);
		if (rows.length === 0) break;
		client.transaction(() => {
			for (const row of rows) {
				const stripped = JSON.stringify(stripInputImages(JSON.parse(row.input)));
				if (stripped === row.input) continue;
				update.run(stripped, row.id);
				runsCompacted++;
				inputBytesFreed += Buffer.byteLength(row.input) - Buffer.byteLength(stripped);
			}
		})();
		after = rows.at(-1)!.id;
	}
	return { runsCompacted, inputBytesFreed };
}

function listEntries(path: string) {
	try {
		return readdirSync(path, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/**
 * Remove blob files (and abandoned temp files) older than `minAgeMs` that no
 * row names. The old files are listed before the names are read, and
 * each is checked again before it goes: `writeBlob` touches a blob it finds
 * stored already, so one a new row is about to name is never old. Yields
 * between top-level fan-out directories so a live worker stays responsive.
 */
async function removeOrphanBlobs(client: Database, directory: string, minAgeMs: number): Promise<OrphanBlobPurge> {
	const cutoff = Date.now() - minAgeMs;
	const old: { name: string; path: string }[] = [];
	for (const first of listEntries(directory)) {
		if (!first.isDirectory()) continue;
		for (const second of listEntries(join(directory, first.name))) {
			if (!second.isDirectory()) continue;
			const parent = join(directory, first.name, second.name);
			for (const file of listEntries(parent)) {
				if (!file.isFile()) continue;
				const path = join(parent, file.name);
				const stats = statSync(path, { throwIfNoEntry: false });
				if (stats && stats.mtimeMs <= cutoff) old.push({ name: file.name, path });
			}
		}
		await yieldTurn();
	}
	if (old.length === 0) return { orphanBlobsRemoved: 0, orphanBytesRemoved: 0 };
	const referenced = new Set<string>();
	for (const { sha256 } of referencedBlobs(client)) referenced.add(sha256);
	let orphanBlobsRemoved = 0;
	let orphanBytesRemoved = 0;
	let checked = 0;
	for (const file of old) {
		if (++checked % 500 === 0) await yieldTurn();
		if (referenced.has(file.name)) continue;
		const stats = statSync(file.path, { throwIfNoEntry: false });
		if (!stats || stats.mtimeMs > cutoff) continue;
		rmSync(file.path, { force: true });
		orphanBlobsRemoved++;
		orphanBytesRemoved += stats.size;
	}
	return { orphanBlobsRemoved, orphanBytesRemoved };
}

/**
 * Remove blob files on disk older than `minAgeMs` (an hour by default) that no
 * artifact or email input references. Safe to run while the worker
 * is live: it never holds a write lock or runs `VACUUM`.
 */
export async function pruneOrphanBlobs(options: { minAgeMs?: number } = {}): Promise<OrphanBlobPurge> {
	const fileName = databaseFileName();
	const directory = blobDirectory(fileName);
	if (!directory) return { orphanBlobsRemoved: 0, orphanBytesRemoved: 0 };
	const client = (await getDb()).$client;
	const result = await withBlobMaintenance(fileName, () => removeOrphanBlobs(client, directory, options.minAgeMs ?? ORPHAN_MIN_AGE_MS));
	if (result.orphanBlobsRemoved > 0) {
		console.log(`Orphan blobs pruned: ${result.orphanBlobsRemoved} file(s), ${result.orphanBytesRemoved} bytes, removed.`);
	}
	return result;
}

/**
 * Start a recurring orphan-blob sweep owned by the caller. A failed pass is
 * reported through `onError` and never stops the schedule.
 */
export function startOrphanBlobPurgeSchedule(options: {
	intervalMs?: number;
	run?: () => Promise<OrphanBlobPurge>;
	onError?: (error: unknown) => void;
	runImmediately?: boolean;
} = {}): () => void {
	return startPeriodicTask({
		intervalMs: options.intervalMs ?? ORPHAN_BLOB_PURGE_INTERVAL_MS,
		run: options.run ?? (() => pruneOrphanBlobs()),
		onError: options.onError ?? ((error) => console.error("Orphan blob purge failed:", error)),
		runImmediately: options.runImmediately,
	});
}

/**
 * Shrink what the database keeps on disk: strip the screenshots older
 * analysis runs stored in their input, remove blob files no row names
 * any more (older than `minAgeMs`, an hour by default), then checkpoint the
 * WAL and VACUUM so SQLite hands the freed pages back to the file system.
 * VACUUM needs about the database's size free on disk and blocks writers
 * while it runs: run it at a quiet time.
 */
export async function compactDatabaseStorage(options: { minAgeMs?: number } = {}): Promise<StorageCompaction> {
	const fileName = databaseFileName();
	const client = (await getDb()).$client;
	return withBlobMaintenance(fileName, () => compactStorage(client, fileName, options.minAgeMs ?? ORPHAN_MIN_AGE_MS));
}

async function compactStorage(client: Database, fileName: string, minAgeMs: number): Promise<StorageCompaction> {
	const databaseBytesBefore = databaseBytes(fileName);

	const runs = compactRunInputs(client);
	const directory = blobDirectory(fileName);
	const orphans = directory ? await removeOrphanBlobs(client, directory, minAgeMs) : { orphanBlobsRemoved: 0, orphanBytesRemoved: 0 };
	if (isDiskDatabase(fileName)) {
		// VACUUM rebuilds the whole database in temp storage; keep that on disk rather than RAM.
		client.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		client.exec("PRAGMA temp_store = FILE");
		try {
			client.exec("VACUUM");
		} finally {
			client.exec("PRAGMA temp_store = MEMORY");
		}
		client.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	}

	const result = { ...runs, ...orphans, databaseBytesBefore, databaseBytesAfter: databaseBytes(fileName) };
	console.log(
		`Storage compacted: ${result.runsCompacted} analysis run(s) lost ${result.inputBytesFreed} bytes of inlined screenshots; `
		+ `${result.orphanBlobsRemoved} orphan blob(s), ${result.orphanBytesRemoved} bytes, removed; `
		+ `database ${result.databaseBytesBefore} → ${result.databaseBytesAfter} bytes.`,
	);
	return result;
}

if (import.meta.main) await compactDatabaseStorage();
