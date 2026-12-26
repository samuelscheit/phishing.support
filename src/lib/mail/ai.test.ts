import { describe, expect, test } from "bun:test";

import { AbuseWorker } from "../abuse/worker";
import { AbuseRepository } from "../abuse/repository";
import { createEmailSubmissionFromEml } from "../submissions/email";
import { emailJobKey } from "./queue";
import { mailModel } from "./test_helpers";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { buildMailEvidence, MAX_MAIL_PROMPT_CHARS, parseMail } from "./ai";
import { cleanPrivateInformation } from "./redaction";
import type { WhoISInfo } from "../website/info/info";

useTemporaryDatabase();

const noOriginInfo: WhoISInfo = { ip_rdaps: [] };

test("cleanPrivateInformation redacts recipient address everywhere in attached email", async () => {
	const address = "samuel.scheit@me.com";
	const encoded = Buffer.from(address, "utf-8").toString("base64");
	const eml = [
		"From: Sender <sender@example.test>",
		`To: =?utf-8?B?${encoded}?= <${address}>`,
		"Cc: Samuel Scheit <samuel.scheit@me.com>",
		"Subject: Private recipient",
		"Content-Type: text/plain; charset=utf-8",
		"",
		`Hello ${address}`,
	].join("\r\n");
	const cleaned = cleanPrivateInformation(await parseMail(eml));
	const serialized = JSON.stringify(cleaned);

	expect(cleaned.to).toBe('"[redacted]" <[redacted]>');
	expect(cleaned.to_object?.address).toBe("[redacted]");
	expect(cleaned.to_object?.name).toBe("[redacted]");
	expect(serialized).not.toContain(address);
	expect(serialized).not.toContain(encoded);
	expect(serialized).toContain("[redacted]");
});

test("cleanPrivateInformation redacts MIME encoded recipient headers", async () => {
	const address = "private.person@example.test";
	const encoded = Buffer.from(address, "utf-8").toString("base64");
	const eml = [
		"From: Sender <sender@example.test>",
		"To: =?utf-8?B?" + encoded + "?= <" + address + ">",
		"Subject: test",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Hello " + address,
	].join("\r\n");

	const cleaned = cleanPrivateInformation(await parseMail(eml));
	const serialized = JSON.stringify(cleaned);

	expect(cleaned.to).toBe('"[redacted]" <[redacted]>');
	expect(serialized).not.toContain(address);
	expect(serialized).not.toContain(encoded);
});

test("cleanPrivateInformation redacts VERP bounce addresses, delivery headers, and base64 hints", async () => {
	const address = "svitek.pavel@gmail.com";
	const verp = "bounces+20055169-5bed-svitek.pavel=gmail.com@sgmkt.boostcasino.com";
	const qpVerp = "bounces+20055169-5bed-svitek.pavel=3Dgmail.com@sgmkt.boostcasino.com";
	const hint = Buffer.from(address, "utf-8").toString("base64").replace(/=+$/, "");
	const eml = [
		`Delivered-To: ${address}`,
		`Return-Path: <${verp}>`,
		`Received: from wrqvztnc.outbound-mail.sendgrid.net (wrqvztnc.outbound-mail.sendgrid.net. [149.72.231.44]) by mx.google.com with ESMTPS for <${address}>; Sat, 17 Oct 2026 05:39:07 -0700 (PDT)`,
		`Authentication-Results: mx.google.com; spf=pass (google.com: domain of ${verp} designates 149.72.231.44 as permitted sender) smtp.mailfrom="${verp}"`,
		"From: Loyalty <loyalty@boostcasino.com>",
		`To: ${address}`,
		"Subject: Your account requires immediate attention",
		"Content-Type: text/plain; charset=utf-8",
		"",
		`https://appeal.policy-review.cloud/gate/security?hint=${hint} ${qpVerp}`,
	].join("\r\n");

	const cleaned = cleanPrivateInformation(await parseMail(eml, { getInfo: async () => noOriginInfo }));
	const serialized = JSON.stringify(cleaned);

	expect(serialized).not.toContain("svitek.pavel");
	expect(serialized).not.toContain(hint);
	expect(cleaned.eml).toContain("bounces+20055169-5bed-[redacted]@sgmkt.boostcasino.com");
	expect(cleaned.headers.authentication.spf.mechanism).toContain("bounces+20055169-5bed-[redacted]@sgmkt.boostcasino.com");
});

test("does not treat the sender-controlled From domain as delivery infrastructure", async () => {
	let lookups = 0;
	const mail = await parseMail([
		"From: Displayed Sender <sender@example.test>",
		"To: recipient@example.test",
		"Subject: no transport trace",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Hello",
	].join("\r\n"), {
		getInfo: async () => {
			lookups += 1;
			return noOriginInfo;
		},
	});

	expect(lookups).toBe(0);
	expect(mail.headers.routing.originatingIp).toBeUndefined();
	expect(mail.headers.routing.originatingServer).toBeUndefined();
	expect(mail.whois).toBeUndefined();
});

