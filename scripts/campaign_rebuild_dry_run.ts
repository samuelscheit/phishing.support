/**
 * Show what rebuilding every campaign with the current rules would change,
 * without changing anything (`runRebuildDryRun`): a copy of the database is
 * linked again; blobs are read, never written, from the app database's blob
 * directory. Exits 1 when any site failed to link (the result is then
 * incomplete), 2 for unusable input.
 *
 * Network: Tranco's top list and jsDelivr for kit hashes not checked before
 * (both read-only). Run inside the app container:
 *   docker exec -i -w /app <container> bun scripts/campaign_rebuild_dry_run.ts [database file, default $DB_FILE_NAME] [--blobs <dir>, default blobs/ next to $DB_FILE_NAME] [--json]
 */
import { defaultBlobDirectory, runRebuildDryRun } from "../src/lib/campaign/rebuild_dry_run";

const args = process.argv.slice(2);
const option = (name: string) => {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
};
const blobsArgument = option("--blobs");
const source = args.find((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--blobs") ?? process.env.DB_FILE_NAME;
if (!source) {
	console.error("Usage: bun scripts/campaign_rebuild_dry_run.ts [database file, default $DB_FILE_NAME] [--blobs <dir>] [--json]");
	process.exit(2);
}
process.exit(await runRebuildDryRun({ source, blobs: blobsArgument ?? defaultBlobDirectory(source), json: args.includes("--json") }));
