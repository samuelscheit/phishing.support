import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { SubmissionTakedownCard } from "@/app/submissions/[id]/_components/StatusPanels";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { getDb } from "@/lib/db";
import { abuseReports } from "@/lib/abuse/schema";
import { AbuseRepository } from "@/lib/abuse/repository";
import { REPORT_RETRACTED_EVENT } from "@/lib/abuse/retraction/events";
import { confirmedCase } from "@/lib/campaign/test_sites";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { recordSiteCheck } from "@/lib/liveness/repository";
import type { SiteCheckState } from "@/lib/liveness/schema";
import { getReportsForSubmission } from "@/lib/submissions/abuse_details";
import { seedTrylevoReports, trylevoAt } from "@/lib/submissions/trylevo_reports.fixtures";
import { SubmissionReports } from "./ReportsTab";

useTemporaryDatabase();

test("a canceled duplicate is never labeled a false positive without a withdrawal event", async () => {
	const [site] = await confirmedCase(5n, { url: "https://merged.example.org/" });
	const reportId = site!.reportId;
	(await getDb()).update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, reportId)).run();
	const panel = async () => renderToStaticMarkup(<SubmissionReports reports={await getReportsForSubmission(5n)} />);
	expect(await panel()).toContain("Report canceled");
	expect(await panel()).not.toContain("false positive");
	await AbuseRepository.appendEvent({ reportId, eventType: REPORT_RETRACTED_EVENT, data: { reason: "Synthetic correction" } });
	expect(await panel()).toContain("Withdrawn as a false positive");
});

test("the reports tab and progress card distinguish the claim, observed warning, first removal and latest response", async () => {
	const url = "https://trylevo.app/";
	await SubmissionsEntity.create({ id: 1n, kind: "website", data: { kind: "website", website: { url } }, dedupeKey: "fixture", status: "reported" });
	const { site } = await seedTrylevoReports(1n);
	const observe = (state: SiteCheckState, time: string) => recordSiteCheck(site, {
		url, state, checkedAt: trylevoAt(time), domainStatuses: [], resolvedAddresses: [],
	});
	const panels = async () => {
		const reports = (await getReportsForSubmission(1n)).filter((report) => report.primary);
		return [
			<SubmissionReports key="reports" reports={reports} />,
			<SubmissionTakedownCard key="card" reports={reports} reportCount={1} joinedCases={[]} onShowReports={() => {}} />,
		].map((element) => renderToStaticMarkup(element).replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
	};
	for (const panel of await panels()) expect(panel).toContain("awaiting verification");
	await observe("cdn_blocked", "20:00:00");
	for (const panel of await panels()) {
		expect(panel).toContain("CDN warning visible");
		expect(panel).not.toContain("Taken down");
	}
	await observe("host_suspended", "21:00:00");
	await observe("online", "22:00:00");
	for (const panel of await panels()) {
		expect(panel).toContain("Site responded");
		expect(panel).toContain("First removal");
		expect(panel).toContain("21:00");
		expect(panel).toContain("22:00");
		expect(panel).not.toContain("Harmful content confirmed again");
	}
});
