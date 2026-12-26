import { expect, test } from "bun:test";

import { AbuseRepository } from "@/lib/abuse/repository";
import { retractSubmission } from "@/lib/abuse/retraction/retract";
import { confirmedCase } from "@/lib/campaign/test_sites";
import { getDb } from "@/lib/db";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { CONTENT_VERIFIED_EVENT } from "@/lib/liveness/content";
import { HOST_MOVED_EVENT } from "@/lib/liveness/moves";
import { recordSiteCheck } from "@/lib/liveness/repository";
import type { SiteCheckState } from "@/lib/liveness/schema";
import { parseMail } from "@/lib/mail/ai";
import { confirmCaseUpdates, requestCaseUpdates, unsubscribeCaseUpdates } from "./subscriptions";
import { actionToken, mailbox } from "./testing";
import { processNotifications } from "./worker";

useTemporaryDatabase();

const submissionId = 901n;
const url = "https://observed.example.org/private-path";
const email = "subscriber@example.test";

async function siteCase() {
	const [site] = await confirmedCase(submissionId, { url });
	const [target] = await AbuseRepository.listTargets(site!.reportId);
	const owner = { reportId: site!.reportId, targetId: target!.id };
	const at = (hours: number) => new Date(target!.createdAt.getTime() + hours * 3_600_000);
	const observe = (state: SiteCheckState, hour: number) => recordSiteCheck(owner, {
		url, state, checkedAt: at(hour), resolvedAddresses: [], domainStatuses: [],
	});
	return { owner, at, observe };
}

async function subscription(now: Date, id = submissionId) {
	const { messages, transport } = mailbox();
	await requestCaseUpdates({ submissionId: id, email, locale: "en", source: "192.0.2.1", now });
	const poll = (when: Date) => processNotifications({ now: when, from: "updates@example.test", transport });
	await poll(now);
	const confirm = (when: Date) => confirmCaseUpdates(actionToken(messages[0]!.text, "confirm"), when);
	return { poll, messages, confirm };
}

test("a confirmed removal reaches a verified subscriber only once, with a safe case link and working opt-out", async () => {
	const { at, observe } = await siteCase();
	const { poll, messages, confirm } = await subscription(at(0));
	await observe("cdn_blocked", 1);
	await poll(at(1));
	expect(messages).toHaveLength(1);
	expect(await confirm(at(1))).toBeTrue();
	await poll(at(1));
	expect(messages).toHaveLength(1);
	await observe("host_suspended", 2);
	await Promise.all([poll(at(2)), poll(at(2))]);
	await observe("domain_gone", 3);
	await poll(at(3));
	expect(messages).toHaveLength(2);
	expect(messages[1]!.to).toBe(email);
	expect(messages[1]!.subject).toMatch(/removal/i);
	expect(messages[1]!.text).toContain("/submissions/901");
	expect(messages[1]!.text).not.toContain("observed.example.org");
	expect(messages[1]!.text).not.toContain("#confirm=");
	await unsubscribeCaseUpdates(actionToken(messages[1]!.text, "unsubscribe"));
	await observe("online", 4);
	await poll(at(4));
	expect(messages).toHaveLength(2);
});

test("a responding address changes verification, while only confirmed harmful content warrants a recurrence message", async () => {
	const { owner, at, observe } = await siteCase();
	const { poll, messages, confirm } = await subscription(at(0));
	await confirm(at(0));
	await observe("online", 1);
	await poll(at(1));
	expect(messages).toHaveLength(1);
	await observe("host_suspended", 2);
	await poll(at(2));
	await observe("online", 3);
	await poll(at(3));
	await observe("redirected", 4);
	await poll(at(4));
	expect(messages).toHaveLength(3);
	expect(messages[2]!.subject).toMatch(/verification changed/i);
	expect(messages[2]!.text).not.toMatch(/harmful content (is back|has returned)/i);
	const verify = async (verdict: "not_malicious" | "changed_malicious", hour: number) => {
		await AbuseRepository.appendEvent({ ...owner, eventType: CONTENT_VERIFIED_EVENT, data: {
			url, verdict, state: "online", checkedAt: at(hour).toISOString(),
			tier: "analysis", finding: verdict === "changed_malicious" ? "phishing" : "benign", reason: "Synthetic evidence",
		} });
		await poll(at(hour));
	};
	await verify("not_malicious", 5);
	expect(messages).toHaveLength(3);
	await verify("changed_malicious", 6);
	await verify("changed_malicious", 7);
	expect(messages).toHaveLength(4);
	expect(messages[3]!.subject).toMatch(/harmful content confirmed again/i);
	await observe("host_suspended", 8);
	await poll(at(8));
	expect(messages).toHaveLength(5);
	expect(messages[4]!.subject).toMatch(/removal/i);
});

