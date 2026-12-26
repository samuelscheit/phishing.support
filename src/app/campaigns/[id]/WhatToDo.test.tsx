import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("visitor help before the verdict", () => {
	const render = useBrowserFixture(import.meta.dir, `
		import { WhatToDo } from "./WhatToDo";
		export default function Fixture() {
			return <WhatToDo locale={location.pathname === "/de" ? "de" : "en"} visitor={{ kinds: [] }} basis="other" />;
		}
	`);

	test("someone who ran a command and entered a password gets both actions on a phone", () => render(async (page) => {
		const run = page.getByRole("button", { name: /Ran a file or command/ });
		const password = page.getByRole("button", { name: /password/i });
		await run.tap();
		await password.tap();
		expect(await run.getAttribute("aria-pressed")).toBe("true");
		expect(await password.getAttribute("aria-pressed")).toBe("true");
		const advice = page.getByRole("region", { name: "What to do now" });
		expect(await advice.innerText()).toMatch(/trusted device/i);
		expect(await advice.innerText()).toMatch(/change your password/i);
		expect(await advice.innerText()).toMatch(/scan/i);
		await password.tap();
		expect(await advice.innerText()).not.toMatch(/2-step verification/i);
		expect(await run.getAttribute("aria-pressed")).toBe("true");
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	}), 15_000);

	test("German keyboard users can combine access, payment and uncertain exposure without sending the selections", () => render(async (page) => {
		await page.setViewportSize({ width: 1100, height: 900 });
		const requests: string[] = [];
		page.on("request", (request) => requests.push(request.url()));
		for (const name of ["Zugriff gewährt", "Geld gesendet", "Ich bin unsicher"]) {
			const option = page.getByRole("button", { name, exact: true });
			await option.press("Space");
			expect(await option.getAttribute("aria-pressed")).toBe("true");
		}
		const text = await page.getByRole("region", { name: "Was jetzt zu tun ist" }).innerText();
		expect(text).toContain("Fernwartung");
		expect(text).toContain("Zahlungsdienst");
		expect(text).toContain("Vertrauensperson");
		expect(requests).toEqual([]);
	}, "/de"), 15_000);
});
