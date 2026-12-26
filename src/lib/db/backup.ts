import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	chmodSync, closeSync, constants, copyFileSync, createReadStream, lstatSync, mkdirSync, mkdtempSync,
	openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { referencedBlobs, withBlobMaintenance } from "./blob_maintenance";
import { blobDirectory, blobFilePath } from "./blobs";

type FileDigest = { sha256: string; size: number };
const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const databasePath = (directory: string) => join(directory, "database.sqlite");
const manifestPath = (directory: string) => join(directory, "manifest.json");

function regularFile(path: string): string {
	if (!lstatSync(path).isFile()) throw new Error(`Unexpected file type, expected a regular file: ${path}`);
	return realpathSync(path);
}

async function digest(path: string): Promise<FileDigest> {
	const hash = createHash("sha256");
	let size = 0;
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk);
		size += chunk.length;
	}
	return { sha256: hash.digest("hex"), size };
}

async function inNewDirectory<T>(directory: string, input: string, run: (target: string) => Promise<T>): Promise<T> {
	const target = join(realpathSync(dirname(directory)), basename(directory));
	if (target === input || target.startsWith(input + sep)) throw new Error(`Choose a destination outside ${input}.`);
	// Reserve the name atomically. Never clean up a directory we didn't create.
	mkdirSync(target, { mode: 0o700 });
	try {
		return await run(target);
	} catch (error) {
		rmSync(target, { recursive: true, force: true });
		throw error;
	}
}

/** Use a separate SQLite connection so even a pre-upgrade backup never runs app migrations. */
export async function createBackup(source: string, destination: string) {
	const database = regularFile(source);
	return inNewDirectory(destination, blobDirectory(database)!, (target) =>
		withBlobMaintenance(database, () => snapshotDatabase(database, target)));
}

async function snapshotDatabase(source: string, destination: string) {
	const snapshot = databasePath(destination);
	const original = new Database(source, { readonly: true });
	try {
		original.exec("PRAGMA busy_timeout = 10000");
		original.run("VACUUM INTO ?", [snapshot]);
	} finally {
		original.close();
	}
	const manifest = await inspectSnapshot(snapshot);
	await checkBlobs(snapshot, manifest.blobs, source);
	writeFileSync(manifestPath(destination), JSON.stringify(manifest) + "\n", { flag: "wx", mode: 0o600 });
	return manifest;
}

/** Archive snapshots must be standalone rollback-journal files so opening them never creates WAL/SHM sidecars. */
function assertNotWalDatabase(path: string): void {
	const header = Buffer.alloc(20);
	const fd = openSync(path, "r");
	let bytesRead: number;
	try {
		bytesRead = readSync(fd, header, 0, header.length, 0);
	} finally {
		closeSync(fd);
	}
	if (bytesRead >= 20 && header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC) && (header[18] === 2 || header[19] === 2)) {
		throw new Error("database.sqlite must not use WAL journal mode.");
	}
}

/** The SQLite copy decides which files belong here. No path ever comes from the manifest. */
async function inspectSnapshot(snapshot: string, expected?: unknown) {
	const database = await digest(snapshot);
	if (expected !== undefined && (!expected || typeof expected !== "object" || !("database" in expected) || !isDeepStrictEqual(expected.database, database))) {
		throw new Error("database.sqlite failed the size or SHA-256 check in manifest.json.");
	}
	assertNotWalDatabase(snapshot);
	const blobs: FileDigest[] = [];
	// SQLite can skip CHECK constraints on read-only connections. Only open
	// private copies here and prohibit writes with query_only instead.
	const copy = new Database(snapshot, { readwrite: true, create: false, safeIntegers: true });
	try {
		copy.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF");
		const integrity = copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
		if (integrity?.integrity_check !== "ok") throw new Error(`SQLite integrity_check failed: ${integrity?.integrity_check}`);
		const violation = copy.query<{ table: string }, []>("PRAGMA foreign_key_check").get();
		if (violation) throw new Error(`SQLite foreign_key_check failed in ${violation.table}.`);
		for (const { sha256, size } of referencedBlobs(copy)) {
			const bytes = typeof size === "bigint" ? Number(size) : size;
			if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error(`Invalid size for blob ${sha256}.`);
			if (blobs.at(-1)?.sha256 === sha256) throw new Error(`Conflicting sizes for blob ${sha256}.`);
			blobs.push({ sha256, size: bytes });
		}
	} finally {
		copy.close();
		rmSync(`${snapshot}-wal`, { force: true });
		rmSync(`${snapshot}-shm`, { force: true });
	}
	const actual = { version: 1, database, blobs };
	if (expected !== undefined && !isDeepStrictEqual(actual, expected)) throw new Error("manifest.json does not match the snapshot.");
	return actual;
}

