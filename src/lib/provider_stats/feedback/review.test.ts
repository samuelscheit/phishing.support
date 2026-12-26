import { describe, expect, test } from "bun:test";

import { abuseEvents } from "../../abuse/schema";
import { getDb } from "../../db";
import { generateId } from "../../db/ids";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { at } from "../test_helpers";
import { getProviderFeedback } from "./review";
import { contact } from "./review.fixtures";

describe("provider feedback review", () => {
	useTemporaryDatabase();

	test("counts a delivered route once even when a question repeats and the final reply says the provider acted", async () => {
		const one = await contact();
		one.send(1);
		one.ask(2, "Please send a screenshot.");
		one.ask(3, "Please send a screenshot.");
		one.mail(8, { classification: "action_taken" });
		(await contact()).send(2);
		(await contact({ source: "registrar_rdap" })).send(3);
		(await contact({ provider: "other.example" })).send(4);

		const review = await getProviderFeedback({}, at(250));
		expect(review.groups).toHaveLength(3);
		expect(review.groups[0]).toMatchObject({ provider: "synthetic.example", role: "host", deliveries: 2, requests: 1 });
		expect(review.selected?.cases).toContainEqual(expect.objectContaining({
			reportId: one.reportId, requestedAt: at(2), verdict: "action_taken", decisionAt: at(8),
		}));
	});

	test("omits bounces and pending routes, dates a resend from its success and a form from its filing", async () => {
		const bounced = await contact({ status: "delivery_failed" });
		const retry = await contact();
		for (const attempt of [bounced, retry]) {
			attempt.mail(1, { direction: "outbound", status: "failed", kind: "report" });
			attempt.mail(2, { kind: "bounce", classification: "bounce" });
		}
		retry.send(10);
		retry.send(11);
		await contact({ status: "queued" });
		const form = await contact({ form: true, status: "submitted" });
		form.file(7);
		form.ask(9, "Please supply a URL.");

		const review = await getProviderFeedback({}, at(250));
		expect(review.groups.map(({ channel, deliveries }) => [channel, deliveries])).toEqual([["provider_submission", 1], ["email", 1]]);
		expect(review.selected?.cases[0]?.sentAt).toEqual(at(7));
		const email = await getProviderFeedback({ group: review.groups[1]!.id }, at(250));
		expect(email.selected?.cases[0]).toMatchObject({ routeId: retry.routeId, sentAt: at(10) });
	});

	test("counts a delivered false positive once, excluding duplicate merges, contacts canceled before delivery and correction correspondence", async () => {
		const retracted = await contact({ canceled: true });
		retracted.send(1);
		retracted.withdraw(9);
		retracted.withdraw(11);
		retracted.ask(10, "A question about the correction.");
		const duplicate = await contact({ canceled: true });
		duplicate.send(1);
		duplicate.withdraw(5, "report.merged_into");
		const unsent = await contact({ canceled: true, status: "canceled" });
		unsent.withdraw(8);
		unsent.mail(8, { kind: "report", direction: "outbound", status: "sent", correlationKey: `retraction:${unsent.routeId}` });
		(await contact()).send(3);

		const review = await getProviderFeedback({}, at(250));
		expect(review.selected?.group).toMatchObject({ deliveries: 2, requests: 0, withdrawals: 1 });
		expect(review.selected?.cases).toContainEqual(expect.objectContaining({ reportId: retracted.reportId, withdrawnAt: at(9) }));
	});

	test("withdrawn reports need evidence of prior delivery even if the current route status still says submitted", async () => {
		const stale = await contact({ canceled: true, status: "submitted" });
		stale.withdraw(4);
		stale.file(5);
		stale.ask(6, "Please clarify the withdrawal.");
		const { groups, selected } = await getProviderFeedback({}, at(250));
		expect(groups).toEqual([]);
		expect(selected).toBeUndefined();
	});

	test("an uncorrelated bounce on a withdrawn report is never counted as delivered or as a false-positive withdrawal", async () => {
		const db = await getDb();
		const bounced = await contact({ canceled: true, status: "canceled" });
		bounced.send(1);
		bounced.mail(2, { kind: "bounce", classification: "bounce" });
		db.insert(abuseEvents).values([
			{ id: generateId(), reportId: bounced.reportId, routeId: bounced.routeId, eventType: "route.status_changed", data: { to: "awaiting_provider_reply" }, createdAt: at(1) },
			{ id: generateId(), reportId: bounced.reportId, routeId: bounced.routeId, eventType: "route.status_changed", data: { to: "provider_rejected" }, createdAt: at(2) },
			{ id: generateId(), reportId: bounced.reportId, routeId: bounced.routeId, eventType: "route.status_changed", data: { to: "canceled" }, createdAt: at(5) },
		]).run();
		bounced.withdraw(5);

		const { groups, selected } = await getProviderFeedback({}, at(250));
		expect(groups).toEqual([]);
		expect(selected).toBeUndefined();
	});

	test("several deliveries for one report do not inflate independent samples, recurring topics or the number of withdrawals", async () => {
		const owner = await contact();
		owner.send(0);
		owner.ask(1, "Please supply a URL.");
		for (let index = 1; index < 5; index++) {
			const route = await contact({ owner });
			route.send(index);
			route.ask(index + 1, "Please supply a URL.");
		}
		owner.check(8, "host_suspended");
		const initial = await getProviderFeedback({}, at(250));
		expect(initial.selected?.topics).toEqual([{ topic: "url", deliveries: 5, reports: 1 }]);
		expect(initial.selected?.periods[0]).toMatchObject({ delivered: 5, requests: 5, per100: undefined, medianMinutes: undefined });
		owner.withdraw(10);
		const withdrawn = await getProviderFeedback({}, at(250));
		expect(withdrawn.selected?.group.withdrawals).toBe(1);
		expect(withdrawn.selected?.periods[0]).toMatchObject({ withdrawals: 1, removed: 0 });
	});

	test("finds recurring topics across reports, counts each topic once per delivery and ignores quoted evidence and ordinary replies", async () => {
		const one = await contact();
		one.send(0);
		one.ask(1, "Please attach a screenshot.\n\n> Headers and a URL were supplied.");
		one.ask(2, "Please attach a screenshot.");
		one.ask(3, "Please send the exact URL as well.");
		one.mail(5, { classification: "acknowledged", textBody: "Thank you for the logs." });
		const two = await contact();
		two.send(1);
		two.ask(3, "<p>Bitte einen Bildschirmfoto-Nachweis senden.</p>");
		const unknown = await contact();
		unknown.send(1);
		unknown.ask(2, "Please clarify.");
		const other = await contact({ source: "registrar_rdap" });
		other.send(1);
		other.ask(3, "Please include the original email headers.");

		const { selected } = await getProviderFeedback({}, at(250));
		expect(selected?.group.requests).toBe(3);
		expect(selected?.topics).toEqual([
			{ topic: "screenshot", deliveries: 2, reports: 2 },
			{ topic: "other", deliveries: 1, reports: 1 },
			{ topic: "url", deliveries: 1, reports: 1 },
		]);
		expect(selected?.cases.find((entry) => entry.routeId === one.routeId)?.topics).toEqual(["screenshot", "url"]);
		expect(JSON.stringify(selected)).not.toContain("Please attach");
	});

	test("recognizes concrete requests in subject-only messages and ignores topic words that occur only inside links", async () => {
		const one = await contact();
		one.send(0);
		one.mail(1, { classification: "needs_more_information", subject: "Please include the IP address and web address." });
		one.ask(2, "Please specify the timestamp. https://help.example/screenshot/logs");
		const { selected } = await getProviderFeedback({}, at(250));
		expect(selected?.cases[0]?.topics).toEqual(["url", "technical", "time"]);
	});

	test("times the first independent removal after delivery and shows the latest check separately, even if the site responds again", async () => {
		const one = await contact();
		one.send(10);
		one.mail(11, { classification: "action_taken" });
		one.check(12, "cdn_blocked");
		one.check(13, "backend_down");
		one.check(17, "host_suspended");
		one.check(20, "domain_gone");
		one.check(23, "online");
		const stale = await contact();
		stale.check(9, "domain_suspended");
		stale.send(10);
		stale.check(11, "domain_suspended");
		const unverified = await contact();
		unverified.send(0);
		unverified.mail(1, { classification: "action_taken" });
		unverified.check(3, "unreachable");
		unverified.check(78, "persistently_unreachable");
		unverified.check(300, "host_suspended");
		const unseen = await contact();
		unseen.send(9);
		unseen.check(8, "online");
		const { selected } = await getProviderFeedback({}, at(250));
		const byReport = new Map(selected?.cases.map((entry) => [entry.reportId, entry]));
		expect(byReport.get(one.reportId)).toMatchObject({
			removedAt: at(17), removalMinutes: 420, latestCheck: { state: "online", checkedAt: at(23) },
		});
		expect(byReport.get(stale.reportId)?.alreadyRemoved).toBe(true);
		expect(byReport.get(stale.reportId)?.removedAt).toBeUndefined();
		expect(byReport.get(unverified.reportId)?.removedAt).toBeUndefined();
		expect(byReport.get(unverified.reportId)?.latestCheck?.state).toBe("persistently_unreachable");
		expect(byReport.get(unseen.reportId)?.latestCheck).toBeUndefined();
	});

	test("a response alone between an earlier removal and a later delivery cannot start a second removal clock", async () => {
		const one = await contact();
		one.check(1, "domain_suspended");
		one.check(3, "online");
		one.send(5);
		one.check(8, "host_suspended");
		const { selected } = await getProviderFeedback({}, at(250));
		expect(selected?.cases[0]?.alreadyRemoved).toBe(true);
		expect(selected?.periods[0]).toMatchObject({ delivered: 1, checked: 1, removed: 0 });
	});

	test("splits by delivery at UTC midnight and compares complete seven-day windows with check coverage and sample sizes", async () => {
		for (const hour of [1, 2, 3, 4, 5]) {
			const before = await contact();
			before.send(hour);
			before.check(hour + 1, "online");
			before.check(hour + 2 * hour, "domain_suspended");
			if (hour <= 2) before.ask(hour + 168, "Evidence requested.");
			if (hour === 3) before.ask(hour + 169, "Late request.");
		}
		const after = await contact({ canceled: true });
		after.send(24);
		after.ask(25, "Please supply more details.");
		after.withdraw(28);
		after.check(30, "domain_gone");
		const sparse = await contact();
		sparse.send(25);
		sparse.check(26, "cdn_blocked");
		sparse.check(194, "host_suspended");
		const justComplete = await contact();
		justComplete.send(32);
		justComplete.check(200, "host_suspended");
		const immature = await contact();
		immature.send(33);
		immature.ask(34, "Please clarify.");
		immature.check(35, "host_suspended");

		const { selected } = await getProviderFeedback({ change: "2026-01-02" }, at(200));
		expect(selected?.periods).toEqual([
			{ period: "before", delivered: 5, waiting: 0, requests: 2, topicRequests: { other: 2 }, per100: 40, checked: 5, removed: 5, medianMinutes: 360, withdrawals: 0 },
			{ period: "after", delivered: 3, waiting: 1, requests: 1, topicRequests: { other: 1 }, per100: undefined, checked: 2, removed: 1, medianMinutes: undefined, withdrawals: 1 },
		]);
		expect(selected?.group).toMatchObject({ deliveries: 9, requests: 5, withdrawals: 1 });
	});

	test("a malformed, repeated, impossible or future change date cannot create a misleading split, and a missing group never substitutes another", async () => {
		(await contact()).send(0);
		const now = new Date("2028-03-01T04:30:00Z");
		for (const change of ["2026-02-29", "2028-03-02", "2028-02-20T12:00Z", "bad", ["2028-01-01", "2028-02-01"]]) {
			const { selected } = await getProviderFeedback({ change }, now);
			expect(selected?.invalidChange).toBe(true);
			expect(selected?.periods).toMatchObject([{ period: "all", delivered: 1 }]);
		}
		const valid = await getProviderFeedback({ change: "2028-02-29" }, now);
		expect(valid.selected?.change).toBe("2028-02-29");
		expect(valid.selected?.periods[1]).toMatchObject({ delivered: 0, per100: undefined, medianMinutes: undefined });
		expect((await getProviderFeedback({ group: "missing" }, now)).selected).toBeUndefined();
	});

	test("browsing one topic, side of the pilot or page keeps the whole comparison, including cases with no question", async () => {
		for (let hour = 1; hour <= 27; hour++) {
			const entry = await contact();
			entry.send(hour);
			if (hour <= 26) entry.ask(hour + 1, "Please supply a screenshot.");
		}
		const params = { show: "screenshot", change: "2026-01-02" };
		const { selected } = await getProviderFeedback({ ...params, page: "99" }, at(300));
		expect(selected).toMatchObject({ page: 2, pageCount: 2, total: 26, show: "screenshot" });
		expect(selected?.cases.map((entry) => entry.sentAt)).toEqual([at(1)]);
		expect(selected?.periods.map((period) => [period.delivered, period.requests])).toEqual([[23, 23], [4, 3]]);
		const after = await getProviderFeedback({ ...params, period: "after" }, at(300));
		expect(after.selected?.cases.map((entry) => entry.sentAt)).toEqual([at(26), at(25), at(24)]);
		const other = await getProviderFeedback({ show: "no-request", page: "-1" }, at(300));
		expect(other.selected?.cases.map((entry) => entry.sentAt)).toEqual([at(27)]);
		expect((await getProviderFeedback({ show: "withdrawn" }, at(300))).selected?.cases).toEqual([]);
	});

	test("shows only the evidence recorded on the sent original and sent answers after the request, without exposing raw correspondence", async () => {
		const one = await contact();
		const image = one.attachment("image/png");
		const pdf = one.attachment("application/pdf");
		const eml = one.attachment("message/rfc822");
		one.attachment("application/json", "user_evidence_original");
		const sent = { kind: "report", direction: "outbound", status: "sent" } as const;
		one.mail(0, { ...sent, status: "failed", attachmentArtifactIds: [pdf] });
		one.mail(1, { ...sent, textBody: "https://case.example/exact\nprivate-contact@example.test", attachmentArtifactIds: [eml] });
		one.mail(2, { ...sent, correlationKey: "follow-up:1", attachmentArtifactIds: [pdf] });
		one.ask(3, "Please supply the screenshot");
		one.mail(4, { ...sent, status: "pending", correlationKey: "decision-follow-up:1:pending", attachmentArtifactIds: [pdf] });
		one.mail(5, { ...sent, status: "failed", correlationKey: "decision-follow-up:1:failed", attachmentArtifactIds: [pdf] });
		one.mail(6, { ...sent, correlationKey: "decision-follow-up:1:more", textBody: "Attached.", attachmentArtifactIds: [image] });
		one.mail(7, { ...sent, correlationKey: "host-move:1", attachmentArtifactIds: [pdf] });

		const { selected } = await getProviderFeedback({}, at(250));
		expect(selected?.cases[0]?.initial).toEqual({ text: true, exactUrl: true, files: ["Email message"] });
		expect(selected?.cases[0]?.answers).toEqual([{ sentAt: at(6), text: true, exactUrl: false, files: ["Image"] }]);
		expect(JSON.stringify(selected)).not.toMatch(/private-contact|private-name|case\.example/);
	});

	test("an adjacent path or different query on the same host is not evidence that the reported URL was supplied", async () => {
		const one = await contact();
		const sent = { kind: "report", direction: "outbound", status: "sent" } as const;
		one.mail(0, { ...sent, textBody: "https://case.example/exactly and https://case.example/exact?other" });
		one.ask(1, "Please specify the full link.");
		one.mail(2, { ...sent, correlationKey: "follow-up:1", textBody: "See <https://case.example/exact>." });
		const { selected } = await getProviderFeedback({}, at(250));
		expect(selected?.cases[0]?.initial).toMatchObject({ exactUrl: false });
		expect(selected?.cases[0]?.answers[0]?.exactUrl).toBe(true);
	});

	test("form evidence distinguishes the recorded submission files from later supplements, missing metadata and another route's files", async () => {
		const form = await contact({ form: true, status: "submitted" });
		const unknown = await contact({ form: true, status: "submitted" });
		form.file(1);
		unknown.file(2);
		form.attachment("application/pdf", "provider_submission_attachment");
		const image = form.attachment("image/png", "outbound_provider_attachment");
		const unrelated = unknown.attachment("application/json", "outbound_provider_attachment");
		form.ask(3, "Please supply more evidence.");
		form.mail(4, {
			kind: "provider_form", direction: "outbound", status: "sent", correlationKey: "decision-follow-up:1:supplement required",
			attachmentArtifactIds: [image, "missing", unrelated],
		});
		const { selected } = await getProviderFeedback({}, at(250));
		const entry = selected?.cases.find((item) => item.routeId === form.routeId);
		expect(entry?.initial).toEqual({ files: ["PDF"] });
		expect(entry?.answers).toEqual([{ sentAt: at(4), text: false, exactUrl: false, files: ["Image", "Unknown file", "Unknown file"] }]);
		expect(selected?.cases.find((item) => item.routeId === unknown.routeId)?.initial).toBeUndefined();
	});

	test("a replay of the same provider message cannot invent a new topic or reopen a settled decision", async () => {
		const one = await contact();
		one.send(0);
		const question = { classification: "needs_more_information", messageId: "<question@synthetic.example>" } as const;
		one.mail(2, { ...question, textBody: "Please supply a URL." });
		one.mail(3, { classification: "action_taken" });
		one.mail(4, { ...question, textBody: "Please supply a URL. Gateway logs." });
		one.mail(5, { ...question, messageId: null, textBody: "Please supply a URL.\n\n> Screenshot." });
		const { selected } = await getProviderFeedback({}, at(250));
		expect(selected?.cases[0]).toMatchObject({ topics: ["url"], requestedAt: at(2), verdict: "action_taken", decisionAt: at(3) });
	});

	test("includes independent content checks between scheduled visits and keeps a clean replacement separate from a confirmed recurrence", async () => {
		const db = await getDb();
		for (const verdict of ["not_malicious", "served"]) {
			const entry = await contact();
			entry.send(1);
			db.insert(abuseEvents).values([["unverified", "host_suspended", 2], [verdict, "online", 4]].map(([outcome, state, hour]) => ({
				id: generateId(), reportId: entry.reportId, targetId: entry.targetId, eventType: "site.content_verified",
				data: { tier: "fetch", verdict: outcome, state, checkedAt: at(Number(hour)).toISOString() }, createdAt: at(Number(hour)),
			}))).run();
		}
		const { selected } = await getProviderFeedback({}, at(250));
		expect(selected?.cases).toContainEqual(expect.objectContaining({
			removedAt: at(2), latestCheck: { checkedAt: at(4), state: "online", content: "replaced" },
		}));
		expect(selected?.cases).toContainEqual(expect.objectContaining({
			removedAt: at(2), recurrenceAt: at(4), latestCheck: { checkedAt: at(4), state: "online", content: "harmful" },
		}));
	});

	test("only a move confirmed to serve the reported content can establish recurrence after removal", async () => {
		const db = await getDb();
		for (const content of ["served", "unknown"]) {
			const entry = await contact();
			entry.send(1);
			entry.check(2, "host_suspended");
			entry.check(4, "online");
			db.insert(abuseEvents).values({
				id: generateId(), reportId: entry.reportId, targetId: entry.targetId, eventType: "site.host_moved", createdAt: at(4),
				data: {
					key: String(entry.targetId), targetId: String(entry.targetId), at: at(4).toISOString(), since: at(2).toISOString(),
					kind: "new_network", from: { name: "One", addresses: [] }, to: { name: "Two", addresses: [] }, content,
					evidence: { url: "https://case.example/exact", state: "online", httpStatus: 200, kitFiles: [] },
				},
			}).run();
		}
		const { selected } = await getProviderFeedback({}, at(250));
		expect(selected?.cases.filter((entry) => entry.recurrenceAt).map((entry) => entry.recurrenceAt)).toEqual([at(4)]);
		expect(JSON.stringify(selected)).not.toContain("case.example");
	});
});
