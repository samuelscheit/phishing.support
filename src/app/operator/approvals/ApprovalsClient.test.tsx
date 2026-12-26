import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";
import type { OperatorInbox } from "@/lib/abuse/approval/inbox";

const now = "2026-12-01T10:00:00.000Z";
const at = "2026-12-01T09:00:00.000Z";
const caseHref = "/submissions/12";
const target = "case-one.example.org";
const common = { at, caseHref, target };
const hold = { heldAt: at, target: "download.example.org", observedUrls: [], checkCount: 1, payloads: [], reason: "No independent verdict yet.", caseHref, reportId: "10" };
const fixture: OperatorInbox = {
	now, metrics: { oldestAt: at, decisions: 5, medianMinutes: 45 },
	tasks: [
		{ ...common, key: "correction:1", kind: "correction", correction: { ...common, reportId: "33", submissionId: "12", routeId: "1", status: "failed", reason: "Rejected by the relay.", provider: "Example Host" } },
		{ ...common, key: "question:51", kind: "provider", route: { ...common, key: "question:51", routeId: "2", kind: "question", subject: "Ticket 12", questionId: "51", reportId: "34", provider: "Second Host", previousAnswer: "The image was captured at 10:00.", reason: "Which URL did you check?" } },
		{ ...common, key: "receipt:3", kind: "provider", route: { ...common, key: "receipt:3", kind: "receipt", routeId: "3", provider: "Third Host", reason: "No receipt.", reportId: "35", runId: "5", canLookUp: true } },
		{ ...common, key: "mail:4", kind: "mail", mail: {
			routeId: "4", draftRevision: 1, kind: "cert", recipient: "test@example.com", recipientLabel: "Example CERT",
			subject: "Case 090", body: "Original draft.", target, createdAt: at, context: { href: caseHref, label: "case" },
		} },
		{ ...common, key: "ownership:5", kind: "ownership", ownership: {
			id: "5", caseHref, url: "https://login.example.org/", brand: "Example Company", officialUrl: "https://example.net",
			evidenceQuote: "Account login", reason: "Ownership remains uncertain.", heldAt: at, attempts: 2,
		} },
		{ ...common, key: "campaign:10", kind: "referral", campaignId: "10",
			steps: [
				{ ...common, eventId: "201", kind: "decision", reportId: "201", campaignId: "10" },
				{ ...common, eventId: "202", kind: "decision", reportId: "202", campaignId: "10", target: "case-two.example.org" },
			],
			authorities: [{ id: "region", name: "Regional authority", reported: 1, newSites: 1, pending: false, draft: false, ambiguous: false, hasComplaint: true, href: "/operator/campaigns/10#authority-region" }],
		},
	],
	scheduled: [],
	checks: [{ ...hold, nextCheckAt: "2026-12-01T12:00:00.000Z" }],
};

