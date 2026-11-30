import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SOURCE = join(import.meta.dir, "..", "..");
const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Run TypeScript in a process of its own (the dry run points its process's database at a copy), from the repository root as the app runs. */
function run(directory: string, name: string, code: string, env: Record<string, string> = {}) {
	const file = join(directory, name);
	writeFileSync(file, code);
	const result = Bun.spawnSync(["bun", file], { cwd: join(SOURCE, ".."), env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
	return { exitCode: result.exitCode, output: `${result.stdout.toString()}${result.stderr.toString()}` };
}

const files = (directory: string): string[] => readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();

/**
 * An app database with its blob store beside it: two confirmed sites whose
 * only tie is the IBAN their captured pages (blobs) name, not yet grouped.
 */
function appDatabase() {
	const directory = mkdtempSync(join(tmpdir(), "rebuild-dry-run-test-"));
	directories.push(directory);
	const database = join(directory, "data", "app.sqlite");
	const seeded = run(directory, "seed.ts", `
		import { ArtifactsEntity } from ${JSON.stringify(join(SOURCE, "lib/db/entities/artifacts"))};
		import { confirmedCase } from ${JSON.stringify(join(SOURCE, "lib/campaign/test_sites"))};
		import { kitCapture } from ${JSON.stringify(join(SOURCE, "lib/website/test_mhtml"))};
		for (const [id, host] of [[1n, "iban-one-test.com"], [2n, "iban-two-test.net"]] as const) {
			await confirmedCase(id, { url: "https://" + host + "/", routes: [{ hops: [] }] });
			const buffer = kitCapture(host, "part-" + id, { body: "<p>Bitte überweisen Sie an DE89 3704 0044 0532 0130 00</p>" + "x".repeat(3000) });
			await ArtifactsEntity.saveBuffer({ submissionId: id, name: "website.mhtml", kind: "website_capture", mimeType: "multipart/related", buffer });
		}
	`, { DB_FILE_NAME: database });
	expect(seeded).toMatchObject({ exitCode: 0 });
	return { directory, database, blobs: join(directory, "data", "blobs") };
}

/** The dry run as the script runs it, with Tranco, jsDelivr and urlscan answered offline. */
const dryRun = (app: ReturnType<typeof appDatabase>, source: string) => run(app.directory, "dry_run.ts", `
	import { defaultBlobDirectory, runRebuildDryRun } from ${JSON.stringify(join(SOURCE, "lib/campaign/rebuild_dry_run"))};
	process.exit(await runRebuildDryRun({
		source: ${JSON.stringify(source)},
		blobs: defaultBlobDirectory(${JSON.stringify(source)}),
		dependencies: { libraryFor: async () => undefined, isPlatformHost: async () => false, loadPopularDomains: async () => new Set() },
	}));
`, { DB_FILE_NAME: app.database });

describe("the rebuild dry run", () => {
	test("reads the app database's blobs, also when judging a copy of it elsewhere, and changes neither", async () => {
		const app = appDatabase();
		const blobsBefore = files(app.blobs);
		expect(blobsBefore.length).toBeGreaterThan(0);
		const modified = statSync(app.database).mtimeMs;

		const result = dryRun(app, app.database);
		expect(result.output).toContain("2 confirmed sites linked again; campaigns with two or more sites: 0 before, 1 after.");
		expect(result.output).not.toContain("INCOMPLETE");
		expect(result.exitCode).toBe(0);

		// A copy of the database outside its data directory: the blobs still come from the app's (DB_FILE_NAME).
		const copy = join(app.directory, "elsewhere.sqlite");
		run(app.directory, "copy.ts", `import { Database } from "bun:sqlite"; new Database(${JSON.stringify(app.database)}, { readonly: true }).run("VACUUM INTO '${copy}'");`);
		const fromCopy = dryRun(app, copy);
		expect(fromCopy.output).toContain("0 before, 1 after.");
		expect(fromCopy.exitCode).toBe(0);

		expect(files(app.blobs)).toEqual(blobsBefore);
		expect(statSync(app.database).mtimeMs).toBe(modified);
	});

	test("a site that fails to link makes the result incomplete: said first, every failure listed, exit 1", async () => {
		const app = appDatabase();
		for (const file of files(app.blobs)) rmSync(file);
		const result = dryRun(app, app.database);
		expect(result.exitCode).toBe(1);
		const lines = result.output.trim().split("\n");
		expect(lines[0]).toBe("INCOMPLETE: 2 of 2 sites failed to link, so what follows is not what a rebuild would do. Failures are listed at the end.");
		expect(result.output).toContain("2 sites failed to link:");
		expect(lines.filter((line) => /^ {2}iban-(one|two)-test\.\w+ \(.+\): Blob [0-9a-f]{64} is missing/.test(line))).toHaveLength(2);
	});

	test("refuses a database or blob directory that does not exist", async () => {
		const app = appDatabase();
		expect(dryRun(app, join(app.directory, "missing.sqlite"))).toMatchObject({ exitCode: 2 });
		rmSync(app.blobs, { recursive: true });
		const result = dryRun(app, app.database);
		expect(result.exitCode).toBe(2);
		expect(result.output).toContain("does not exist");
	});
});
