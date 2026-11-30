/**
 * List the reports without a case (public API reports) that duplicate an
 * older open report of the same targets, which the API now refuses
 * (`openReportsOfTargets`), and with `--apply` cancel each duplicate in
 * favor of the report that stays (`cancelDuplicateReport`). Nothing is sent
 * and nothing is deleted: the duplicate keeps its routes, mails and provider
 * replies on its page, and both reports name each other in an event.
 *
 * Without `--apply` it only lists (a dry run). Run inside the app container:
 *   docker exec -i -w /app <container> bun scripts/merge_duplicate_reports.ts [--apply]
 */
import { cancelDuplicateReport, listDuplicateReports } from "../src/lib/abuse/persistence/report_duplicates";
import { reportHref } from "../src/lib/abuse/report_href";

const apply = process.argv.includes("--apply");
const duplicates = await listDuplicateReports();
for (const { duplicate, kept } of duplicates) {
	console.log([
		duplicate.targets.join(", "),
		`duplicate ${duplicate.reportId} (${duplicate.status}, ${duplicate.createdAt.toISOString()}) ${reportHref({ reportId: duplicate.reportId })}`,
		`keeps ${kept.reportId} (${kept.status}, ${kept.createdAt.toISOString()}) ${reportHref(kept)}`,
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
