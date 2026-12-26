import { and, desc, inArray, ne } from "drizzle-orm";

import { getDb } from "../../db";
import { mjpSubmissions, type MjpSubmission } from "./schema";

/** An unapproved preview is neither a filing nor a source of authority case references. */
export async function filingsByCampaign(campaignIds: readonly bigint[]): Promise<Map<bigint, MjpSubmission[]>> {
	if (!campaignIds.length) return new Map();
	const db = await getDb();
	const rows = db.select().from(mjpSubmissions)
		.where(and(inArray(mjpSubmissions.campaignId, [...campaignIds]), ne(mjpSubmissions.status, "prepared")))
		.orderBy(desc(mjpSubmissions.createdAt), desc(mjpSubmissions.id)).all();
	return Map.groupBy(rows, (row) => row.campaignId);
}

/** The transport may have accepted a message before the authority's outbox confirms delivery. */
export function confirmedMjpFiling(row: Pick<MjpSubmission, "status" | "remoteStatus">): boolean {
	return row.status === "sent" && (row.remoteStatus === "SENT" || row.remoteStatus === "MANUAL");
}
