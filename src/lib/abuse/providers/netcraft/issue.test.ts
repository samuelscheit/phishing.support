import { describe, expect, test } from "bun:test";

import { ProviderSubmissionRejectedError } from "../submission_contracts";
import { submitNetcraftIssue } from "./issue";

const answer = {
	confirmationId: "B7nnhdCJv4yA4vbQKULKY9Uyns6TakMs",
	reportedUrls: ["https://dialogpay.net/register", "https://dialogpay.net/"],
	body: "Hello Netcraft Abuse Team,\n\nPlease disregard our earlier report about https://dialogpay.net/register: it was a false positive.\n\nPlease take no action on that report.",
	attachments: [],
};

describe("Netcraft's issue report", () => {
	test("names every reported URL as misclassified with the message's lead paragraph, after recording the message", async () => {
		const order: string[] = [];
		const requests: Array<{ url: string; body: unknown }> = [];
		await submitNetcraftIssue(answer, async () => { order.push("recorded"); }, async (url, init) => {
			order.push("posted");
			requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
			return new Response("{}", { status: 200 });
		});
		expect(order).toEqual(["recorded", "posted"]);
		const reason = "Please disregard our earlier report about https://dialogpay.net/register: it was a false positive.";
		expect(requests).toEqual([{
			url: "https://report.netcraft.com/api/v3/submission/B7nnhdCJv4yA4vbQKULKY9Uyns6TakMs/report_issue",
			body: { url_misclassifications: [{ url: "https://dialogpay.net/register", reason }, { url: "https://dialogpay.net/", reason }], additional_info: answer.body },
		}]);
	});

	test("a 4xx is Netcraft's named refusal; a 5xx is an outcome it did not name", async () => {
		await expect(submitNetcraftIssue(answer, async () => {}, async () => new Response("Properties not allowed", { status: 400 }))).rejects.toBeInstanceOf(ProviderSubmissionRejectedError);
		const failure = submitNetcraftIssue(answer, async () => {}, async () => new Response("", { status: 502 }));
		await expect(failure).rejects.toThrow("HTTP 502");
		await expect(submitNetcraftIssue(answer, async () => {}, async () => new Response("", { status: 502 }))).rejects.not.toBeInstanceOf(ProviderSubmissionRejectedError);
	});

	test("a submission that named no URL is refused before anything is recorded or posted", async () => {
		let touched = false;
		await expect(submitNetcraftIssue({ ...answer, reportedUrls: [] }, async () => { touched = true; }, async () => { touched = true; return new Response("{}"); })).rejects.toThrow("names no URL");
		expect(touched).toBeFalse();
	});

	test("a lead paragraph longer than Netcraft needs is cut", async () => {
		let reason = "";
		await submitNetcraftIssue({ ...answer, body: `Hi,\n\n${"x".repeat(1_500)}` }, async () => {}, async (_url, init) => {
			reason = JSON.parse(String(init?.body)).url_misclassifications[0].reason;
			return new Response("{}");
		});
		expect(reason).toHaveLength(1_000);
		expect(reason).toEndWith("…");
	});
});
