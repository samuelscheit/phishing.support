import type { CreatedAbuseReport } from "../../abuse/repository";
import type { WebsiteCollection } from "../../db/schema";
import { websiteSite } from "../info/site";
import type { ReportableWebsiteFinding } from "../types";

export type JoinedWebsiteReport = { reportId: bigint; submissionId: bigint; pageUrl: string };

/** A captured site that joined its existing report, during analysis or on release from review. */
export function joinedCollection(joined: JoinedWebsiteReport): WebsiteCollection {
	return {
		reason: "redirector_joined",
		destinationUrl: joined.pageUrl,
		destinationSite: websiteSite(joined.pageUrl),
		reportId: joined.reportId.toString(),
		intoSubmissionId: joined.submissionId.toString(),
		at: new Date().toISOString(),
		visited: true,
	};
}

/** What the case says about one confirmed site: its report collecting evidence, or the open report of another case it joined. */
export function reportOutcome(finding: ReportableWebsiteFinding, pageUrl: string, reportUrls: readonly string[], created: CreatedAbuseReport): string {
	const label = finding.finding === "malware" ? "Malware distribution" : "Phishing";
	const site = websiteSite(pageUrl);
	if (created.joined) return `${label} confirmed at ${pageUrl}; ${site} is already being reported in case ${created.joined.submissionId.toString()}, whose report now names this case too.`;
	const leading = reportUrls.length - 1;
	return leading === 0
		? `${label} confirmed at ${pageUrl}; its evidence is being collected before the report is sent.`
		: `${label} confirmed at ${pageUrl}; evidence for it and the ${leading} URL${leading === 1 ? "" : "s"} on ${site} that lead${leading === 1 ? "s" : ""} to it is being collected before the report is sent.`;
}
