import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("worker diagnostics", () => {
	const render = useBrowserFixture(import.meta.dir, `
		import { Health } from "./Health";
		const now = Date.parse("2026-12-26T14:00:00Z");
		export default function Fixture() {
			return <Health health={{
				state: "ready", readyAt: now - 60_000, now, at: now - 1_000,
				lanes: [
					{ lane: "visit", state: "paused", busy: 0, slots: 3, lastPollAt: now - 10_000, pause: { reason: "browser", until: now + 30_000 } },
					{ lane: "mail", state: "busy", busy: 1, slots: 2, lastPollAt: now, pause: { reason: "model", until: now + 60_000 },
						filter: { jobTypes: ["retry_email_links"] }, oldest: { id: 123456789012345678n, jobType: "retry_email_links", dueAt: now - 5_000, expiredLease: false } }
				],
				tasks: [{ name: "Notifications", status: "failed", error: "Unexpected error " + "x".repeat(300) }]
			}} />;
		}
	`);

	test("full and partial pauses remain legible on a phone and desktop and failed services are expanded", () => render(async (page) => {
		const lanes = page.getByRole("table", { name: "Queue lanes" });
		await lanes.waitFor();
		for (const width of [320, 1280]) {
			await page.setViewportSize({ width, height: 800 });
			const browser = lanes.getByRole("row", { name: /Website visits/ });
			expect(await browser.textContent()).toContain("Browser unavailable until 2026-12-26 14:00:30 UTC");
			const mail = lanes.getByRole("row", { name: /Email intake/ });
			expect(await mail.textContent()).toContain("Model jobs paused");
			expect(await mail.textContent()).toContain("#123456789012345678");
			expect(await page.getByText("Unexpected error", { exact: false }).isVisible()).toBeTrue();
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
			expect(await lanes.evaluate((element) => element.scrollWidth <= element.parentElement!.clientWidth)).toBeTrue();
		}
	}), 12_000);
});
