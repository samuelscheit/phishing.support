import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("the takedown status of a case", () => {
	/** Case 393547719228002371: tryalcove.net moved hosts after the report, which other cases joined; here also a rotating link with new destinations. */
	const render = useBrowserFixture(import.meta.dir, `
		import { SubmissionReports } from "./ReportsTab";
		const cases = Array.from({ length: 12 }, (_, index) => String(394229433180884992n + BigInt(index)));
		const report = {
			id: "1", submissionId: "393547719228002371", primary: true, subject: "site", target: "tryalcove.net", joinedCases: cases,
			description: "Malware", allegationCategory: "malware", status: "reported", createdAt: "2026-12-22T00:00:00Z", updatedAt: "2026-12-22T00:00:00Z",
			routes: [], artifacts: [], siteEscalation: [], viewedAt: "2026-12-31T00:00:00Z",
			hostMoves: [{ at: "2026-12-28T00:00:00Z", content: "served", from: { name: "Sollutium-NL" }, to: { name: "SERVER-MANIA", asn: 55286 } }],
			latestCheck: { state: "online", checkedAt: "2026-12-30T21:04:00Z" },
		};
		const watchFollowUps = Array.from({ length: 5 }, (_, index) => ({ id: String(index + 10), destinationHost: "a-rather-long-destination-" + index + ".example" }));
		export default function Fixture() {
			return <div className="mx-auto max-w-4xl p-4"><SubmissionReports reports={[report]} caseId="393547719228002371" watchFollowUps={watchFollowUps} /></div>;
		}
	`);

	for (const width of [320, 640, 768, 1280]) {
		test(`keeps its headline readable and every covered case in view at ${width} px`, () => render(async (page) => {
			await page.setViewportSize({ width, height: 900 });
			const headline = page.getByRole("heading", { name: /Moved to SERVER-MANIA/ });
			const card = (await headline.locator("xpath=ancestor::div[contains(@class, 'overflow-hidden')][1]").boundingBox())!;
			const title = (await headline.boundingBox())!;
			expect(title.width).toBeGreaterThan(card.width * 0.4);
			expect(title.height).toBeLessThan(120);
			// The card clips what overflows it: nothing may reach past its edge.
			const links = page.getByRole("link", { name: /^case \d+$|destination/ });
			expect(await links.count()).toBe(17);
			for (const box of await links.evaluateAll((all) => all.map((link) => link.getBoundingClientRect().toJSON() as DOMRect))) {
				expect(box.left).toBeGreaterThanOrEqual(card.x);
				expect(box.right).toBeLessThanOrEqual(card.x + card.width);
			}
			const check = (await page.getByText("Last check").boundingBox())!;
			expect(check.x + check.width).toBeLessThanOrEqual(card.x + card.width);
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		}), 20_000);
	}
});
