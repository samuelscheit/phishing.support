import { expect, test } from "bun:test";
import { parse } from "node-html-parser";
import { renderToStaticMarkup } from "react-dom/server";
import type { PublicCampaignSite } from "@/lib/campaign/public_view";
import { SiteTable } from "./SiteTable";

test("the campaign table exposes both the earlier removal and later check to touch and keyboard readers", () => {
	const site: PublicCampaignSite = {
		key: "1:2", submissionId: "1", host: "case.example.org", url: "https://case.example.org/",
		firstSeenAt: "2026-03-01T10:00:00Z", firstDownAt: "2026-03-02T11:00:00Z",
		latestCheck: { state: "online", checkedAt: "2026-03-05T13:00:00Z" },
		takedown: "responding", blankCapture: false, steps: [], asks: [], sent: [], reports: [], evidence: [],
	};
	for (const [locale, first, last] of [["en", "First removal", "Last check"], ["de", "Erste Abschaltung", "Letzte Prüfung"]] as const) {
		const view = parse(renderToStaticMarkup(<SiteTable sites={[site]} selected={site} onSelect={() => {}} locale={locale} />));
		expect(view.querySelectorAll("tbody time").map((stamp) => stamp.getAttribute("datetime"))).toEqual([site.firstDownAt, site.latestCheck!.checkedAt]);
		expect(view.textContent).toContain(first);
		expect(view.textContent).toContain(last);
	}
});
