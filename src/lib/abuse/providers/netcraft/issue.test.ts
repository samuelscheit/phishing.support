import { describe, expect, test } from "bun:test";

import { ProviderNoticeChannelUsedError, ProviderSubmissionRejectedError } from "../submission_contracts";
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

	test("markup in the message is spelled so that Netcraft's firewall lets it through, and the request names the service", async () => {
		// Case 387671090689743857: every retraction quoting spinpanda.io's hreflang link was refused with a bare nginx 403.
		const body = "Hello Netcraft Abuse Team,\n\nPlease disregard our earlier report about https://spinpanda17.com/api/users: spinpanda.io names it (<link rel=\"alternate\" hreflang=\"de\" href=\"https://www.spinpanda17.com/de\">).\n\nIt also loads &lt;script src=main.js&gt;.";
		let sent: { body: { url_misclassifications: Array<{ reason: string }>; additional_info: string }; userAgent: string | null } | undefined;
		await submitNetcraftIssue({ ...answer, body }, async () => {}, async (_url, init) => {
			sent = { body: JSON.parse(String(init?.body)), userAgent: new Headers(init?.headers).get("user-agent") };
			return new Response("{}");
		});
		expect(sent!.body.url_misclassifications[0]!.reason).toBe("Please disregard our earlier report about https://spinpanda17.com/api/users: spinpanda.io names it (＜link rel=\"alternate\" hreflang=\"de\" href=\"https://www.spinpanda17.com/de\"＞).");
		expect(sent!.body.additional_info).toEndWith("It also loads ＜script src=main.js＞.");
		expect(JSON.stringify(sent!.body)).not.toMatch(/<|>|&lt;|&gt;/);
		expect(sent!.userAgent).toBe("PhishingSupport/1 (+https://phishing.support)");
	});

	test("Netcraft's answer that the submission has its one issue report says the channel is used, not merely refused", async () => {
		const answer400 = '{"details":[{"message":"Invalid issue report. Only one issue report per submission is permitted."}],"error":"Bad Request","status":400}';
		await expect(submitNetcraftIssue(answer, async () => {}, async () => new Response(answer400, { status: 400 }))).rejects.toBeInstanceOf(ProviderNoticeChannelUsedError);
		await expect(submitNetcraftIssue(answer, async () => {}, async () => new Response("Properties not allowed", { status: 400 }))).rejects.not.toBeInstanceOf(ProviderNoticeChannelUsedError);
	});

	test("a refusal by Netcraft's firewall is named as such", async () => {
		const page = "<html>\r\n<head><title>403 Forbidden</title></head>\r\n<body>\r\n<center><h1>403 Forbidden</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>";
		const refused = submitNetcraftIssue(answer, async () => {}, async () => new Response(page, { status: 403 }));
		await expect(refused).rejects.toBeInstanceOf(ProviderSubmissionRejectedError);
		await expect(submitNetcraftIssue(answer, async () => {}, async () => new Response(page, { status: 403 }))).rejects.toThrow("Netcraft refused the issue report: HTTP 403 Netcraft's request firewall refused the text before its API read it");
		// The API's own 403 keeps its words.
		await expect(submitNetcraftIssue(answer, async () => {}, async () => new Response('{"error":"Forbidden","details":[{"message":"Not your submission"}]}', { status: 403 }))).rejects.toThrow("Not your submission");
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
