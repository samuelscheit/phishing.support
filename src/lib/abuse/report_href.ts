type Id = bigint | string;

/**
 * The page of a report: the case page of the submission that made it, else
 * the report's own page (`/reports/<id>`), which reports without a case, such
 * as those made through the public API, have.
 */
export function reportHref(report: { reportId: Id; submissionId?: Id | null }): string {
	return report.submissionId ? `/submissions/${report.submissionId.toString()}` : `/reports/${report.reportId.toString()}`;
}
