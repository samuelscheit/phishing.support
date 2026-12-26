import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync,
	rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import journal from "../../../drizzle/meta/_journal.json";
import { sha256Hex } from "../util/hash";
import { createBackup, restoreBackup, verifyBackup } from "./backup";
import { blobDirectory, blobFilePath, writeBlob } from "./blobs";
import { compactDatabaseStorage, pruneOrphanBlobs } from "./compact_storage";
import { getDb } from "./index";
import { databaseBefore } from "./migration_test_helpers";
import { useTemporaryDatabase } from "./test_helpers";

const { fileName } = useTemporaryDatabase();
const archive = join(dirname(fileName), "today's snapshot");
const snapshot = join(archive, "database.sqlite");
const restored = join(dirname(fileName), "recovered");
const recovered = join(restored, "database.sqlite");
const manifestPath = join(archive, "manifest.json");

function command(...args: string[]) {
	const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/backup.ts", ...args], {
		env: { NODE_ENV: "test", DB_FILE_NAME: ":memory:" },
	});
	return { code: result.exitCode, out: result.stdout.toString(), error: result.stderr.toString() };
}

function captureFixture() {
	const file = writeBlob(Buffer.from("screenshot bytes"));
	const db = new Database(fileName);
	try {
		db.exec(`
			CREATE TABLE artifacts (id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, size INTEGER NOT NULL);
			CREATE TABLE abuse_artifacts (id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, size INTEGER NOT NULL);
			CREATE TABLE email_inputs (submission_id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, size INTEGER NOT NULL);
		`);
		db.run("INSERT INTO artifacts VALUES (1, ?, ?)", [file.sha256, file.size]);
	} finally {
		db.close();
	}
	return file;
}

function archiveFixture() {
	const file = captureFixture();
	const result = command("create", fileName, archive);
	expect(result.error).toBe("");
	expect(result.code).toBe(0);
	return file;
}

function expectRejectedArchive(reason: string) {
	for (const result of [command("verify", archive), command("restore", archive, restored)]) {
		expect(result.code).toBe(1);
		expect(result.error).toContain(reason);
	}
	expect(existsSync(restored)).toBeFalse();
}

test("create captures committed WAL changes and the raw input of a queued email", async () => {
	const db = (await getDb()).$client;
	db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	const input = writeBlob(Buffer.from("abc"));
	db.exec(`INSERT INTO submissions (id, kind, data, dedupe_key, status) VALUES (10, 'email', '{"kind":"email"}', 'mail', 'queued')`);
	db.run("INSERT INTO email_inputs (submission_id, sha256, size) VALUES (10, ?, ?)", [input.sha256, input.size]);
	expect(statSync(`${fileName}-wal`).size).toBeGreaterThan(0);

	const result = command("create", fileName, archive);
	expect(result.error).toBe("");
	expect(result.code).toBe(0);
	const dbCopy = new Database(snapshot, { readonly: true });
	try {
		expect(dbCopy.query("SELECT sha256, size FROM email_inputs WHERE submission_id = 10").get()).toEqual(input);
	} finally {
		dbCopy.close();
	}
	expect(readFileSync(blobFilePath(input.sha256, snapshot), "utf8")).toBe("abc");
});

test("the manifest inventories the database and exactly one copy per referenced hash, including empty files", () => {
	const capture = captureFixture();
	const filing = writeBlob(Buffer.from("%PDF-approved"));
	const empty = writeBlob(Buffer.alloc(0));
	writeBlob(Buffer.from("orphaned"));
	const db = new Database(fileName);
	try {
		db.run("INSERT INTO email_inputs VALUES (10, ?, ?)", [empty.sha256, 0]);
		db.run("INSERT INTO abuse_artifacts VALUES (11, ?, ?), (12, ?, ?)", [capture.sha256, capture.size, filing.sha256, filing.size]);
	} finally {
		db.close();
	}

	expect(command("create", fileName, archive).code).toBe(0);
	const bytes = readFileSync(snapshot);
	const files = [capture, filing, empty].sort((a, b) => a.sha256.localeCompare(b.sha256));
	expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual({
		version: 1,
		database: { sha256: sha256Hex(bytes), size: bytes.length },
		blobs: files,
	});
	const stored = readdirSync(blobDirectory(snapshot)!, { recursive: true, withFileTypes: true })
		.filter((item) => item.isFile()).map((item) => item.name).sort();
	expect(stored).toEqual(files.map((file) => file.sha256));
	expect(readdirSync(archive).sort()).toEqual(["blobs", "database.sqlite", "manifest.json"]);
});

