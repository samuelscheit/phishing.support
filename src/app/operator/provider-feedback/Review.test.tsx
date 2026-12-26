import { describe, expect, test } from "bun:test";
import { parse } from "node-html-parser";
import { renderToStaticMarkup } from "react-dom/server";

import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { getProviderFeedback, type FeedbackParams } from "@/lib/provider_stats/feedback/review";
import { contact } from "@/lib/provider_stats/feedback/review.fixtures";
import { at } from "@/lib/provider_stats/test_helpers";
import { Review } from "./Review";

async function view(params: FeedbackParams = {}) {
	const now = at(300);
	const review = await getProviderFeedback(params, now);
	return parse(renderToStaticMarkup(<Review review={review} now={now} />));
}

describe("operator provider feedback", () => {
	useTemporaryDatabase();

	test("empty data gives an explanation, with no fabricated pilot results or actions", async () => {
		await contact({ status: "queued" });
		const page = await view();
		expect(page.querySelector("h1")?.textContent).toBe("Provider feedback");
		expect(page.textContent).toContain("No delivered reports to review yet");
		expect(page.querySelectorAll("table, form")).toHaveLength(0);
	});

	test("an operator can choose comparable deliveries and a real UTC change date with a read-only form", async () => {
		const one = await contact();
		one.send(0);
		one.ask(1, "Please supply a URL.");
		(await contact({ source: "registrar_rdap" })).send(0);
		const page = await view({ change: "2026-01-02" });
		const form = page.querySelector("form")!;
		expect(form.getAttribute("action")).toBe("/operator/provider-feedback");
		expect(form.getAttribute("method")).toBe("get");
		const choices = form.querySelectorAll('select[name="group"] option');
		expect(choices).toHaveLength(2);
		expect(choices[0]?.textContent).toContain("synthetic.example · hosting · Email · phishing · domain");
		expect(choices[1]?.textContent).toContain("registrar");
		expect(form.querySelector('input[type="date"][name="change"]')?.getAttribute("value")).toBe("2026-01-02");
		expect(form.querySelector('input[name="change"]')?.getAttribute("max")).toBe("2026-01-13");
		expect(form.querySelector("button")?.textContent).toBe("Review");
		expect(page.querySelector("section")?.textContent).toContain("synthetic.example · hosting · Email · phishing · domain");
		expect((await view({ change: "2026-02-31" })).querySelector('[role="alert"]')?.textContent).toContain("valid change date");
		expect((await view({ group: "gone" })).textContent).toContain("Choose another group");
	});

	test("first-week pilot table shows the denominator, suppresses thin rates and timings, and explains missing checks and attribution", async () => {
		for (let hour = 1; hour <= 5; hour++) {
			const entry = await contact();
			entry.send(hour);
			entry.check(hour + 2, "host_suspended");
			if (hour <= 2) entry.ask(8, "An updated screenshot please.");
		}
		const after = await contact({ canceled: true });
		after.send(24);
		after.ask(26, "Please supply a URL.");
		after.withdraw(40);
		(await contact()).send(200);
		const page = await view({ change: "2026-01-02" });
		const table = page.querySelector("table")!;
		expect(table.querySelectorAll("thead th").map((th) => th.textContent)).toEqual(["First 7 days", "Before", "On or after"]);
		const rows = table.querySelectorAll("tbody tr").map((tr) => tr.querySelectorAll("th, td").map((cell) => cell.textContent));
		expect(rows).toContainEqual(["Asked for more", "2 of 5", "1 of 1"]);
		expect(rows).toContainEqual(["Requests per 100 deliveries", "40", "Too few"]);
		expect(rows).toContainEqual(["Site checked", "5 of 5", "0 of 1"]);
		expect(rows).toContainEqual(["Removal observed", "5 of 5", "0 of 1"]);
		expect(rows).toContainEqual(["Median time to observed removal", "2 h", "—"]);
		expect(rows).toContainEqual(["False-positive withdrawals", "0", "1"]);
		expect(rows).toContainEqual(["Under 7 days old", "0", "1"]);
		expect(page.textContent).toContain("fewer than 5");
		expect(page.textContent).toContain("Missing checks");
		expect(page.textContent).toContain("cannot establish");
	});

	test("recurring evidence is labeled as a clue and leads to its actual cases while preserving the pilot", async () => {
		const one = await contact();
		one.send(0);
		one.ask(1, "Please supply a URL and a screenshot.");
		one.ask(2, "Another screenshot, please.");
		const two = await contact({ canceled: true });
		two.send(26);
		two.ask(27, "Please supply a screenshot.");
		two.withdraw(40);
		const page = await view({ change: "2026-01-02" });
		const link = page.querySelector('a[href*="show=screenshot"]')!;
		expect(link.textContent).toContain("Screenshot");
		expect(link.textContent).toContain("2 reports");
		expect(link.textContent).toContain("Recurring");
		expect(link.getAttribute("href")).toContain("change=2026-01-02");
		expect(link.getAttribute("href")).toContain("group=synthetic-example");
		expect(page.querySelector('a[href*="show=url"]')?.textContent).not.toContain("Recurring");
		expect(page.querySelector('a[href*="show=withdrawn"]')?.textContent).toContain("1 false-positive withdrawal");
		expect(page.textContent).toContain("Keyword matches");
	});

	test("a screenshot pilot shows first-week requests for that item on both sides using all eligible deliveries as the base", async () => {
		const one = await contact();
		one.send(1);
		one.ask(2, "Please supply a URL.");
		one.ask(3, "Please send a new screenshot.");
		one.ask(4, "A larger screenshot, please.");
		(await contact()).send(5);
		const two = await contact();
		two.send(29);
		two.ask(31, "Please provide a URL.");
		two.ask(200, "Please send a screenshot.");
		const recent = await contact();
		recent.send(260);
		recent.ask(261, "Please send a screenshot.");
		const page = await view({ change: "2026-01-02" });
		const screenshot = page.querySelector('a[href*="show=screenshot"]')!;
		expect(screenshot.textContent).toContain("3 reports");
		expect(screenshot.textContent).toContain("First week · 1 of 2 before · 0 of 1 after");
		expect(page.querySelector('a[href*="show=url"]')?.textContent).toContain("First week · 1 of 2 before · 1 of 1 after");
	});

	test("cases let an operator verify the supplied evidence, follow-up, provider decision and independent checks without rendering raw messages", async () => {
		const one = await contact();
		one.mail(0, { direction: "outbound", status: "sent", kind: "report", textBody: "https://case.example/exact private@example.test" });
		one.ask(1, "Please supply a screenshot. <script>alert('unsafe')</script>");
		one.mail(2, {
			direction: "outbound", status: "sent", kind: "report", correlationKey: "decision-follow-up:1:more",
			textBody: "Here is the screenshot.", attachmentArtifactIds: [one.attachment("image/png")],
		});
		one.mail(3, { classification: "action_taken" });
		one.check(5, "host_suspended");
		one.check(10, "online");
		const page = await view();
		const card = page.querySelector("#cases article")!;
		expect(card.querySelector("a")?.getAttribute("href")).toBe(`/reports/${one.reportId}`);
		expect(card.textContent).toContain("Reported URL in text");
		expect(card.textContent).toContain("Screenshot");
		expect(card.textContent).toContain("Image");
		expect(card.textContent).toContain("Acted");
		expect(card.textContent).toContain("Removal observed after 5 h");
		expect(card.textContent).toContain("Online");
		expect(card.textContent).not.toContain("Harmful content confirmed again");
		for (const hour of [0, 1, 2, 3, 5, 10]) {
			expect(card.querySelector(`time[datetime="${at(hour).toISOString()}"]`)).not.toBeNull();
		}
		expect(page.outerHTML).not.toMatch(/case\.example|private@example|private-name|Here is the screenshot|Please supply|<script/);
		expect(page.querySelectorAll("form").every((form) => form.getAttribute("method") === "get")).toBeTrue();
	});

	test("a later question is shown after the evidence already sent for the earlier question, even with a replay", async () => {
		const one = await contact();
		one.send(0);
		one.ask(1, "Please supply a screenshot.");
		one.mail(2, {
			direction: "outbound", status: "sent", kind: "report", correlationKey: `follow-up:${one.routeId}:question:1`,
			attachmentArtifactIds: [one.attachment("image/png")],
		});
		one.ask(3, "Please supply a screenshot.\n\n> Quoted URL.");
		one.ask(6, "Please send the exact URL.");
		const page = await view();
		const history = page.querySelector("#cases article")!;
		expect(history.textContent).toMatch(/Screenshot.*Image.*URL or link/);
		expect(history.querySelectorAll("ol time").map((time) => time.getAttribute("datetime"))).toEqual(
			[1, 2, 6].map((hour) => at(hour).toISOString()),
		);
	});

	test("reviewing a topic on one side of the change preserves both filters on older cases and provides a way out of empty results", async () => {
		for (let hour = 24; hour < 50; hour++) {
			const entry = await contact();
			entry.send(hour);
			entry.ask(hour + 1, "Please send the exact URL.");
		}
		const params = { show: "url", change: "2026-01-02", period: "after" };
		const page = await view(params);
		const form = page.querySelector("#cases form")!;
		expect(form.querySelector('input[name="group"]')?.getAttribute("value")).toContain("synthetic-example");
		expect(form.querySelector('input[name="change"]')?.getAttribute("value")).toBe("2026-01-02");
		expect(form.querySelector('select[name="show"] option[selected]')?.getAttribute("value")).toBe("url");
		expect(form.querySelector('select[name="period"] option[selected]')?.getAttribute("value")).toBe("after");
		const next = page.querySelector('#cases a[href*="page=2"]')?.getAttribute("href")!;
		for (const part of ["change=2026-01-02", "show=url", "period=after", "#cases"]) expect(next).toContain(part);
		const none = await view({ ...params, period: "before" });
		expect(none.querySelector("#cases")?.textContent).toContain("No deliveries match");
		expect(none.querySelector("#cases a")?.getAttribute("href")).not.toContain("period=");
	});

	test("email complaints are separate from website and malware cases, with no misleading zero for an inapplicable site check", async () => {
		const mail = await contact({ targetType: "email" });
		mail.send(0);
		mail.ask(4, "Please supply the original email headers.");
		(await contact()).send(0);
		(await contact({ targetType: "email", allegation: "malware" })).send(0);
		const page = await view();
		expect(page.querySelectorAll('select[name="group"] option')).toHaveLength(3);
		expect(page.querySelector("table")?.textContent).not.toContain("Removal observed");
		expect(page.querySelector("#cases")?.textContent).toContain("Original email or headers");
		expect(page.textContent).toContain("Site checks do not apply");
		expect(page.outerHTML).not.toContain("private-user");
	});

	test("incomplete cohorts show pending deliveries instead of zero outcomes, with the full history still available", async () => {
		const one = await contact();
		one.send(290);
		one.ask(298, "Please supply further evidence.");
		const page = await view({ change: "2026-01-12" });
		expect(page.querySelector("table")?.textContent).not.toContain("0 of 0");
		expect(page.textContent).toContain("No deliveries have completed 7 days");
		expect(page.querySelector("#cases article")?.textContent).toContain("Unspecified or unrecognized");
		expect(page.querySelector("#cases")?.textContent).toContain("full history");
		expect(page.textContent).toContain("One delivery per provider route");
		expect(page.textContent).toContain("CDN warnings");
	});

	test("a provider action and a not-found page alone do not claim independent removal", async () => {
		const one = await contact();
		one.send(0);
		one.mail(2, { classification: "action_taken" });
		one.check(5, "removed");
		const page = await view();
		const card = page.querySelector("#cases article")!;
		expect(card.textContent).toContain("Acted");
		expect(card.textContent).toContain("Removal unconfirmed");
		expect(card.textContent).not.toContain("Removal observed after");
		expect(card.textContent).not.toContain("Page removed");
	});
});