test("a correction supersedes a pending removal retry and never promises that a provider reversed its action", async () => {
	const { at, observe } = await siteCase();
	const { poll, messages, confirm } = await subscription(at(0));
	await confirm(at(0));
	await observe("host_suspended", 1);
	let refused = false;
	await processNotifications({ now: at(1), from: "updates@example.test", transport: {
		async sendMail() {
			refused = true;
			throw { responseCode: 451 };
		},
	} });
	expect(refused).toBeTrue();
	await SubmissionsEntity.update(submissionId, {
		status: "retracted",
		verdictOverride: { verdict: "insufficient_evidence", at: at(2).toISOString(), reason: "Private details at https://case.example.test/" },
	});
	await poll(at(2));
	await poll(at(3));
	expect(messages).toHaveLength(2);
	expect(messages[1]!.subject).toMatch(/correction/i);
	expect(messages[1]!.text).not.toMatch(/case\.example\.test|reinstated|every provider|safe to visit/i);
});

test("only an inconclusive visit without remaining automatic attempts invites existing, non-sensitive public details", async () => {
	const now = new Date();
	const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000);
	const website = { url, unfinishedFlow: "Visit https://untrusted.example.test/ now" };
	await SubmissionsEntity.create({
		id: submissionId, kind: "website", dedupeKey: "incomplete", status: "failed",
		data: { kind: "website", website: { ...website, autoRetry: { reason: "still checking", attempts: 1, nextAttemptAt: at(1).toISOString() } } },
	});
	const { messages, poll, confirm } = await subscription(now);
	await confirm(now);
	await poll(now);
	expect(messages).toHaveLength(1);
	await SubmissionsEntity.update(submissionId, { data: { kind: "website", website } });
	await poll(at(1));
	await poll(at(2));
	expect(messages).toHaveLength(2);
	expect(messages[1]!.subject).toMatch(/more information/i);
	const { text } = messages[1]!;
	expect(text).toContain("public");
	expect(text).toContain("Do not revisit");
	expect(text).toContain("passwords");
	expect(text).not.toContain("untrusted.example.test");
	expect(text).not.toContain("private-path");
});

test("the verified contact keeps the chosen language even if someone requests updates for the same address again", async () => {
	const { at, observe } = await siteCase();
	const { messages, transport } = mailbox();
	const poll = (hour: number) => processNotifications({ now: at(hour), from: "updates@example.test", transport });
	const request = { submissionId, email, source: "192.0.2.1" };
	await requestCaseUpdates({ ...request, locale: "de", now: at(0) });
	await poll(0);
	expect(messages[0]!.subject).toMatch(/bestätigen/i);
	expect(messages[0]!.text).toContain("?lang=de#confirm=");
	expect(await confirmCaseUpdates(actionToken(messages[0]!.text, "confirm"), at(0))).toBeTrue();
	await requestCaseUpdates({ ...request, locale: "en", now: at(25) });
	await observe("host_suspended", 26);
	await poll(26);
	expect(messages).toHaveLength(2);
	expect(messages[1]!.text).toContain("/submissions/901?lang=de");
	expect(messages[1]!.text).toContain("abmelden");
	expect(messages[1]!.subject).toMatch(/Abschaltung/i);
});

test("an ambiguous delivery cannot replay when an intervening response is followed by the same removal episode", async () => {
	const { at, observe } = await siteCase();
	const { messages, poll, confirm } = await subscription(at(0));
	await confirm(at(0));
	await observe("host_suspended", 1);
	let attempted = false;
	await processNotifications({ now: at(1), from: "updates@example.test", transport: {
		async sendMail() {
			attempted = true;
			throw new Error("Uncertain acceptance");
		},
	} });
	expect(attempted).toBeTrue();
	await observe("online", 2);
	await poll(at(2));
	await observe("host_suspended", 3);
	await poll(at(3));
	await observe("redirected", 4);
	await poll(at(4));
	expect(messages.slice(1).map(({ subject }) => subject)).toEqual(["Verification changed"]);
});

