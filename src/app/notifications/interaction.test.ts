import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("private reporter updates in Chromium", () => {
	const render = useBrowserFixture(import.meta.dir, `
		import { useState } from "react";
		import { CaseUpdates } from "@/components/CaseUpdates";
		import { NotificationAction } from "./NotificationAction";
		export default function Fixture() {
			const [id, setId] = useState("901");
			return location.pathname === "/notifications"
				? <NotificationAction locale="en" />
				: <><CaseUpdates submissionId={id} />{location.pathname === "/switch" && <button onClick={() => setId("902")}>Next case</button>}</>;
		}
	`);
	const token = "A".repeat(43);

	test("navigating to another case clears the previous address and consent", () => render(async (page) => {
		const summary = page.locator("summary");
		await summary.click();
		const email = page.getByRole("textbox", { name: "Email address" });
		await email.fill("visitor@example.test");
		await page.getByRole("checkbox").check();
		await page.getByRole("button", { name: "Next case" }).click();
		if (!await email.isVisible()) await summary.click();
		expect(await email.inputValue()).toBe("");
		expect(await page.getByRole("checkbox").isChecked()).toBeFalse();
	}, "/switch"));

	test("a failed request keeps the visitor’s draft and focus available for a keyboard retry", () => render(async (page) => {
		await page.route("**/api/notifications", (route) => route.fulfill({ status: 503, json: { ok: false } }));
		await page.locator("summary").click();
		const email = page.getByRole("textbox", { name: "Email address" });
		await email.fill("visitor@example.test");
		await page.getByRole("checkbox").check();
		await page.getByRole("button", { name: "Send verification link" }).focus();
		await page.keyboard.press("Enter");
		await page.getByRole("alert").waitFor();
		expect(await email.inputValue()).toBe("visitor@example.test");
		expect(await email.evaluate((element) => element === document.activeElement)).toBeTrue();
		expect(await page.getByRole("checkbox").isChecked()).toBeTrue();
	}));

	test("a keyboard user must opt in and can see the outcome without leaving their address on the receipt", () => render(async (page) => {
		const requests: unknown[] = [];
		await page.route("**/api/notifications", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ status: 202, json: { ok: true } });
		});
		await page.locator("summary").focus();
		await page.keyboard.press("Enter");
		await page.keyboard.press("Tab");
		const email = page.getByRole("textbox", { name: "Email address" });
		expect(await email.evaluate((element) => element === document.activeElement)).toBeTrue();
		await page.keyboard.type("visitor@example.test");
		await page.keyboard.press("Enter");
		const checkbox = page.getByRole("checkbox");
		expect(await checkbox.evaluate((element) => element === document.activeElement)).toBeTrue();
		expect(requests).toEqual([]);
		await page.keyboard.press("Space");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Enter");
		const status = page.getByRole("status").filter({ hasText: "Check your inbox" });
		await status.waitFor();
		expect(requests).toEqual([{ action: "request", submissionId: "901", email: "visitor@example.test", locale: "en", consent: true }]);
		expect(await email.inputValue()).toBe("");
		expect(await checkbox.isChecked()).toBeFalse();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTrue();
		expect(await status.evaluate((element) => element === document.activeElement)).toBeTrue();
	}));

	test("opening a link discloses no token to the page and requires a deliberate keyboard action", () => render(async (page) => {
		const requests: unknown[] = [];
		await page.route("**/api/notifications", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { ok: true } });
		});
		const confirm = page.getByRole("button", { name: "Confirm email updates" });
		await confirm.waitFor();
		expect(requests).toEqual([]);
		expect(page.url()).not.toContain(token);
		expect(await page.locator("main").innerHTML()).not.toContain(token);
		await confirm.focus();
		await page.keyboard.press("Enter");
		await page.getByText("Email updates confirmed", { exact: true }).waitFor();
		expect(requests).toEqual([{ action: "confirm", token }]);
		expect(await confirm.count()).toBe(0);
	}, `/notifications?lang=en#confirm=${token}`));

	test("incomplete and expired links offer recovery without a misleading success state", () => render(async (page) => {
		await page.getByText(/link is incomplete/).waitFor();
		expect(await page.getByRole("button").count()).toBe(0);
		await page.route("**/api/notifications", (route) => route.fulfill({ status: 410, json: { ok: false, error: "expired" } }));
		await page.evaluate((value) => { window.location.hash = "confirm=" + value; }, token);
		await page.getByRole("button", { name: "Confirm email updates" }).click();
		await page.getByText(/expired or was already used/).waitFor();
		expect(await page.getByRole("button").count()).toBe(0);
		expect(page.url()).not.toContain(token);
	}, "/notifications#confirm=broken"));

	test("an interrupted unsubscribe can be retried from the keyboard, with the result announced", () => render(async (page) => {
		const requests: unknown[] = [];
		await page.route("**/api/notifications", (route) => {
			requests.push(route.request().postDataJSON());
			return requests.length === 1 ? route.abort() : route.fulfill({ json: { ok: true } });
		});
		const unsubscribe = page.getByRole("button", { name: "Unsubscribe" });
		await unsubscribe.focus();
		expect(requests).toEqual([]);
		await page.keyboard.press("Enter");
		await page.getByRole("alert").waitFor();
		expect(await unsubscribe.evaluate((element) => element === document.activeElement)).toBeTrue();
		await page.keyboard.press("Enter");
		await page.getByText("Email updates stopped", { exact: true }).waitFor();
		expect(requests).toEqual([{ action: "unsubscribe", token }, { action: "unsubscribe", token }]);
		expect(await page.getByRole("status").evaluate((element) => element === document.activeElement)).toBeTrue();
	}, `/notifications#unsubscribe=${token}`));

	test("a delayed confirmation cannot report a newer unsubscribe link as completed", () => render(async (page) => {
		const began = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await page.route("**/api/notifications", async (route) => {
			began.resolve();
			await release.promise;
			await route.fulfill({ json: { ok: true } });
		});
		const reply = page.waitForResponse("**/api/notifications");
		await page.getByRole("button", { name: "Confirm email updates" }).click();
		await began.promise;
		await page.evaluate((other) => { window.location.hash = "unsubscribe=" + other; }, "B".repeat(43));
		const unsubscribe = page.getByRole("button", { name: "Unsubscribe" });
		await unsubscribe.waitFor();
		release.resolve();
		await (await reply).finished();
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		expect(await unsubscribe.isVisible()).toBeTrue();
		expect(await page.getByText("Email updates stopped").count()).toBe(0);
	}, `/notifications#confirm=${token}`));
});
