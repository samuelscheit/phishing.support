import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("public reporting form in Chromium", () => {
	const form = useBrowserFixture(import.meta.dir, `
		import { SubmissionForm } from "./SubmissionForm";
		export default function Fixture() { return <SubmissionForm />; }
	`);

	test("navigating backwards with Shift+Tab cannot request an extra visit", () => form(async (page) => {
		const submit = page.getByRole("button", { name: "Report Website", exact: true });
		await submit.focus();
		await page.keyboard.press("Shift+Tab");
		expect(await submit.isVisible()).toBe(true);
		expect(await page.getByRole("button", { name: /again/ }).count()).toBe(0);
	}));

	test("before submitting, people can see what becomes public and what gets reported automatically", () => form(async (page) => {
		for (const name of ["Website URL", "Phishing Email"]) {
			await page.getByRole("tab", { name }).tap();
			const disclosure = await page.getByRole("tabpanel", { name }).getByRole("paragraph").filter({ hasText: /public case/i }).innerText();
			expect(disclosure).toMatch(/automatically report/i);
			expect(disclosure).toMatch(name === "Website URL" ? /link/i : /email/i);
		}
	}));

	test("the selected visit mode is still visible when options close or the reporter switches tabs", () => form(async (page) => {
		const options = page.getByText("Visit options", { exact: true });
		await options.tap();
		await page.getByRole("checkbox", { name: /Check this exact link/ }).check();
		await options.tap();
		expect(await page.getByText("Exact link check", { exact: true }).isVisible()).toBe(true);
		await options.tap();
		await page.getByRole("checkbox", { name: /Check this exact link/ }).uncheck();
		await page.getByLabel("Saved page", { exact: true }).setInputFiles({ name: "saved.mhtml", mimeType: "multipart/related", buffer: Buffer.from("snapshot") });
		await page.getByRole("tab", { name: "Phishing Email" }).tap();
		await page.getByRole("tab", { name: "Website URL" }).tap();
		expect(await page.getByText("saved.mhtml", { exact: true }).isVisible()).toBe(true);
		await options.tap();
		await page.getByRole("button", { name: "Remove saved page" }).tap();
		expect(await page.getByRole("checkbox", { name: /Check this exact link/ }).isEnabled()).toBe(true);
	}), 15_000);

	test("email attachments can be chosen from the keyboard with an announced outcome per item", () => form(async (page) => {
		await page.getByRole("tab", { name: "Website URL" }).press("ArrowRight");
		const picker = page.locator('input[type="file"]');
		await picker.waitFor({ state: "attached" });
		// The arrow key moves the focus in a timer of its own: a Tab before that starts from the wrong place.
		await page.locator('[role="tab"][data-state="active"]:focus').filter({ hasText: "Phishing Email" }).waitFor();
		// How many stops lie before it depends on the fonts: Chromium makes an area whose text overflows a stop of its own.
		const focused = () => picker.evaluate((input) => document.activeElement === input);
		const inForm = () => page.evaluate(() => document.activeElement !== document.body);
		while (!await focused() && await inForm()) await page.keyboard.press("Tab");
		expect(await focused()).toBe(true);
		const [clicked] = await Promise.all([page.waitForEvent("filechooser", { timeout: 5_000 }), picker.press("Enter")]);
		const message = { name: "inbox.eml", mimeType: "message/rfc822", buffer: Buffer.from("Subject: Email example") };
		await clicked.setFiles([message, { ...message, name: "bad.txt", mimeType: "text/plain" }]);
		expect(await page.getByRole("status").innerText()).toContain("bad.txt");
		expect(await page.getByRole("button", { name: "Report Email", exact: true }).isEnabled()).toBe(true);
	}), 15_000);

	test("different emails with the same filename, timestamp and size survive upload and only failures retry", () => form(async (page) => {
		const received: string[] = [];
		await page.route("**/api/submissions/email", (route) => {
			const body = route.request().postDataBuffer()!.toString();
			const subject = body.includes("Subject: B") ? "B" : "A";
			received.push(subject);
			if (subject === "B" && received.filter((s) => s === "B").length === 1) return route.fulfill({ json: { error: "Please retry" }, status: 503 });
			return route.fulfill({ json: { stream_id: subject === "A" ? "101" : "102" } });
		});
		await page.getByRole("tab", { name: "Phishing Email" }).tap();
		await page.locator('input[type="file"]').evaluate((input) => {
			const transfer = new DataTransfer();
			for (const subject of ["A", "B"]) transfer.items.add(new File(["Subject: " + subject], "inbox.eml", { lastModified: 1, type: "message/rfc822" }));
			(input as HTMLInputElement).files = transfer.files;
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(await page.getByRole("status").innerText()).toContain("2 ready");
		await page.getByRole("button", { name: "Report 2 Emails" }).tap();
		await page.getByRole("button", { name: "Retry 1 Failed Email" }).tap();
		await page.getByText("2 submitted", { exact: true }).waitFor();
		expect(received.sort()).toEqual(["A", "B", "B"]);
		expect(await page.getByRole("link", { name: /view case/i }).count()).toBe(2);
	}), 15_000);

	test("a saved page is explicit evidence, independent of live rechecking", () => form(async (page) => {
		const requests: Record<string, unknown>[] = [];
		await page.route("**/api/submissions/website", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { stream_id: "123", receipt_id: "sample" } });
		});
		await page.getByRole("textbox", { name: "Website URL" }).fill("https://example.test/a?b=1");
		await page.getByText("Visit options", { exact: true }).tap();
		const recheck = page.getByRole("checkbox", { name: /Check this exact link/ });
		expect(await recheck.isChecked()).toBe(false);
		await page.getByLabel("Saved page", { exact: true }).setInputFiles({ name: "page.mhtml", mimeType: "multipart/related", buffer: Buffer.from("snapshot") });
		expect(await recheck.isDisabled()).toBe(true);
		await page.getByRole("button", { name: "Report Website" }).tap();
		await page.waitForURL("**/submissions/123?receipt=sample");
		expect(requests).toEqual([expect.objectContaining({ url: "https://example.test/a?b=1", mhtml_base64: expect.stringContaining("c25hcHNob3Q=") })]);
		expect(requests[0]?.recheck).toBeFalsy();
		expect(requests[0]).not.toHaveProperty("rereport");
	}));
});
