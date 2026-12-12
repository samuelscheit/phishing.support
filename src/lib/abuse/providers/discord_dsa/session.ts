import { getBrowser } from "../../../browser";
import { formPage } from "../kit/form_page";
import { DISCORD_DSA_PROVIDER } from "./definition";
import type { DiscordDsaReport } from "./payload";

/** A browser on Discord's report form, driven one step at a time. */
export type DiscordDsaSession = {
	/** Open the server report and have Discord mail its key to `email`. */
	requestCode(email: string): Promise<void>;
	/** Enter the key and every step of the report, up to its summary. */
	fill(code: string, report: DiscordDsaReport): Promise<void>;
	/** Press "Submit Report"; resolves with what the form then shows. */
	submit(): Promise<string>;
	close(): Promise<void>;
};

/** A Fabric browser on discord.com/report, over the reporting egress. */
export async function openDiscordDsaSession(): Promise<DiscordDsaSession> {
	const browser = await getBrowser("reporting");
	try {
		const page = await browser.defaultBrowserContext().newPage();
		const { form } = DISCORD_DSA_PROVIDER;
		const view = formPage(page, "Discord's report form");
		const { waitForText, clickText, typeInto } = view;
		return {
			requestCode: async (email) => {
				await page.goto(DISCORD_DSA_PROVIDER.reportUrl, { waitUntil: "networkidle2", timeout: 60_000 });
				await clickText(form.reportType);
				await waitForText("Your Email", "after choosing the server report");
				await typeInto(0, email);
				await clickText("Next", "button");
				await waitForText("Verification Code", "after asking for the email key");
			},
			fill: async (code, report) => {
				await typeInto(0, code);
				await clickText("Verify", "button");
				await waitForText("Full legal name", "after the email key");
				// Country of residence, full legal name, Discord username (left empty), server ID.
				await clickText("Select...", "div, span");
				await page.waitForSelector("[role=option]", { timeout: 15_000 });
				await clickText(report.reporter.country, "[role=option]");
				await typeInto(0, report.reporter.name);
				await typeInto(2, report.serverId);
				await clickText("Next", "button");
				await waitForText("Where is this happening?", "after the reporter's details");
				await clickText(form.element);
				await clickText("Next", "button");
				await waitForText("best describes the illegal content", "after choosing what the report is about");
				await clickText(form.category);
				await waitForText("why this content is illegal", "after choosing the category");
				await typeInto(0, report.description, "textarea");
				await clickText("Next", "button");
				await waitForText("accurate and complete", "after the description");
				await page.evaluate(() => {
					const box = document.querySelector<HTMLInputElement>("input[type=checkbox]");
					if (box && !box.checked) box.click();
				});
				// "Next" only goes on once the form has taken the declaration.
				try {
					await page.waitForFunction(() => {
						const box = document.querySelector<HTMLInputElement>("input[type=checkbox]");
						const next = [...document.querySelectorAll("button")].find((button) => button.innerText.trim() === "Next");
						return Boolean(box?.checked && next && !next.disabled && next.getAttribute("aria-disabled") !== "true");
					}, { timeout: 10_000 });
				} catch {
					throw new Error("Discord's report form did not take the good-faith declaration.");
				}
				await clickText("Next", "button");
				await waitForText("Submit Report", "after the declaration");
			},
			submit: async () => {
				await clickText("Submit Report", "button");
				await page.waitForFunction(() => /Report Submitted|error|failed|try again/i.test(document.body.innerText), { timeout: 30_000 }).catch(() => undefined);
				return view.text();
			},
			close: () => browser.close().catch(() => undefined),
		};
	} catch (error) {
		await browser.close().catch(() => undefined);
		throw error;
	}
}