test("the pre-upgrade backup of a 0049 database preserves evidence without migrating the source", () => {
	const old = databaseBefore(journal.entries.find(({ idx }) => idx === 50)!.tag);
	const evidence = writeBlob(Buffer.from("capture before upgrade"));
	try {
		old.run("INSERT INTO artifacts (id, kind, sha256, size) VALUES (10, 'capture', ?, ?)", [evidence.sha256, evidence.size]);
		writeFileSync(fileName, old.serialize());
	} finally {
		old.close();
	}
	const before = readFileSync(fileName);
	const result = command("create", fileName, archive);
	expect(result.error).toBe("");
	expect(result.code).toBe(0);
	expect(readFileSync(fileName).equals(before)).toBeTrue();
	expect(readFileSync(blobFilePath(evidence.sha256, snapshot), "utf8")).toBe("capture before upgrade");
});

test("backup and both sweep paths respect a busy store even if its lock is old", async () => {
	await getDb();
	const orphan = writeBlob(Buffer.from("still needed by a snapshot"));
	utimesSync(blobFilePath(orphan.sha256), 1, 1);
	const lock = join(dirname(fileName), ".blob-maintenance.lock");
	mkdirSync(lock);
	utimesSync(lock, 1, 1);
	const blocked = command("create", fileName, archive);
	expect(blocked.code).toBe(1);
	expect(blocked.error).toContain(lock);
	expect(existsSync(archive)).toBeFalse();
	await expect(pruneOrphanBlobs()).rejects.toThrow(lock);
	await expect(compactDatabaseStorage()).rejects.toThrow(lock);
	expect(existsSync(blobFilePath(orphan.sha256))).toBeTrue();
	rmdirSync(lock);
	expect(command("create", fileName, archive).code).toBe(0);
	expect((await pruneOrphanBlobs()).orphanBlobsRemoved).toBe(1);
	expect(existsSync(lock)).toBeFalse();
});

test.each(["missing", "truncated", "wrong bytes"])("a damaged source blob (%s) aborts create and leaves the name available for retry", (damage) => {
	const file = captureFixture();
	const path = blobFilePath(file.sha256);
	if (damage === "missing") unlinkSync(path);
	else writeFileSync(path, damage === "truncated" ? "x" : Buffer.alloc(file.size));
	const failed = command("create", fileName, archive);
	expect(failed.code).toBe(1);
	expect(failed.error).toContain(file.sha256);
	expect(existsSync(archive)).toBeFalse();
	writeFileSync(path, "screenshot bytes");
	expect(command("create", fileName, archive).code).toBe(0);
});

test("verify independently checks the snapshot after the source has gone offline", () => {
	const file = archiveFixture();
	unlinkSync(fileName);
	unlinkSync(blobFilePath(file.sha256));
	const before = readdirSync(archive, { recursive: true }).sort();

	const result = command("verify", archive);
	expect(result.error).toBe("");
	expect(result.code).toBe(0);
	expect(result.out).toContain("1 unique blob");
	expect(result.out).toContain("16 bytes");
	expect(readdirSync(archive, { recursive: true }).sort()).toEqual(before);
});

test("restore publishes an independent copy of the exact SQLite bytes and blobs into a fresh directory", () => {
	const file = archiveFixture();
	const result = command("restore", archive, restored);
	expect(result.error).toBe("");
	expect(result.code).toBe(0);
	expect(readdirSync(restored).sort()).toEqual(["blobs", "database.sqlite"]);
	expect(readFileSync(recovered).equals(readFileSync(snapshot))).toBeTrue();
	expect(readFileSync(blobFilePath(file.sha256, recovered), "utf8")).toBe("screenshot bytes");

	writeFileSync(recovered, "new database");
	writeFileSync(blobFilePath(file.sha256, recovered), "new bytes");
	expect(command("verify", archive).code).toBe(0);
	expect(readFileSync(blobFilePath(file.sha256), "utf8")).toBe("screenshot bytes");
});

