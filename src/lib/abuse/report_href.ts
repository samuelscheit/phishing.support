type Id = bigint | string;

/** A report row (`id`) or a view of one (`reportId`), with the submission that made it, if any. */
type ReportRef = ({ id: Id } | { reportId: Id }) & { submissionId?: Id | null };

/**
 * The page of a report: the case page of the submission that made it, else
 * the report's own page (`/reports/<id>`), which reports without a case, such
 * as those made through the public API, have.
 */
export function reportHref(report: ReportRef): string {
	if (report.submissionId) return `/submissions/${report.submissionId.toString()}`;
	return `/reports/${("id" in report ? report.id : report.reportId).toString()}`;
}