describeInChromium("operator inbox", () => {
	const inbox = useBrowserFixture(import.meta.dir, `
		import { ApprovalsClient } from "./ApprovalsClient";
		import { OperatorNav } from "../OperatorNav";
		const inbox = ${JSON.stringify(fixture)};
		export default function Fixture() {
			return <><OperatorNav /><div className="mx-auto max-w-6xl px-4 py-6"><ApprovalsClient inbox={inbox} /></div></>;
		}
	`);

	test("keyboard navigation, search and scheduled work keep the operator’s unfinished draft", () => inbox(async (page) => {
		const tasks = page.getByRole("listbox", { name: "Tasks needing review" });
		await tasks.waitFor();
		expect(await tasks.getByRole("option").count()).toBe(6);
		for (const [label, path] of [["Inbox", "approvals"], ["Provider feedback", "provider-feedback"], ["Health", "health"], ["Watches", "watches"]] as const) {
			expect(await page.getByRole("link", { name: label, exact: true }).getAttribute("href")).toBe(`/operator/${path}`);
		}
		const first = tasks.getByRole("option").first();
		await first.focus();
		await page.keyboard.press("ArrowDown");
		await page.getByText("Which URL did you check?", { exact: true }).first().waitFor();
		await page.keyboard.press("End");
		expect(await tasks.getByRole("option").last().getAttribute("aria-selected")).toBe("true");
		await page.keyboard.press("Home");
		expect(await first.getAttribute("aria-selected")).toBe("true");
		await tasks.getByRole("option", { name: /Example CERT/ }).click();
		const body = page.getByLabel("Text of the mail to Example CERT");
		await body.fill("Still editing.");
		const search = page.getByRole("searchbox");
		await search.fill("Third Host");
		expect(await tasks.getByRole("option").count()).toBe(1);
		await search.press("Escape");
		await page.getByRole("button", { name: /Scheduled/ }).click();
		expect(await tasks.isVisible()).toBeFalse();
		await page.getByText(hold.target, { exact: true }).first().waitFor();
		await page.getByRole("button", { name: /Needs review/ }).click();
		await tasks.getByRole("option", { name: /Example CERT/ }).click();
		expect(await body.inputValue()).toBe("Still editing.");
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTrue();
	}, "/operator/approvals"), 20_000);

	test("an operator previews a reply, changing the text invalidates approval, and verifying a receipt cannot resend", () => inbox(async (page) => {
		await page.setViewportSize({ width: 1400, height: 900 });
		const requests: { path: string; data: Record<string, unknown> }[] = [];
		await page.route("**/api/operator/provider-tasks/*", (route) => {
			const data = route.request().postDataJSON();
			requests.push({ path: new URL(route.request().url()).pathname, data });
			return route.fulfill({ json: data.action === "preview"
				? { to: "team@example.com", body: data.body, subject: "Re: Ticket 12", revision: "a".repeat(64), channel: "email" }
				: { ok: true } });
		});
		await page.getByRole("option", { name: /Third Host/ }).click();
		const check = page.getByRole("button", { name: "Check provider receipt" });
		await Promise.all([page.waitForResponse("**/provider-tasks/3"), check.click()]);
		expect(requests).toEqual([{ path: "/api/operator/provider-tasks/3", data: { action: "lookup", key: "receipt:3" } }]);
		await page.getByText("Receipt check queued. The report will not be sent again.").waitFor();
		expect(await page.getByRole("button", { name: /send|approve|preview/i }).count()).toBe(0);
		await page.getByRole("option", { name: /Second Host/ }).click();
		await page.getByText("Previous answer").click();
		const body = page.getByLabel("Reply in this thread");
		await body.fill("First answer.");
		await page.getByRole("button", { name: "Preview reply" }).click();
		await page.getByRole("region", { name: "Reply preview" }).waitFor();
		await body.fill("Updated answer.");
		expect(await page.getByRole("button", { name: "Approve reply" }).count()).toBe(0);
		await page.getByRole("button", { name: "Preview reply" }).click();
		await page.getByRole("button", { name: "Approve reply" }).click();
		expect(requests.map(({ data }) => data.action)).toEqual(["lookup", "preview", "preview"]);
		const confirm = page.getByRole("button", { name: "Approve and queue" });
		await Promise.all([page.waitForResponse("**/provider-tasks/2"), confirm.click()]);
		await page.getByText("Reply queued for team@example.com.").waitFor();
		expect(requests.at(-1)).toEqual({ path: "/api/operator/provider-tasks/2", data: {
			action: "approve_reply", key: "question:51", body: "Updated answer.", revision: "a".repeat(64), activeMs: expect.any(Number),
		} });
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTrue();
	}, "/operator/approvals"), 20_000);

	test("releasing an automatic proof hold asks first and links to the surviving case after a merge", () => inbox(async (page) => {
		const requests: object[] = [];
		await page.route("**/api/operator/malware-proof/10", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { ok: true, outcome: "superseded", reportId: "999", href: "/submissions/15" } });
		});
		await page.getByRole("button", { name: /Scheduled/ }).click();
		await page.getByText(hold.target, { exact: true }).click();
		const release = page.getByRole("button", { name: "Send without proof" });
		expect(await release.isDisabled()).toBeTrue();
		await page.getByLabel("Reason for sending without proof").fill("Independent analysis verified the download.");
		await release.click();
		expect(requests).toEqual([]);
		await page.getByRole("button", { name: "Release report" }).click();
		expect(await page.getByRole("link", { name: "Open existing report" }).getAttribute("href")).toBe("/submissions/15");
		expect(requests).toEqual([{ action: "bypass", justification: "Independent analysis verified the download." }]);
	}, "/operator/approvals"), 15_000);

	test("corrections and ownership reviews submit only the selected case, with a reason and confirmation for a new report", () => inbox(async (page) => {
		const requests: object[] = [];
		await page.route("**/api/operator/**", (route) => {
			requests.push({ path: new URL(route.request().url()).pathname, data: route.request().postDataJSON() });
			return route.fulfill({ json: { ok: true, action: "retraction_sent" } });
		});
		await page.getByRole("button", { name: "Retry correction", exact: true }).click();
		await page.getByRole("alertdialog").getByRole("button", { name: "Retry correction", exact: true }).click();
		await page.getByText("Correction sent.").waitFor();
		await page.getByRole("option", { name: /Verify ownership/ }).click();
		const approve = page.getByRole("button", { name: "Approve report" });
		expect(await approve.isDisabled()).toBeTrue();
		await page.getByLabel("Reason for your decision").fill("Independent evidence reviewed.");
		await approve.click();
		expect(requests).toEqual([{ path: "/api/operator/submissions/12/retraction", data: { retryRouteId: "1" } }]);
		await Promise.all([page.waitForResponse("**/ownership/5"), page.getByRole("button", { name: "Approve and queue" }).click()]);
		expect(requests.at(-1)).toEqual({ path: "/api/operator/ownership/5", data: { decision: "report", reason: "Independent evidence reviewed." } });
	}, "/operator/approvals"), 15_000);

	test("referral decisions use the correct authority and scope dismissal to the reviewed campaign", () => inbox(async (page) => {
		await page.setViewportSize({ width: 1200, height: 840 });
		const requests: object[] = [];
		await page.route("**/api/operator/escalation-steps", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { done: 1, failures: [{ id: "202", error: "This site changed campaigns." }] } });
		});
		await page.getByRole("option", { name: /Campaign #10/ }).click();
		expect(await page.getByRole("link", { name: /Draft supplement/ }).getAttribute("href")).toBe("/operator/campaigns/10#authority-region");
		await page.getByRole("button", { name: "Dismiss 2 decisions" }).click();
		expect(requests).toEqual([]);
		await page.getByRole("button", { name: "Dismiss listed decisions" }).click();
		await page.getByText("This site changed campaigns.", { exact: true }).waitFor();
		expect(requests).toEqual([{ resolution: "dismissed", eventIds: ["201", "202"], campaignId: "10" }]);
	}, "/operator/approvals"), 15_000);

	test("when a whole campaign changed, every site keeps its own refusal", () => inbox(async (page) => {
		await page.route("**/api/operator/escalation-steps", (route) => route.fulfill({ status: 409, json: {
			done: 0, error: "The batch changed.", failures: [{ id: "201", error: "Already handled." }, { id: "202", error: "Moved to another campaign." }],
		} }));
		await page.getByRole("option", { name: /Campaign #10/ }).click();
		await page.getByRole("button", { name: "Dismiss 2 decisions" }).click();
		await page.getByRole("button", { name: "Dismiss listed decisions" }).click();
		await page.getByText("The batch changed.").waitFor();
		const rows = page.getByRole("listitem");
		expect(await rows.filter({ hasText: "case-one.example.org" }).textContent()).toContain("Already handled.");
		expect(await rows.filter({ hasText: "case-two.example.org" }).textContent()).toContain("Moved to another campaign.");
	}, "/operator/approvals"), 15_000);
});
