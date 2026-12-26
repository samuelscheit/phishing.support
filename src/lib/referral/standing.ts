import { and, eq, ne } from "drizzle-orm";

import { OperatorActionError } from "../abuse/approval/operator_error";
import { abuseReports, type AbuseProviderRoute } from "../abuse/schema";
import { assertFilingSelection } from "./filing";
import { authorityIdOf } from "./routes";
import { stillInCampaign } from "./membership";
import type { DbExecutor } from "../db";

type ReferralRoute = Pick<AbuseProviderRoute, "id" | "resolutionSnapshot" | "providerRegistryKey" | "reportId">;

export function assertReferralStanding(db: DbExecutor, route: ReferralRoute): void {
	if (!route.resolutionSnapshot?.referralMailKind) return;
	const report = db.select({ campaignId: abuseReports.campaignId }).from(abuseReports)
		.where(and(eq(abuseReports.id, route.reportId), ne(abuseReports.status, "canceled"))).get();
	// The message can be about a subset, while its attachments include the whole campaign.
	if (!report?.campaignId) throw new OperatorActionError("This referral is no longer available.");
	const { referralMailKind: kind, filingSites: sites } = route.resolutionSnapshot;
	if (kind === "complaint" || kind === "supplement") {
		const authorityId = authorityIdOf(route);
		if (!authorityId || !Array.isArray(sites) || sites.some((site) => !Array.isArray(site?.memberKeys))) {
			throw new OperatorActionError("The reviewed site selection is unavailable. Prepare a new filing.");
		}
		const parentFiling = typeof route.resolutionSnapshot.parentFiling === "string" ? route.resolutionSnapshot.parentFiling : undefined;
		const caseReferenceSource = route.resolutionSnapshot.caseReferenceSource === "inherited" || route.resolutionSnapshot.caseReferenceSource === "override"
			? route.resolutionSnapshot.caseReferenceSource : undefined;
		const inheritedCaseReference = typeof route.resolutionSnapshot.inheritedCaseReference === "string"
			? route.resolutionSnapshot.inheritedCaseReference : null;
		assertFilingSelection(db, {
			campaignId: report.campaignId,
			authorityId,
			kind,
			sites,
			parentFiling,
			...(caseReferenceSource ? { caseReference: inheritedCaseReference, caseReferenceSource } : {}),
		}, { channel: "email", id: route.id });
		return;
	}
	const keys = route.resolutionSnapshot.memberKeys;
	if (!Array.isArray(keys) || !stillInCampaign(db, report.campaignId, keys)) {
		throw new OperatorActionError("A site in this filing was withdrawn or moved. Prepare and review a new filing.");
	}
}