test("looks up the SMTP origin only when a Received chain supplies one", async () => {
	const lookedUp: string[] = [];
	const mail = await parseMail([
		"Received: from mail.sender.test (mail.sender.test [198.51.100.42]) by mx.example.test with ESMTP; Thu, 11 Sep 2026 10:00:00 +0000",
		"From: Displayed Sender <sender@example.test>",
		"To: recipient@example.test",
		"Subject: traced delivery",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Hello",
	].join("\r\n"), {
		getInfo: async (target) => {
			lookedUp.push(target);
			return noOriginInfo;
		},
	});

	expect(lookedUp).toEqual(["198.51.100.42"]);
	expect(mail.headers.routing.originatingIp).toBe("198.51.100.42");
	expect(mail.headers.routing.originatingServer).toBe("mail.sender.test");
	expect(mail.whois).toEqual(noOriginInfo);
});

describe("email LLM prompt bounding and rate-limit deferral", () => {
	test("bounds oversized email text, inline base64 HTML, headers, URLs, and WHOIS within MAX_MAIL_PROMPT_CHARS without deleting HTML between separate small style blocks", async () => {
		const giantBase64 = "A".repeat(400_000);
		const hugeText = `Urgent invoice https://phish.example/pay\n${"padding text ".repeat(40_000)}`;
		const interveningPhishBody = `<div class="phish">${"Verify your account immediately. ".repeat(30)}<a href="https://phish.example/verify">Verify Now</a></div>`;
		const hugeHtml = `<html><head><style>.a { color: red; }</style></head><body>${interveningPhishBody}<style>.b { color: blue; }</style><style>${"body { color: red; }\n".repeat(1_000)}</style><img src="data:image/png;base64,${giantBase64}"><a href="https://phish.example/pay">Pay Now</a></body></html>`;
		const hugeWhois = {
			ip_rdaps: Array.from({ length: 100 }, (_, i) => ({
				handle: `NET-${i}`,
				remarks: Array.from({ length: 50 }, () => "R".repeat(5_000)),
			})),
		} as unknown as WhoISInfo;

		const mail = await parseMail([
			"From: Billing <billing@phish.example>",
			"To: victim@example.test",
			`Subject: ${"S".repeat(10_000)}`,
			"MIME-Version: 1.0",
			'Content-Type: multipart/alternative; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain; charset=utf-8",
			"",
			hugeText,
			"--b",
			"Content-Type: text/html; charset=utf-8",
			"",
			hugeHtml,
			"--b--",
		].join("\r\n"), { getInfo: async () => hugeWhois });
		mail.whois = hugeWhois;

		const evidence = buildMailEvidence(mail, "B".repeat(100_000));
		expect(evidence.length).toBeLessThanOrEqual(MAX_MAIL_PROMPT_CHARS);
		expect(evidence).toContain("https://phish.example/pay");
		expect(evidence).toContain("https://phish.example/verify");
		expect(evidence).toContain("<style>.a { color: red; }</style>");
		expect(evidence).toContain("<style>.b { color: blue; }</style>");
		expect(evidence).toContain("data:[base64-omitted]");
		expect(evidence).toContain("<style>[omitted]</style>");
		expect(evidence).not.toContain("A".repeat(500));
		expect(evidence).not.toContain("B".repeat(30_000));
	});

	test("permanent HTTP 400 errors mentioning usage limits fail immediately without a cooldown or job retry", async () => {
		const id = await createEmailSubmissionFromEml("From: a@example.test\r\nTo: b@example.test\r\nSubject: Test\r\n\r\nBody");
		const prompts: string[] = [];
		const worker = new AbuseWorker({ mail: {
			analysisClient: mailModel({}, prompts, () => { throw Object.assign(new Error("The usage limit has been reached"), { status: 400 }); }),
			renderMail: async () => { throw new Error("no browser"); },
		} });
		await worker.processOne({ jobTypes: ["analyze_email"] });
		expect(prompts).toHaveLength(1);
		expect((await SubmissionsEntity.get(id))?.status).toBe("failed");
		expect(await AbuseRepository.latestJobByDedupeKey(emailJobKey(id))).toMatchObject({ status: "failed", retryCount: 0 });
	});

	test("a completed but malformed classification cannot be retried from that same output", async () => {
		const id = await createEmailSubmissionFromEml("From: a@example.test\r\nSubject: Test\r\n\r\nBody");
		const worker = new AbuseWorker({ mail: {
			analysisClient: mailModel('{"verdict":'),
			renderMail: async () => Buffer.from("screenshot"),
		} });
		await worker.processOne({ jobTypes: ["analyze_email"] });
		expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "failed", info: expect.stringContaining("Failed to classify email") });
		expect(await AbuseRepository.latestJobByDedupeKey(emailJobKey(id))).toMatchObject({ status: "failed", retryCount: 0 });
		expect(await AbuseRepository.listReportsForSubmission(id)).toEqual([]);
	});
});