test("a database checksum mismatch is reported before reading its tables or copying any blob", () => {
	const file = archiveFixture();
	appendFileSync(snapshot, "unrelated bytes");
	unlinkSync(blobFilePath(file.sha256, snapshot));
	expectRejectedArchive("database.sqlite");
});

test.each(["missing", "malformed", "wrong version", "omitted", "duplicate", "changed size", "extra path"])(
	"verify and restore reject an inconsistent manifest (%s) before looking for the blobs",
	(problem) => {
		const file = archiveFixture();
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (problem === "wrong version") manifest.version++;
		if (problem === "omitted") manifest.blobs = [];
		if (problem === "duplicate") manifest.blobs.push(file);
		if (problem === "changed size") manifest.blobs[0].size++;
		if (problem === "extra path") manifest.blobs[0].path = "../../outside";
		if (problem === "missing") unlinkSync(manifestPath);
		else writeFileSync(manifestPath, problem === "malformed" ? "{" : JSON.stringify(manifest));
		unlinkSync(blobFilePath(file.sha256, snapshot));
		expectRejectedArchive("manifest.json");
	},
);

test.each(["integrity_check", "foreign_key_check"])("SQLite %s must pass even if the damaged snapshot has the expected hash", (check) => {
	archiveFixture();
	const db = new Database(snapshot);
	try {
		db.exec(`
			PRAGMA foreign_keys = OFF;
			PRAGMA ignore_check_constraints = ON;
			CREATE TABLE evidence (artifact INTEGER REFERENCES artifacts(id), size INTEGER CHECK (size >= 0));
		`);
		if (check === "integrity_check") db.exec("INSERT INTO evidence VALUES (1, -5)");
		else db.exec("INSERT INTO evidence VALUES (99, 5)");
	} finally {
		db.close();
	}
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const changed = readFileSync(snapshot);
	manifest.database = { sha256: sha256Hex(changed), size: changed.length };
	writeFileSync(manifestPath, JSON.stringify(manifest));
	expectRejectedArchive(check);
});

test.each(["database.sqlite-wal", "database.sqlite-shm", "database.sqlite-journal", "notes.txt", "blobs/leftover.tmp", "blobs/ff/ff/extra"])(
	"unexpected archive content is never silently discarded (%s)",
	(name) => {
		archiveFixture();
		const path = join(archive, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "unexpected");
		expectRejectedArchive("Unexpected");
		expect(readFileSync(path, "utf8")).toBe("unexpected");
	},
);

function replaceWithLink(path: string) {
	const target = join(dirname(fileName), "elsewhere");
	renameSync(path, target);
	symlinkSync(target, path);
}

test.each(["database", "blob", "shard"])("create refuses source symlinks even when the %s target has matching bytes", (item) => {
	const file = captureFixture();
	const path = blobFilePath(file.sha256);
	replaceWithLink(item === "database" ? fileName : item === "blob" ? path : dirname(path));
	const failed = command("create", fileName, archive);
	expect(failed.code).toBe(1);
	expect(failed.error).toContain("regular file");
	expect(existsSync(archive)).toBeFalse();
});

test.each(["archive", "database", "manifest", "blob", "shard"])("verify and restore refuse a linked %s", (item) => {
	const file = archiveFixture();
	const path = blobFilePath(file.sha256, snapshot);
	const paths = { archive, database: snapshot, manifest: manifestPath, blob: path, shard: dirname(path) };
	replaceWithLink(paths[item as keyof typeof paths]);
	expectRejectedArchive("Unexpected");
});

test.each(["missing", "truncated", "same length"])("a damaged archive blob (%s) cannot be restored", (problem) => {
	const file = archiveFixture();
	const path = blobFilePath(file.sha256, snapshot);
	if (problem === "missing") unlinkSync(path);
	else writeFileSync(path, problem === "truncated" ? "x" : Buffer.alloc(file.size));
	expectRejectedArchive(file.sha256);
});

