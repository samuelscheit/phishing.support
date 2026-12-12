import type { Page } from "rebrowser-puppeteer-core";

import { getBrowser } from "../../../browser";
import { formPage } from "../kit/form_page";
import { ProviderSubmissionRetryLaterError } from "../submission_contracts";
import { X_DSA_PROVIDER } from "./definition";
import type { XDsaReport } from "./payload";

/** A browser on X's DSA notice form, driven one step at a time. */
export type XDsaSession = {
	/** Open the form and have X mail its code to `email`. */
	requestCode(email: string): Promise<void>;
	/** Verify the code and fill every field of the notice, up to "Submit". */
	fill(code: string, report: XDsaReport): Promise<void>;
	/** Press "Submit"; resolves with what the form then shows. */
	submit(): Promise<string>;
	close(): Promise<void>;
};

const FIELD = {
	email: 'input[name="f-email@Form_Email__c"]',
	code: 'input[autocomplete="one-time-code"]',
	name: 'input[name="f-name@name"]',
	account: 'input[name="f-reported-screen-name@Reported_Screen_Name__c"]',
	content: 'textarea[name="f-reported-content@DSA_Report_reported_content__c"]',
	country: 'button[id$="f-countries@DSA_Report_Countries__c"]',
	reason: 'button[id$="f-reason@DSA_Report_reported_reason__c"]',
	details: 'textarea[name="f-details@DSA_Report_details__c"]',
	declaration: "main [role=checkbox]",
} as const;

/**
 * The form's answers to "Send Code" that sent none: its challenge failed
 * ("We couldn’t send a code to that email address"), or X refused another
 * code so soon ("Something went wrong. Please try again later.").
 */
const CODE_NOT_SENT = /couldn’t send a code|Something went wrong/;

/**
 * How long a refused code request waits: X's limit on codes for one address
 * (production 2026-12-11: about nine requests in two hours, then only
 * "Something went wrong") lifts after hours; a failed challenge may pass on
 * the next try sooner.
 */
const CODE_LIMIT_WAIT_MS = 2 * 60 * 60_000;
const CHALLENGE_WAIT_MS = 30 * 60_000;

/** Runs in the page: whether a dropdown's popup lists `option` visibly. No closures. */
function optionShown(option: string): boolean {
	return [...document.querySelectorAll<HTMLElement>("[role=option]")].some((element) => {
		const box = element.getBoundingClientRect();
		return box.width > 0 && box.height > 0 && element.innerText.trim() === option;
	});
}

/** Runs in the page: whether no dropdown popup is open any more. No closures. */
function popupClosed(): boolean {
	return ![...document.querySelectorAll<HTMLElement>("[role=option]")].some((element) => {
		const box = element.getBoundingClientRect();
		return box.width > 0 && box.height > 0;
	});
}

/**
 * Pick `option` in one of the form's dropdowns: it opens on a real click and
 * lists its options in a popup, which must be gone before the next dropdown
 * opens, or that click only closes it.
 */
async function choose(page: Page, view: ReturnType<typeof formPage>, dropdown: string, option: string): Promise<void> {
	// A click while the page still settles from the last field (its validation, a closing popup) is lost: open again.
	let listed = false;
	for (let attempt = 0; attempt < 3 && !listed; attempt++) {
		await view.click(dropdown);
		listed = await page.waitForFunction(optionShown, { timeout: 5_000 }, option).then(() => true, () => false);
	}
	if (!listed) throw new Error(`X's report form did not list "${option}" in ${dropdown}; it showed: ${(await view.text()).slice(-300)}`);
	await view.clickText(option, "[role=option]");
	await page.waitForFunction((selector, wanted) => document.querySelector(selector)?.textContent?.trim() === wanted, { timeout: 10_000 }, dropdown, option)
		.catch(() => { throw new Error(`X's report form did not take "${option}" in ${dropdown}.`); });
	const closed = await page.waitForFunction(popupClosed, { timeout: 5_000 }).then(() => true, () => false);
	if (!closed) await page.keyboard.press("Escape");
}

/**
 * Check the radio button captioned `caption`: the form's radios are Base UI
 * elements (`role=radio`) beside their caption, and only a click on the
 * radio itself is sure to check it.
 */
