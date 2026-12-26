import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("reviewing a drafted mail in two tabs", () => {
	const editor = useBrowserFixture(import.meta.dir, `
		import { useState } from "react";
		import { DraftEditor } from "./DraftedMail";
		export default function Fixture() {
			const [revision, setRevision] = useState(0);
			return <>
				<button onClick={() => setRevision(revision + 1)}>Refresh server props</button>
				<DraftEditor mail={{
					routeId: "2", recipient: "test@example.com", recipientLabel: "Example", draftRevision: revision,
					subject: "Case 090", body: revision === 0 ? "Original draft." : "Updated by another tab."
				}} />
			</>;
		}
	`);

	test("an untouched tab cannot approve a newer revision using the original text after a refresh", () => editor(async (page) => {
		await page.getByRole("button", { name: "Refresh server props" }).click();
		const compare = page.getByRole("region", { name: "Compare draft revisions" });
		await compare.waitFor();
		expect(await compare.textContent()).toContain("Updated by another tab.");
		expect(await page.getByRole("button", { name: "Approve and send" }).isDisabled()).toBeTrue();
		expect(await page.getByRole("button", { name: "Discard" }).isDisabled()).toBeTrue();
		await page.getByRole("button", { name: "Use saved version" }).click();
		expect(await page.getByLabel("Text of the mail to Example").inputValue()).toBe("Updated by another tab.");
		expect(await page.getByRole("button", { name: "Approve and send" }).isEnabled()).toBeTrue();
	}), 12_000);

	test("a rejected approval retains local changes, shows differences and requires an explicit new approval", () => editor(async (page) => {
		const requests: Record<string, unknown>[] = [];
		await page.route("**/api/operator/drafted-mails/2", (route) => {
			requests.push(route.request().postDataJSON());
			if (requests.length > 1) return route.fulfill({ json: { ok: true } });
			return route.fulfill({ status: 409, json: {
				error: "Updated elsewhere.",
				current: { subject: "Revised by another tab", body: "New provider address.", revision: 1 },
			} });
		});
		const field = page.getByLabel("Text of the mail to Example");
		await field.fill("My unsaved changes.");
		const approve = page.getByRole("button", { name: "Approve with your edits and send" });
		const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Send", exact: true });
		await approve.click();
		await confirm.click();
		const compare = page.getByRole("region", { name: "Compare draft revisions" });
		await compare.waitFor();
		expect(await field.inputValue()).toBe("My unsaved changes.");
		expect(await compare.textContent()).toContain("New provider address.");
		expect(await compare.locator("mark").count()).toBeGreaterThan(0);
		expect(await approve.isDisabled()).toBeTrue();
		await compare.getByRole("button", { name: "Keep my version for review" }).click();
		expect(requests).toEqual([{ action: "approve", revision: 0, subject: "Case 090", body: "My unsaved changes." }]);
		expect(await field.inputValue()).toBe("My unsaved changes.");
		await approve.click();
		await Promise.all([page.waitForRequest("**/api/operator/drafted-mails/2"), confirm.click()]);
		expect(requests).toEqual([{ action: "approve", revision: 0, subject: "Case 090", body: "My unsaved changes." },
			{ action: "approve", revision: 1, subject: "Case 090", body: "My unsaved changes." }]);
	}), 15_000);
});