async function checkBlobs(snapshot: string, blobs: FileDigest[], copyFrom?: string) {
	if (copyFrom) mkdirSync(blobDirectory(snapshot)!);
	for (const { sha256, size } of blobs) {
		const path = blobFilePath(sha256, snapshot);
		if (copyFrom) {
			const origin = blobFilePath(sha256, copyFrom);
			if (regularFile(origin) !== origin) throw new Error(`Expected a regular file under the blob directory without links: ${origin}`);
			mkdirSync(dirname(path), { recursive: true });
			copyFileSync(origin, path, constants.COPYFILE_EXCL);
		}
		const actual = await digest(path);
		if (actual.size !== size || actual.sha256 !== sha256) throw new Error(`Blob ${sha256} failed its size or SHA-256 check.`);
	}
}

/** A stray WAL might contain newer rows. Refuse any file outside the exact snapshot. */
function checkLayout(directory: string, blobs: FileDigest[]) {
	const source = databasePath(directory);
	const expected = new Map<string, "file" | "directory">([
		[source, "file"],
		[manifestPath(directory), "file"],
		[blobDirectory(source)!, "directory"],
	]);
	for (const { sha256 } of blobs) {
		const path = blobFilePath(sha256, source);
		expected.set(path, "file");
		for (let dir = dirname(path); !expected.has(dir); dir = dirname(dir)) expected.set(dir, "directory");
	}
	function visit(dir: string) {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			const kind = entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other";
			if (expected.get(path) !== kind) throw new Error(`Unexpected backup entry: ${path}`);
			expected.delete(path);
			if (entry.isDirectory()) visit(path);
		}
	}
	visit(directory);
	if (expected.size) throw new Error(`Missing backup entry: ${expected.keys().next().value}`);
}

function archiveRoot(directory: string) {
	const root = resolve(directory);
	if (!lstatSync(root).isDirectory()) throw new Error(`Unexpected backup directory: ${directory}`);
	return realpathSync(root);
}

/** Leave the archive untouched, including when it lives on read-only media. */
export async function verifyBackup(directory: string) {
	const root = archiveRoot(directory);
	const scratch = mkdtempSync(join(tmpdir(), "phishing-verify-"));
	try {
		const actual = await checkArchive(root, databasePath(scratch));
		await checkBlobs(databasePath(root), actual.blobs);
		return actual;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** Publish the SQLite filename only after every copied file has passed verification. */
export async function restoreBackup(directory: string, destination: string) {
	const root = archiveRoot(directory);
	return inNewDirectory(destination, root, async (target) => {
		const snapshot = join(target, ".database.sqlite.partial");
		const actual = await checkArchive(root, snapshot);
		await checkBlobs(snapshot, actual.blobs, databasePath(root));
		renameSync(snapshot, databasePath(target));
		return actual;
	});
}

async function checkArchive(directory: string, snapshot: string) {
	const text = readFileSync(regularFile(manifestPath(directory)), "utf8");
	let manifest: unknown;
	try {
		manifest = JSON.parse(text);
	} catch {
		throw new Error("manifest.json is not valid JSON.");
	}
	copyFileSync(regularFile(databasePath(directory)), snapshot, constants.COPYFILE_EXCL);
	chmodSync(snapshot, 0o600);
	const actual = await inspectSnapshot(snapshot, manifest);
	checkLayout(directory, actual.blobs);
	return actual;
}
