/**
 * List the reports without a case (public API reports) that duplicate
 * another open report of the same site groups, which the API now refuses
 * (`openReportsOfGroups`), with the report that survives and why: the one
 * further along (active over stalled, its escalation running, more routes
 * delivered, more evidence, then the older one). With `--apply` cancel each
 * duplicate (`cancelDuplicateReport`): its pending routes are canceled, its
 * queued provider work dropped, and the survivor gets an event referencing
 * all of its correspondence. Nothing is sent and nothing is deleted.
 *
 * Provider messages a duplicate leaves unanswered are listed: the operator
 * answers them by hand, as nothing follows up a canceled report.
 *
 * `--apply` first copies the database (`VACUUM INTO`) next to it, or into
 * `--backup-dir <dir>`, and stops when that fails. Run inside the app
 * container:
 *   docker exec -i -w /app <container> bun scripts/merge_duplicate_reports.ts [--apply] [--backup-dir <dir>]
 */
import { basename, dirname, join } from "node:path";
import { sql } from "drizzle-orm";

import { cancelDuplicateReport, listDuplicateReports } from "../src/lib/abuse/persistence/report_duplicates";
import { reportHref } from "../src/lib/abuse/report_href";
import { getDb } from "../src/lib/db";
import { databaseFileName } from "../src/lib/db/file";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const backupDirIndex = args.indexOf("--backup-dir");
const backupDir = backupDirIndex >= 0 ? args[backupDirIndex + 1] : undefined;
if (backupDirIndex >= 0 && !backupDir) {
	console.error("Usage: bun scripts/merge_duplicate_reports.ts [--apply] [--backup-dir <dir>]");
	process.exit(2);
}

const duplicates = await listDuplicateReports();
for (const { duplicate, survivor, reason, openThreads } of duplicates) {
	console.log([
		duplicate.targets.join(", "),
		`cancel ${duplicate.reportId} (${duplicate.status}) ${reportHref(duplicate)}`,
		`keep ${survivor.reportId} (${survivor.status}) ${reportHref(survivor)}`,
		`why: ${reason}`,
	].join("\t"));
	for (const thread of openThreads) {
		console.log(`\topen thread on route ${thread.routeId}: ${thread.provider} (${thread.from ?? "unknown sender"}) wrote "${thread.subject ?? ""}" at ${thread.at.toISOString()}; answer it by hand`);
	}
}
if (!apply) {
	console.log(`${duplicates.length} duplicate report(s); dry run, nothing changed. Run again with --apply to cancel them.`);
	process.exit(0);
}
if (duplicates.length === 0) {
	console.log("0 duplicate report(s); nothing to cancel.");
	process.exit(0);
}

const database = databaseFileName();
const backup = join(backupDir ?? dirname(database), `${basename(database)}.before-merge-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);
(await getDb()).run(sql`VACUUM INTO ${backup}`);
console.log(`backup: ${backup}`);

let canceled = 0;
for (const duplicate of duplicates) {
	const result = await cancelDuplicateReport(duplicate);
	if (!result) {
		console.log(`skipped ${duplicate.duplicate.reportId}: it changed since it was listed`);
		continue;
	}
	canceled += 1;
	if (result.inFlightRoutes.length) console.log(`\t${duplicate.duplicate.reportId}: route(s) ${result.inFlightRoutes.join(", ")} in flight, left as they are; check them once settled`);
}
console.log(`${canceled} of ${duplicates.length} duplicate report(s) canceled.`);
