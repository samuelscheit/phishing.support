/**
 * List the reports without a case (public API reports) that duplicate
 * another open report of the same targets, which the API now refuses
 * (`openReportsOfTargets`), with the report that survives and why: the one
 * further along (active over stalled, its escalation running, more routes
 * delivered, more evidence, then the older one). With `--apply` cancel each
 * duplicate (`cancelDuplicateReport`). Nothing is sent and nothing is
 * deleted: the duplicate keeps its routes, mails and provider replies on its
 * page, and the survivor gets an event referencing all of that
 * correspondence.
 *
 * Without `--apply` it only lists (a dry run). Run inside the app container:
 *   docker exec -i -w /app <container> bun scripts/merge_duplicate_reports.ts [--apply]
 */
import { cancelDuplicateReport, listDuplicateReports } from "../src/lib/abuse/persistence/report_duplicates";
import { reportHref } from "../src/lib/abuse/report_href";

const apply = process.argv.includes("--apply");
const duplicates = await listDuplicateReports();
for (const { duplicate, survivor, reason } of duplicates) {
	console.log([
		duplicate.targets.join(", "),
		`cancel ${duplicate.reportId} (${duplicate.status}) ${reportHref({ reportId: duplicate.reportId })}`,
		`keep ${survivor.reportId} (${survivor.status}) ${reportHref({ reportId: survivor.reportId, submissionId: survivor.submissionId })}`,
		`why: ${reason}`,
	].join("\t"));
}
if (!apply) {
	console.log(`${duplicates.length} duplicate report(s); dry run, nothing changed. Run again with --apply to cancel them.`);
} else {
	let canceled = 0;
	for (const duplicate of duplicates) {
		if (await cancelDuplicateReport(duplicate)) canceled += 1;
		else console.log(`skipped ${duplicate.duplicate.reportId}: it changed since it was listed`);
	}
	console.log(`${canceled} of ${duplicates.length} duplicate report(s) canceled.`);
}
