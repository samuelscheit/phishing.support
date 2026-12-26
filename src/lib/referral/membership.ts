import { and, eq, ne } from "drizzle-orm";
import { abuseReports } from "../abuse/schema";
import { memberKey } from "../campaign/members";
import { campaignMembers } from "../campaign/schema";
import type { DbExecutor } from "../db";
import { submissions } from "../db/schema";

/** Every observation relied on must still belong to this campaign. Later additions are harmless. */
export function stillInCampaign(db: DbExecutor, campaignId: bigint, keys: readonly string[]): boolean {
	if (!keys.length) return false;
	const members = db.select({ submissionId: campaignMembers.submissionId, reportId: campaignMembers.reportId })
		.from(campaignMembers)
		.innerJoin(submissions, and(eq(submissions.id, campaignMembers.submissionId), ne(submissions.status, "retracted")))
		.innerJoin(abuseReports, and(eq(abuseReports.id, campaignMembers.reportId), ne(abuseReports.status, "canceled")))
		.where(eq(campaignMembers.campaignId, campaignId)).all();
	const current = new Set(members.map(memberKey));
	return keys.every((key) => current.has(key));
}