test("one unreadable case defers its own updates without sending a change or blocking other cases", async () => {
	const { at, observe } = await siteCase();
	const other = 902n;
	await SubmissionsEntity.create({ id: other, kind: "email", data: { kind: "email" }, dedupeKey: "later-case" });
	const { messages, poll, confirm } = await subscription(at(0));
	await confirm(at(0));
	await observe("host_suspended", 1);
	await poll(at(1));
	expect(messages.at(-1)!.subject).toMatch(/removal/i);
	await requestCaseUpdates({ submissionId: other, email, locale: "en", source: "192.0.2.1", now: at(1) });
	await poll(at(1));
	await confirmCaseUpdates(actionToken(messages.at(-1)!.text, "confirm"), at(2));
	await SubmissionsEntity.update(other, {
		status: "retracted", verdictOverride: { verdict: "benign", at: at(2).toISOString(), reason: "Synthetic correction" },
	});
	// Simulate damaged historical JSON in the earlier case, outside the notification API.
	(await getDb()).$client.query("UPDATE submissions SET data = ? WHERE id = ?").run("{", submissionId);
	await poll(at(3));
	expect(messages.slice(3).map(({ subject }) => subject)).toEqual(["Correction to a case report"]);
});

test("if another subscriber already restarted the analysis, later recipients get no stale request for evidence", async () => {
	const now = new Date();
	await SubmissionsEntity.create({
		id: submissionId, kind: "website", dedupeKey: "incomplete", status: "failed",
		data: { kind: "website", website: { url, unfinishedFlow: "Could not finish the check" } },
	});
	const { messages, transport } = mailbox();
	for (const recipient of [email, "second@example.test"]) {
		await requestCaseUpdates({ submissionId, email: recipient, locale: "en", source: "192.0.2.1", now });
	}
	await processNotifications({ now, transport, from: "updates@example.test" });
	for (const message of messages) {
		expect(await confirmCaseUpdates(actionToken(message.text, "confirm"), now)).toBeTrue();
	}
	await processNotifications({ now, from: "updates@example.test", transport: {
		async sendMail(mail) {
			await transport.sendMail(mail);
			await SubmissionsEntity.update(submissionId, { status: "running" });
			return {};
		},
	} });
	expect(messages.slice(2).map(({ subject }) => subject)).toEqual(["More information could help"]);
});

test("a verified subscription expires after the promised year and cannot be revived by the old link", async () => {
	const { at, observe } = await siteCase();
	const { messages, poll, confirm } = await subscription(at(0));
	expect(await confirm(at(0))).toBeTrue();
	await observe("host_suspended", 365 * 24);
	await poll(at(365 * 24));
	expect(messages).toHaveLength(1);
	expect(await confirm(at(365 * 24 + 1))).toBeFalse();
});

test("a site-only correction is reported once without withdrawing the other findings or quoting the operator", async () => {
	const { at } = await siteCase();
	const { poll, messages, confirm } = await subscription(at(0));
	await confirm(at(0));
	await poll(at(1));
	const decision = {
		submissionId, sites: ["example.org"], notLegitimate: true,
		reason: "Synthetic operator-reviewed explanation about a single site",
	};
	const offline = {
		now: () => at(2), providerFor: () => undefined,
		send: async () => { throw new Error("No provider routes in this fixture"); },
	};
	const outcome = await retractSubmission(decision, offline);
	expect(outcome.reports).toHaveLength(1);
	expect(outcome.cases).toHaveLength(0);
	await poll(at(2));
	await retractSubmission(decision, offline);
	await poll(at(3));
	expect(messages).toHaveLength(2);
	expect(messages[1]!.subject).toMatch(/correction/i);
	expect(messages[1]!.text).not.toContain(decision.reason);
	expect(messages[1]!.text).not.toContain("disregard the original assessment");
});