test.each(["empty directory", "existing data", "file", "dangling link"])("create and restore leave a pre-existing destination alone (%s)", (item) => {
	archiveFixture();
	if (item === "file") writeFileSync(restored, "keep me");
	else if (item === "dangling link") symlinkSync(join(restored, "missing"), restored);
	else {
		mkdirSync(restored);
		if (item === "existing data") writeFileSync(recovered, "keep me");
	}
	for (const result of [command("create", fileName, restored), command("restore", archive, restored)]) {
		expect(result.code).toBe(1);
		expect(result.error).toContain("EEXIST");
	}
	if (item === "file") expect(readFileSync(restored, "utf8")).toBe("keep me");
	if (item === "existing data") expect(readFileSync(recovered, "utf8")).toBe("keep me");
	if (item === "empty directory") expect(readdirSync(restored)).toEqual([]);
});

test("backup and restore refuse destinations inside their input trees, including via a symlinked parent", () => {
	archiveFixture();
	const alias = join(dirname(fileName), "alias");
	symlinkSync(blobDirectory(fileName)!, alias);
	for (const [action, source, tree] of [["create", fileName, alias], ["restore", archive, archive]] as const) {
		const path = join(tree, "nested");
		const result = command(action, source, path);
		expect(result.code).toBe(1);
		expect(result.error).toContain("outside");
		expect(existsSync(path)).toBeFalse();
	}
	expect(command("verify", archive).code).toBe(0);
});

test("the CLI rejects omitted, extra and implicit database arguments before writing anything", () => {
	archiveFixture();
	for (const args of [
		[], ["unsupported", archive], ["create", restored], ["restore", archive], ["verify"],
		["create", fileName, restored, "--force"], ["restore", archive, restored, "--force"], ["verify", archive, restored],
		["create", ":memory:", restored], ["create", "file::memory:?cache=shared", restored],
	]) {
		const result = command(...args);
		expect(result.code).toBe(2);
		expect(result.error).toContain("Usage");
		expect(existsSync(restored)).toBeFalse();
	}
});

test.each(["negative", "fractional", "unsafe", "conflicting"])("the snapshot rejects %s sizes recorded for a single blob", (problem) => {
	const file = captureFixture();
	const db = new Database(fileName);
	try {
		if (problem === "conflicting") db.run("INSERT INTO email_inputs VALUES (2, ?, ?)", [file.sha256, file.size + 1]);
		else db.run("UPDATE artifacts SET size = ?", [problem === "negative" ? -1 : problem === "fractional" ? 0.1 : 2 ** 54]);
	} finally {
		db.close();
	}
	const result = command("create", fileName, archive);
	expect(result.code).toBe(1);
	expect(result.error).toContain(problem === "conflicting" ? "Conflicting" : "Invalid");
	expect(result.error).toContain(file.sha256);
	expect(existsSync(archive)).toBeFalse();
});

test("an empty store can be recovered without a live blobs directory", async () => {
	await getDb();
	expect(existsSync(blobDirectory(fileName)!)).toBeFalse();
	expect(command("create", fileName, archive).code).toBe(0);
	expect(command("verify", archive).out).toContain("0 unique blobs");
	expect(command("restore", archive, restored).code).toBe(0);
	expect(readdirSync(blobDirectory(recovered)!)).toEqual([]);
});

test("uncommitted changes to the references are excluded along with their blob bytes", () => {
	const old = captureFixture();
	const replacement = writeBlob(Buffer.from("uncommitted replacement"));
	const db = new Database(fileName);
	try {
		db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
		db.run("UPDATE artifacts SET sha256 = ?, size = ?", [replacement.sha256, replacement.size]);
		expect(command("create", fileName, archive).code).toBe(0);
		db.exec("ROLLBACK");
	} finally {
		db.close();
	}
	expect(readFileSync(blobFilePath(old.sha256, snapshot), "utf8")).toBe("screenshot bytes");
	expect(existsSync(blobFilePath(replacement.sha256, snapshot))).toBeFalse();
});

