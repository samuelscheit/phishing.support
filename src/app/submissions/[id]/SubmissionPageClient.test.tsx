import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("public submission", () => {
	const render = useBrowserFixture(import.meta.dir, `
		import { SubmissionPageClient } from "./SubmissionPageClient";
		export default function Fixture() {
			const isEmail = location.pathname.startsWith("/email");
			const data = isEmail ? { kind: "email", email: {
				from: "example@example.test", subject: "Delivery update",
				linkedWebsites: [
					{ url: "https://shop.example/login", submissionId: "27", receiptId: "ABC" },
					{ url: "https://another.example/invoice", error: "Could not open this link" },
				],
			} } : { kind: "website", website: { url: location.pathname === "/long"
				? "https://" + "checkout".repeat(7) + "." + "receipt".repeat(8) + ".example/form/" + "a".repeat(200)
				: "https://shop.example/login" } };
			const submission = {
				id: "84", kind: data.kind, data,
				...(isEmail ? { linkedProtection: { protection: "partial" } } : {}),
				status: location.pathname === "/email" ? "reported" : location.pathname === "/review" ? "review" : location.pathname === "/unseen" ? "invalid" : "queued",
				createdAt: "2026-12-02T09:00:00Z", analysisRuns: [], reports: [],
				campaigns: [], artifacts: [], watchFollowUps: [], retries: { count: 0 },
			};
			const receipt = location.pathname === "/unseen" ? { id: "receipt-84", submissionId: 84n, requestedUrl: "https://shop.example/other" } : undefined;
			return <SubmissionPageClient id="84" initialSubmission={submission} locale="en" receipt={receipt} />;
		}
	`);

	test("a queued case already offers guidance and an optional, empty updates form", () => render(async (page) => {
		const notifications: string[] = [];
		await page.route("**/api/notifications", (route) => {
			notifications.push(route.request().method());
			return route.fulfill({ json: { ok: true } });
		});
		await page.getByRole("region", { name: "Case receipt" }).waitFor();
		expect(await page.getByText("No live visit recorded").isVisible()).toBe(true);
		const help = page.getByText("Already clicked? Get help", { exact: true });
		expect((await help.boundingBox())!.y).toBeLessThan(760);
		await help.tap();
		await page.getByRole("button", { name: "Downloaded a file" }).tap();
		expect(await page.getByRole("region", { name: "What to do now" }).innerText()).toContain("unopened");
		await page.getByText("Email updates for this case").tap();
		expect(await page.getByRole("textbox", { name: "Email address" }).inputValue()).toBe("");
		expect(notifications).toEqual([]);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	}), 15_000);

	test("review does not offer a reporter override or present a confirmed finding", () => render(async (page) => {
		const text = await page.locator("body").innerText();
		expect(text).toContain("Under review");
		expect(text).not.toContain("Phishing confirmed");
		expect(text).not.toContain("Analyze again");
	}, "/review"), 15_000);

	test("a long submitted address fits a narrow phone without hiding any part of the link", () => render(async (page) => {
		await page.setViewportSize({ width: 320, height: 680 });
		const receipt = page.getByRole("region", { name: "Case receipt" });
		expect(await receipt.innerText()).toContain("a".repeat(200));
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
	}, "/long"), 15_000);

	test("a previously benign page never reassures someone who submitted another path", () => render(async (page) => {
		const text = await page.locator("body").innerText();
		expect(text).toContain("This exact link hasn’t been checked");
		expect(text).not.toContain("No threat found");
		expect(text).not.toContain("Analyze again");
		expect(await page.getByRole("button", { name: "Check this exact link" }).isVisible()).toBe(true);
	}, "/unseen"), 15_000);

	test("an email distinguishes accepted links from missing handoffs and retries only the failed ones", () => render(async (page) => {
		const requests: string[] = [];
		await page.route("**/api/submissions/84/retry", (route) => {
			requests.push(route.request().method());
			return route.fulfill({ json: { ok: true, linksQueued: true, status: "reported" } });
		});
		await page.route("**/api/submissions/84", (route) => route.fulfill({ json: {
			id: "84", kind: "email", status: "reported", data: { kind: "email", email: {
				subject: "Delivery update", retryingLinks: true, linkedWebsites: [
					{ url: "https://shop.example/login", submissionId: "27", receiptId: "ABC" },
					{ url: "https://another.example/invoice", error: "Could not open this link" },
				],
			} }, analysisRuns: [], reports: [], campaigns: [], artifacts: [], watchFollowUps: [], retries: { count: 0 },
		} }));
		expect(await page.getByRole("region", { name: "Case receipt" }).innerText()).toContain("Partially protected");
		expect(await page.getByRole("link", { name: "Open case" }).count()).toBe(1);
		expect(await page.getByRole("link", { name: "Open case" }).getAttribute("href")).toBe("/submissions/27?receipt=ABC");
		expect(await page.locator("body").innerText()).toContain("Could not open this link");
		await page.getByRole("button", { name: "Retry failed links" }).tap();
		const queued = page.getByRole("button", { name: "Retrying failed links…" });
		await queued.waitFor();
		expect(await queued.isDisabled()).toBe(true);
		expect(requests).toEqual(["POST"]);
	}, "/email"), 15_000);
});
