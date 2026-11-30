import { SubmissionsEntity } from "../../db/entities/submissions";
import { caseSiteGroup } from "../../website/visit_queue/site_group";
import { listSiteGroupReports } from "../persistence/reports";

/**
 * The retracted case that reported a site of `url`'s site group, with the
 * operator's reason: that group is the legitimate owner's, and no case
 * reports a site of it again, whoever submits it, from whatever link, and
 * however it is visited. Undefined when no retracted case reported the group.
 */
export async function retractedSiteGroup(url: string): Promise<{ submissionId: bigint; siteGroup: string; reason: string } | undefined> {
	const siteGroup = caseSiteGroup(url);
	if (!siteGroup) return undefined;
	for (const report of await listSiteGroupReports(siteGroup)) {
		if (report.status !== "canceled" || report.submissionId === null) continue;
		const owner = await SubmissionsEntity.get(report.submissionId);
		if (owner?.status === "retracted") return { submissionId: owner.id, siteGroup, reason: owner.verdictOverride?.reason ?? "" };
	}
	return undefined;
}
