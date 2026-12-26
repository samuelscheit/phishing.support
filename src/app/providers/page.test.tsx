import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { AbuseRepository } from "@/lib/abuse/repository";
import { confirmedCase } from "@/lib/campaign/test_sites";
import { getDb } from "@/lib/db";
import { abuseReports } from "@/lib/db/schema";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { recordSiteCheck } from "@/lib/liveness/repository";
import { seedTrylevoReports } from "@/lib/submissions/trylevo_reports.fixtures";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { DAY_MS } from "@/lib/util/date_time";
import ProvidersPage from "./page";
import ProviderPage from "./[slug]/page";

useTemporaryDatabase();

test("the public methodology shows each denominator, missing checks, independent warnings and the outage rule", async () => {
	const start = Date.now() - 9 * DAY_MS;
	for (const id of [1n, 2n]) {
		const url = `https://protection-${id}.pages.dev/`;
		const [member] = await confirmedCase(id, { url });
		const reportId = member!.reportId;
		(await getDb()).update(abuseReports).set({ createdAt: new Date(start) }).where(eq(abuseReports.id, reportId)).run();
		const [target] = await AbuseRepository.listTargets(reportId);
		if (id === 1n) for (const days of [1, 7]) await recordSiteCheck({ reportId, targetId: target!.id }, {
			url, checkedAt: new Date(start + days * DAY_MS), state: "cdn_blocked", domainStatuses: [], resolvedAddresses: [],
		});
	}
	const html = renderToStaticMarkup(await ProvidersPage({ searchParams: Promise.resolve({}) }));
	const text = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
	expect(text).toContain("1 of 2");
	expect(text).toContain("50 %");
	expect(text).toContain("1 unknown");
	expect(text).toContain("1 site checked");
	expect(text).toContain("0 removed at last check");
	expect(text).toContain("CDN warning");
	expect(text).toContain("24–30");
	expect(text).toContain("168–192");
	expect(text).toContain("3 consecutive checks over at least 72 hours");
	expect(text).toContain("per 1,000");
	expect(text).toContain("website and email");
	expect(text).not.toContain("two checks in a row");
	expect(text).not.toContain("NaN");
});

test("the public leaderboard gives blocklists no removal score and describes layer matches without claiming who acted", async () => {
	await SubmissionsEntity.create({
		id: 1n, kind: "website", data: { kind: "website", website: { url: "https://trylevo.app/" } }, status: "reported", dedupeKey: "test",
	});
	await seedTrylevoReports(1n);
	const searchParams = Promise.resolve({});
	const list = renderToStaticMarkup(await ProvidersPage({ searchParams })).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
	expect(list).toContain("Matching layer");
	expect(list).toContain("cannot establish which provider acted");
	expect(list).not.toContain("by any means");
	const blocklist = renderToStaticMarkup(await ProviderPage({ params: Promise.resolve({ slug: "netcraft" }), searchParams }));
	expect(blocklist).not.toContain("Time to takedown");
	expect(blocklist).not.toContain("Site went down");
	expect(blocklist).not.toContain("taken down (");
});
