import { expect, test } from "bun:test";

import { recordingSend } from "@/lib/abuse/host_move/report.fixtures";
import { retractSubmission } from "@/lib/abuse/retraction/retract";
import { CASE, providers, seedCase } from "@/lib/abuse/retraction/test_helpers";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { navigationHop } from "@/lib/website/test_helpers";
import { generateMetadata } from "./page";

useTemporaryDatabase();

const params = Promise.resolve({ id: CASE.toString() });

test("a receipt for a path does not inherit the verdict or share image of another visit on that host", async () => {
	await seedCase();
	const result = await generateMetadata({ params, searchParams: Promise.resolve({ receipt: "132" }) });
	expect(result).toMatchObject({
		title: "Website submission receipt", robots: { index: false, follow: false },
		openGraph: { images: ["/opengraph-image"] }, twitter: { images: ["/twitter-image"] },
	});
	expect(JSON.stringify(result)).not.toContain("trylevo.app");
});

test("withdrawing one site removes its search accusation without changing other reports in the case", async () => {
	await seedCase();
	const url = "https://trylevo.app/";
	await SubmissionsEntity.update(CASE, { data: { kind: "website", website: { url, routes: [{
		hops: [navigationHop(0, url)], siteAssessments: [{ hopIndex: 0, finding: "phishing" }],
	}] } } });
	const searchParams = Promise.resolve({});
	expect((await generateMetadata({ params, searchParams })).title).toContain("Confirmed phishing");
	await retractSubmission({ submissionId: CASE, sites: ["trylevo.app"], reason: "There was insufficient evidence.", notLegitimate: true },
		{ send: recordingSend().send, providerFor: providers().providerFor });
	expect(await generateMetadata({ params, searchParams })).toMatchObject({
		title: "trylevo.app – Some findings withdrawn", robots: { index: false, follow: false },
	});
});
