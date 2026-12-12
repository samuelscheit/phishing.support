import type { Page } from "rebrowser-puppeteer-core";

import { snippet } from "../../../util/text";

/**
 * A provider's multi-step report form (a React app) driven as a person
 * drives it: real mouse clicks and keystrokes, each step waited for by the
 * text it shows. Every failure names the form and what it showed instead.
 */
export type FormPage = {
	/** The page's visible text, white space collapsed. */
	text(): Promise<string>;
	waitForText(text: string, step: string, timeoutMs?: number): Promise<void>;
	/**
	 * Click the element whose own text is exactly `text` (a button, a choice,
	 * an option) with the mouse: dropdowns open on a real mousedown, not on a
	 * scripted click.
	 */
	clickText(text: string, selector?: string): Promise<void>;
	/** Click the element `selector` names, centred in the window first. */
	click(selector: string): Promise<void>;
	/** Type into a field: the nth visible one of `selector`, or the one a selector names. */
	typeInto(field: number | string, value: string, selector?: string): Promise<void>;
};

const CLICKABLE = "button, [role=option], [role=button], [role=radio], [role=checkbox], [tabindex], label, div, span";

export function formPage(page: Page, form: string): FormPage {
	const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
	return {
		text,
		async waitForText(wanted, step, timeoutMs = 30_000) {
			try {
				await page.waitForFunction((value) => document.body.innerText.includes(value), { timeout: timeoutMs }, wanted);
			} catch {
				throw new Error(`${form} did not show "${wanted}" ${step}; it showed: ${snippet(await text())}`);
			}
		},
		async clickText(wanted, selector = CLICKABLE) {
			const marked = await page.evaluate((value, candidates) => {
				document.querySelector("[data-ps-click]")?.removeAttribute("data-ps-click");
				// The innermost element showing exactly the text, then the nearest
				// element of the wanted kind around it (a button's caption sits in a
				// child). The last visible one: a step that is leaving can still be in
				// the page beside the one that replaced it.
				const leaf = [...document.querySelectorAll<HTMLElement>("body *")].filter((element) => {
					if (element.innerText?.trim() !== value || [...element.children].some((child) => (child as HTMLElement).innerText?.trim() === value)) return false;
					const box = element.getBoundingClientRect();
					return box.width > 0 && box.height > 0;
				}).at(-1);
				const target = leaf?.closest<HTMLElement>(candidates);
				target?.setAttribute("data-ps-click", "");
				// Centred, so a banner fixed to the window's edge (a cookie notice) does not take the click.
				target?.scrollIntoView({ block: "center" });
				return Boolean(target);
			}, wanted, selector);
			if (!marked) throw new Error(`${form} has no "${wanted}" to click; it showed: ${snippet(await text())}`);
			await page.click("[data-ps-click]");
		},
		async click(selector) {
			const handle = await page.$(selector);
			if (!handle) throw new Error(`${form} has no ${selector} to click; it showed: ${snippet(await text())}`);
			await handle.evaluate((element) => element.scrollIntoView({ block: "center" }));
			await handle.click();
		},
		async typeInto(field, value, selector = "input[type=text]") {
			const handle = typeof field === "string" ? await page.$(field) : (await page.$$(selector))[field];
			if (!handle) throw new Error(`${form} has no field ${typeof field === "string" ? field : `${field + 1} (${selector})`}.`);
			await handle.evaluate((element) => element.scrollIntoView({ block: "center" }));
			await handle.click({ count: 3 });
			await handle.type(value, { delay: 15 });
		},
	};
}
