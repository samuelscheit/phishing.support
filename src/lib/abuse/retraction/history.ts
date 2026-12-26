import { eq, inArray, sql } from "drizzle-orm";

import type { DbExecutor } from "../../db";
import { abuseEvents, abuseReports } from "../schema";
import { CASE_LEFT_REPORT_EVENT, REPORT_RETRACTED_EVENT } from "./events";

/** When a case leaves a report, the correction belongs to the departing case. */
export function correctionHistory(db: DbExecutor) {
	return db.select({
		id: abuseEvents.id,
		data: abuseEvents.data,
		submissionId: sql<string>`case when ${abuseEvents.eventType} = ${CASE_LEFT_REPORT_EVENT}
			then json_extract(${abuseEvents.data}, '$.submissionId') else cast(${abuseReports.submissionId} as text) end`.as("case_id"),
	}).from(abuseEvents)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseEvents.reportId))
		.where(inArray(abuseEvents.eventType, [REPORT_RETRACTED_EVENT, CASE_LEFT_REPORT_EVENT]))
		.as("correction_history");
}