test("an email subscription waits for all its links and sends only the parent case, with no email contents or original recipients", async () => {
	const { at, observe } = await siteCase();
	const mail = await parseMail("To: target@example.test\r\nSubject: Private subject\r\n\r\nSynthetic message");
	const parent = await SubmissionsEntity.create({
		id: 902n, kind: "email", status: "reported", dedupeKey: "email-with-links",
		data: { kind: "email", email: { ...mail, linkedWebsites: [{ url, error: "Still pending" }] } },
	});
	const { messages, poll, confirm } = await subscription(at(0), parent);
	await confirm(at(0));
	await observe("host_suspended", 1);
	await poll(at(1));
	expect(messages).toHaveLength(1);
	await SubmissionsEntity.update(parent, {
		data: { kind: "email", email: { ...mail, linkedWebsites: [{ url, submissionId: String(submissionId) }] } },
	});
	await poll(at(2));
	expect(messages).toHaveLength(2);
	expect(messages[1]!.envelope.to).toEqual([email]);
	expect(messages[1]!.text).toContain("/submissions/902");
	expect(messages[1]!.text).not.toMatch(/target@example\.test|observed\.example\.org|Private subject|\/submissions\/901/);
});

test("leaving a shared report sends one correction to that case only", async () => {
	const { at } = await siteCase();
	const joined = 903n;
	await confirmedCase(joined, { url });
	const { poll, messages, confirm } = await subscription(at(0), joined);
	expect(await confirm(at(0))).toBeTrue();
	await requestCaseUpdates({ submissionId, email: "owner@example.test", locale: "en", source: "192.0.2.1", now: at(0) });
	await poll(at(0));
	expect(await confirmCaseUpdates(actionToken(messages.at(-1)!.text, "confirm"), at(0))).toBeTrue();
	await poll(at(1));
	const outcome = await retractSubmission({
		submissionId: joined, sites: ["example.org"], notLegitimate: true, reason: "Synthetic correction of a joined report",
	}, {
		now: () => at(2), providerFor: () => undefined,
		send: async () => { throw new Error("No provider routes in this fixture"); },
	});
	expect(outcome.leftReports).toHaveLength(1);
	await poll(at(2));
	await poll(at(3));
	expect(messages.slice(2).map(({ subject, to }) => ({ subject, to }))).toEqual([{ subject: "Correction to a case report", to: email }]);
});

test("a routine plain liveness check does not cancel a queued recurrence notification or erase a host-move recurrence", async () => {
	const { owner, at, observe } = await siteCase();
	const { poll, messages, confirm } = await subscription(at(0));
	await confirm(at(0));
	await observe("host_suspended", 1);
	await poll(at(1));
	expect(messages).toHaveLength(2);
	expect(messages[1]!.subject).toMatch(/removal/i);

	// Case A: verified recurrence gets queued, temporary SMTP failure leaves it queued,
	// then a plain online check runs before retry — notification must survive and deliver.
	await AbuseRepository.appendEvent({
		...owner,
		eventType: CONTENT_VERIFIED_EVENT,
		data: {
			url,
			verdict: "served",
			state: "online",
			checkedAt: at(2).toISOString(),
			tier: "fetch",
			matches: [{ kind: "page_body", sha256: "a".repeat(64), url }],
		},
	});
	let refused = false;
	await processNotifications({
		now: at(2),
		from: "updates@example.test",
		transport: {
			async sendMail() {
				refused = true;
				throw { responseCode: 451 };
			},
		},
	});
	expect(refused).toBeTrue();
	await observe("online", 3);
	await poll(at(3));
	expect(messages).toHaveLength(3);
	expect(messages[2]!.subject).toMatch(/harmful content confirmed again/i);

	// Case B: removed again, then host_moved (served) followed by a plain online check before polling.
	await observe("host_suspended", 4);
	await poll(at(4));
	expect(messages).toHaveLength(4);
	expect(messages[3]!.subject).toMatch(/removal/i);
	await AbuseRepository.appendEvent({
		...owner,
		eventType: HOST_MOVED_EVENT,
		data: {
			key: `${owner.targetId}:host-a->host-b`,
			targetId: String(owner.targetId),
			at: at(5).toISOString(),
			since: at(4).toISOString(),
			kind: "new_network",
			from: { name: "Host A", addresses: ["198.51.100.1"] },
			to: { name: "Host B", asn: 64512, addresses: ["203.0.113.10"] },
			content: "served",
			evidence: { url, state: "online", httpStatus: 200, kitFiles: [] },
		},
	});
	await observe("online", 6);
	await poll(at(6));
	expect(messages).toHaveLength(5);
	expect(messages[4]!.subject).toMatch(/harmful content confirmed again/i);
});
