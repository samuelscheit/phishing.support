import { describe, expect, test } from "bun:test";

import { GET } from "@/app/api/submissions/[id]/route";
import { findingLabel, routeHasFinding } from "@/app/submissions/[id]/_components/helpers";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import type { Submission, WebsiteSubmissionData } from "@/lib/db/schema";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { getSubmissionDetails } from "./details";
import { presentedCase } from "./retraction";

useTemporaryDatabase();

const verdictOverride = { verdict: "benign" as const, reason: "dialogpay.net is the real DialogPay's.", at: "2026-12-01T09:00:00.000Z" };
const website: WebsiteSubmissionData = {
	url: "https://dialogpay.net/register",
	routes: [
		{
			hops: [{ index: 0, url: "https://dialogpay.net/register", hostname: "dialogpay.net", status: 200, contentCaptured: true }],
			analyzedHopIndex: 0,
			siteAssessments: [{ hopIndex: 0, judgedHopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to DialogPay" }],
		},
		{
			hops: [{ index: 0, url: "https://cdn.example/", hostname: "cdn.example", status: 200, contentCaptured: true }],
			siteAssessments: [{ hopIndex: 0, judgedHopIndex: 0, finding: "insufficient_evidence" }],
			funnel: { extraction: {} as never, verdict: { finding: "deceptive_funnel" } as never },
		},
	],
};
const stored = (status: Submission["status"]) => ({ status, verdictOverride: status === "retracted" ? verdictOverride : null, info: "Phishing confirmed at https://dialogpay.net/register; reported to its providers.", data: { kind: "website" as const, website } });

describe("a retracted case as it is shown", () => {
	test("carries the operator's verdict on every site and funnel, keeps the analysis' beside it, and says why in place of the finding", () => {
		const shown = presentedCase(stored("retracted"));
		expect(shown.info).toStartWith(`On 2026-12-01T09:00:00.000Z we found that this case was reported in error. ${verdictOverride.reason}`);
		const routes = shown.data.kind === "website" ? shown.data.website.routes! : [];
		expect(routes[0]!.siteAssessments![0]).toMatchObject({ finding: "benign", retractedFinding: "phishing", evidenceQuote: "Sign in to DialogPay" });
		expect(routes[1]!.siteAssessments![0]).toEqual({ hopIndex: 0, judgedHopIndex: 0, finding: "insufficient_evidence" });
		expect(routes[1]!.funnel!.verdict).toEqual({ finding: "not_deceptive" });
		// No red dot on a route, and a neutral label in the navigation.
		expect(routes.map(routeHasFinding)).toEqual([false, false]);
		expect(findingLabel(routes[0]!.siteAssessments![0])).toBe("Retracted: legitimate site");
		// The stored case is left as the analysis wrote it.
		expect(website.routes![0]!.siteAssessments![0]!.finding).toBe("phishing");
	});

	test("a case not retracted is shown as it is", () => {
		const reported = stored("reported");
		expect(presentedCase(reported)).toBe(reported);
		expect(presentedCase({ ...stored("reported"), verdictOverride })).toEqual({ ...stored("reported"), verdictOverride });
		expect(routeHasFinding(website.routes![0]!)).toBeTrue();
	});

	test("the case API returns the operator's verdict, not the analysis'", async () => {
		await SubmissionsEntity.create({ id: 5n, kind: "website", data: { kind: "website", website }, dedupeKey: "website-dialogpay.net", status: "reported", info: stored("reported").info });
		await SubmissionsEntity.update(5n, { status: "retracted", verdictOverride });
		const details = (await getSubmissionDetails("5"))!;
		expect(details.info).toContain(verdictOverride.reason);
		expect(details.info).not.toContain("Phishing confirmed");
		const response = await GET(new Request("http://localhost/api/submissions/5"), { params: Promise.resolve({ id: "5" }) });
		const body = JSON.parse(await response.text(), (_key, value) => value) as { info: string; data: { website: WebsiteSubmissionData } };
		expect(body.info).toBe(details.info!);
		expect(body.data.website.routes![0]!.siteAssessments![0]).toMatchObject({ finding: "benign", retractedFinding: "phishing" });
	});
});