test("a missing or unusable source is never created, initialized or repaired by the CLI", () => {
	expect(command("create", fileName, archive).code).toBe(1);
	expect(existsSync(fileName)).toBeFalse();
	writeFileSync(fileName, "invalid SQLite");
	expect(command("create", fileName, archive).code).toBe(1);
	expect(readFileSync(fileName, "utf8")).toBe("invalid SQLite");
	writeFileSync(fileName, "");
	expect(command("create", fileName, archive).code).toBe(1);
	expect(statSync(fileName).size).toBe(0);
	expect(existsSync(archive)).toBeFalse();
});

test("invalid blob references cannot select a path outside the blob store", () => {
	captureFixture();
	const db = new Database(fileName);
	try {
		db.run("UPDATE artifacts SET sha256 = ?", ["../../outside"]);
	} finally {
		db.close();
	}
	const result = command("create", fileName, archive);
	expect(result.code).toBe(1);
	expect(result.error).toContain("SHA-256");
	expect(existsSync(archive)).toBeFalse();
});

test("a missing destination parent cannot become a backup's own maintenance lock", () => {
	captureFixture();
	const lock = join(dirname(fileName), ".blob-maintenance.lock");
	const failure = command("create", fileName, join(lock, "nested"));
	expect(failure.code).toBe(1);
	expect(existsSync(lock)).toBeFalse();
	expect(command("create", fileName, archive).code).toBe(0);
});

test("verification and recovery work from read-only storage and leave it read-only", () => {
	const file = archiveFixture();
	const blob = blobFilePath(file.sha256, snapshot);
	for (const path of [snapshot, manifestPath, blob]) chmodSync(path, 0o400);
	chmodSync(archive, 0o500);
	try {
		expect(command("verify", archive).code).toBe(0);
		expect(command("restore", archive, restored).code).toBe(0);
		for (const path of [snapshot, manifestPath, blob]) expect(statSync(path).mode & 0o777).toBe(0o400);
		expect(statSync(recovered).mode & 0o777).toBe(0o600);
	} finally {
		chmodSync(archive, 0o700);
	}
});

test("createBackup waits out a brief exclusive SQLite lock instead of failing immediately with SQLITE_BUSY", async () => {
	const file = captureFixture();
	const locker = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`import { Database } from "bun:sqlite";
			const db = new Database(process.argv[1]);
			db.exec("BEGIN EXCLUSIVE");
			process.stdout.write("LOCKED\\n");
			await Bun.sleep(200);
			db.exec("COMMIT");
			db.close();`,
			fileName,
		],
		{
			env: { NODE_ENV: "test", DB_FILE_NAME: ":memory:" },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	try {
		const reader = locker.stdout.getReader();
		let output = "";
		while (!output.includes("LOCKED")) {
			const { value, done } = await reader.read();
			if (done) break;
			output += Buffer.from(value).toString("utf8");
		}
		reader.releaseLock();
		expect(output).toContain("LOCKED");

		const manifest = await createBackup(fileName, archive);
		expect(manifest.blobs).toEqual([file]);
		expect(await locker.exited).toBe(0);
		await expect(verifyBackup(archive)).resolves.toEqual(manifest);
	} finally {
		locker.kill();
	}
});

test("verifyBackup and restoreBackup reject WAL-mode archive databases cleanly without leaving partial WAL or SHM orphans", async () => {
	archiveFixture();
	const db = new Database(snapshot);
	try {
		db.exec("PRAGMA journal_mode = WAL");
	} finally {
		db.close();
	}
	const bytes = readFileSync(snapshot);
	expect(bytes[18]).toBe(2);
	expect(bytes[19]).toBe(2);
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	manifest.database = { sha256: sha256Hex(bytes), size: bytes.length };
	writeFileSync(manifestPath, JSON.stringify(manifest) + "\n");

	await expect(verifyBackup(archive)).rejects.toThrow(/WAL/i);
	await expect(restoreBackup(archive, restored)).rejects.toThrow(/WAL/i);
	expect(existsSync(restored)).toBeFalse();
	expect(readdirSync(archive).sort()).toEqual(["blobs", "database.sqlite", "manifest.json"]);
});
