import { createBackup, restoreBackup, verifyBackup } from "../src/lib/db/backup";
import { isDiskDatabase } from "../src/lib/db/file";

function run([action, ...args]: string[]) {
	if (args.some((arg) => !arg.trim() || arg.startsWith("-"))) return;
	const [source, destination] = args;
	if (action === "verify" && args.length === 1) return verifyBackup(source);
	if (args.length !== 2) return;
	if (action === "create" && isDiskDatabase(source)) return createBackup(source, destination);
	if (action === "restore") return restoreBackup(source, destination);
}

try {
	const result = await run(process.argv.slice(2));
	if (!result) {
		console.error("Usage: bun --no-env-file scripts/backup.ts create <db-file> <new-backup-dir> | verify <backup-dir> | restore <backup-dir> <new-restore-dir>");
		process.exitCode = 2;
	} else {
		const bytes = result.blobs.reduce((sum, file) => sum + file.size, 0);
		const count = result.blobs.length;
		console.log(`Verified SQLite (${result.database.size} bytes) and ${count} unique blob${count === 1 ? "" : "s"} (${bytes} bytes).`);
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