async function pick(page: Page, caption: string): Promise<void> {
	const marked = await page.evaluate((wanted) => {
		document.querySelector("[data-ps-radio]")?.removeAttribute("data-ps-radio");
		const radio = [...document.querySelectorAll<HTMLElement>("main [role=radio]")].find((candidate) => {
			const box = candidate.getBoundingClientRect();
			// The caption is the text of the nearest ancestor that has any.
			let holder = candidate.parentElement;
			while (holder && !holder.textContent?.trim()) holder = holder.parentElement;
			return box.width > 0 && box.height > 0 && holder?.textContent?.trim() === wanted;
		});
		radio?.setAttribute("data-ps-radio", "");
		radio?.scrollIntoView({ block: "center" });
		return Boolean(radio);
	}, caption);
	if (!marked) throw new Error(`X's report form has no "${caption}" choice.`);
	for (let attempt = 0; attempt < 2; attempt++) {
		await page.click("[data-ps-radio]");
		const checked = await page.waitForFunction(() => document.querySelector("[data-ps-radio]")?.getAttribute("aria-checked") === "true", { timeout: 5_000 }).then(() => true, () => false);
		if (checked) return;
	}
	throw new Error(`X's report form did not take the "${caption}" choice.`);
}

/**
 * A Fabric browser on help.x.com's DSA form, over the residential egress:
 * the form's Turnstile fails from the server's address (definition.ts).
 */
export async function openXDsaSession(): Promise<XDsaSession> {
	const browser = await getBrowser("residential");
	try {
		const page = await browser.defaultBrowserContext().newPage();
		const view = formPage(page, "X's report form");
		const { form } = X_DSA_PROVIDER;
		return {
			requestCode: async (email) => {
				await page.goto(X_DSA_PROVIDER.reportUrl, { waitUntil: "networkidle2", timeout: 60_000 });
				await page.waitForSelector(FIELD.email, { visible: true, timeout: 30_000 });
				await view.typeInto(FIELD.email, email);
				await page.keyboard.press("Tab");
				await view.waitForText("Send Code", "after the email address");
				await view.clickText("Send Code", "button");
				// The form passes its Turnstile before it sends the code: that takes up to half a minute.
				await page.waitForFunction((notSent) => /Enter the code we sent/.test(document.body.innerText) || new RegExp(notSent).test(document.body.innerText), { timeout: 90_000 }, CODE_NOT_SENT.source)
					.catch(() => undefined);
				const refusal = CODE_NOT_SENT.exec(await view.text());
				if (refusal) {
					throw new ProviderSubmissionRetryLaterError(`X's report form sent no code ("${refusal[0]}"); nothing was filed.`, refusal[0] === "Something went wrong" ? CODE_LIMIT_WAIT_MS : CHALLENGE_WAIT_MS);
				}
				await view.waitForText("Enter the code we sent", "after asking for the email code", 1_000);
			},
			fill: async (code, report) => {
				await view.typeInto(FIELD.code, code);
				await view.clickText("Verify", "button");
				await view.waitForText("Email address verified", "after the email code");
				await view.typeInto(FIELD.name, report.reporter.name);
				await pick(page, form.contentType[report.contentType]);
				await view.typeInto(FIELD.account, `@${report.handle}`);
				await page.waitForSelector(FIELD.content, { visible: true, timeout: 15_000 });
				// One URL per line.
				await view.typeInto(FIELD.content, report.postUrls.join("\n"));
				await choose(page, view, FIELD.country, report.country);
				await choose(page, view, FIELD.reason, form.reason);
				await view.waitForText("Subcategory", "after choosing the legal reason");
				await pick(page, report.subcategory);
				await view.typeInto(FIELD.details, report.details);
				await view.click(FIELD.declaration);
				await page.waitForFunction((selector) => document.querySelector(selector)?.getAttribute("aria-checked") === "true", { timeout: 10_000 }, FIELD.declaration)
					.catch(() => { throw new Error("X's report form did not take the good-faith declaration."); });
			},
			submit: async () => {
				await view.clickText("Submit", "button");
				// Filing passes the Turnstile again, then the form shows its answer or the fields it refused.
				// A refused field is marked invalid; a failed request shows a toast.
				await page.waitForFunction((success) => document.body.innerText.includes(success) || Boolean(document.querySelector('[aria-invalid="true"], [data-sonner-toast]')), { timeout: 120_000 }, form.success)
					.catch(() => undefined);
				const refused = await page.evaluate(() => [...document.querySelectorAll('[aria-invalid="true"]')].map((field) => {
					const label = field.id ? document.querySelector(`label[for="${CSS.escape(field.id)}"]`)?.textContent?.trim() : undefined;
					return `${label ?? field.getAttribute("name") ?? "field"} refused`;
				}));
				return [await view.text(), ...refused].join(" ");
			},
			close: () => browser.close().catch(() => undefined),
		};
	} catch (error) {
		await browser.close().catch(() => undefined);
		throw error;
	}
}
