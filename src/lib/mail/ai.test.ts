import { describe, expect, test } from "bun:test";

import type { AnalysisClient } from "../analysis/run";
import { ArtifactsEntity } from "../db/entities/artifacts";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { LlmRateLimitedError, WAITING_FOR_AI_RATE_LIMIT_INFO } from "../openai/rate_limit";
import { analyzeMail, buildMailEvidence, MAX_MAIL_PROMPT_CHARS, parseMail } from "./ai";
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

	test("waits out transient LLM 429 cooldowns instead of failing the submission, without duplicating evidence artifacts", async () => {
		const id = 392_345_927_421_005_913n;
		const eml = [
			"From: Alerts <alerts@example.test>",
			"To: user@example.test",
			"Subject: Regular newsletter",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Hello, this is a benign newsletter.",
		].join("\r\n");
		await SubmissionsEntity.create({ id, kind: "email", data: { kind: "email" }, dedupeKey: `email:429-test-${id}`, status: "running" });

		let call = 0;
		const sleeps: number[] = [];
		const statusesWhileSleeping: Array<{ status?: string; info?: string | null }> = [];
		let fakeNow = Date.parse("2026-12-22T12:00:00Z");
		const analysisClient = {
			responses: {
				create: async (options: { text?: unknown }) => {
					call++;
					// Fail the first analysis attempt with a gateway 429 cooldown, then succeed on both stages.
					if (call <= 3) {
						throw Object.assign(
							new Error('HTTP 429: {"detail":"all adapters are in cooldown; retry in 60s; next reset at 2026-12-22T12:15:00Z"}'),
							{ status: 429 },
						);
					}
					const text = options.text ? JSON.stringify({ verdict: "benign", takedownSites: [] }) : "Benign newsletter.";
					return (async function* () {
						yield {
							type: "response.completed",
							response: { id: `resp-${call}`, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { total_tokens: 10 } },
						};
					})();
				},
			},
		} as unknown as AnalysisClient;

		await analyzeMail(eml, id, { reporterToldNotPhishing: true }, {
			analysisClient,
			renderMail: async () => Buffer.from("fake-png"),
			now: () => fakeNow,
			sleep: async (ms) => {
				sleeps.push(ms);
				const current = await SubmissionsEntity.get(id);
				statusesWhileSleeping.push({ status: current?.status, info: current?.info });
				fakeNow += ms;
			},
		});

		expect(sleeps).toEqual([5 * 60_000, 5 * 60_000, 5 * 60_000]);
		expect(statusesWhileSleeping).toEqual([
			{ status: "queued", info: WAITING_FOR_AI_RATE_LIMIT_INFO },
			{ status: "queued", info: WAITING_FOR_AI_RATE_LIMIT_INFO },
			{ status: "queued", info: WAITING_FOR_AI_RATE_LIMIT_INFO },
		]);
		expect((await SubmissionsEntity.get(id))?.status).toBe("invalid");
		// Evidence artifacts were saved once before the LLM calls and never duplicated across the retry.
		const artifacts = await ArtifactsEntity.listForSubmission(id);
		expect(artifacts.map((a) => a.name).sort()).toEqual(["mail.eml", "mail.png"]);
	});

	test("when rateLimitWaitLimitMs is 0, leaves the submission queued and propagates LlmRateLimitedError instead of marking failed", async () => {
		const id = 392_345_927_421_005_914n;
		const eml = ["From: a@example.test", "To: b@example.test", "Subject: Test", "", "Body"].join("\r\n");
		await SubmissionsEntity.create({ id, kind: "email", data: { kind: "email" }, dedupeKey: `email:429-propagate-${id}`, status: "running" });

		const analysisClient = {
			responses: {
				create: async () => {
					throw new LlmRateLimitedError("all adapters are in cooldown", 120_000);
				},
			},
		} as unknown as AnalysisClient;

		await expect(analyzeMail(eml, id, {}, {
			analysisClient,
			renderMail: async () => { throw new Error("no browser"); },
			rateLimitWaitLimitMs: 0,
		})).rejects.toBeInstanceOf(LlmRateLimitedError);

		const submission = await SubmissionsEntity.get(id);
		expect(submission?.status).toBe("queued");
		expect(submission?.info).toBe(WAITING_FOR_AI_RATE_LIMIT_INFO);

		// Startup recovery leaves freshly queued emails untouched (live sleepers heartbeat every ≤5m),
		// and recovers stale queued emails once they pass the 10-minute default threshold.
		expect((await SubmissionsEntity.failRunningEmails()).map((row) => row.id)).not.toContain(id);
		expect((await SubmissionsEntity.get(id))?.status).toBe("queued");

		// Simulate a SIGKILL'd sleeper whose heartbeat went stale 11 minutes ago, alongside a live running email and a fresh queued email.
		const liveRunningId = id + 100n;
		const freshQueuedId = id + 101n;
		await SubmissionsEntity.create({ id: liveRunningId, kind: "email", data: { kind: "email" }, dedupeKey: `email:live-running-${liveRunningId}`, status: "running" });
		await SubmissionsEntity.create({ id: freshQueuedId, kind: "email", data: { kind: "email" }, dedupeKey: `email:fresh-queued-${freshQueuedId}`, status: "queued", info: WAITING_FOR_AI_RATE_LIMIT_INFO });
		const { getDb } = await import("../db");
		const { submissions } = await import("../db/schema");
		const { eq } = await import("drizzle-orm");
		await (await getDb()).update(submissions).set({ updatedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(submissions.id, id));
		// Periodic worker sweep fails only the stale queued row and leaves active running + fresh queued rows untouched.
		const periodicCleaned = await SubmissionsEntity.failStaleQueuedEmails();
		expect(periodicCleaned.map((row) => row.id)).toEqual([id]);
		expect((await SubmissionsEntity.get(id))?.status).toBe("failed");
		expect((await SubmissionsEntity.get(liveRunningId))?.status).toBe("running");
		expect((await SubmissionsEntity.get(freshQueuedId))?.status).toBe("queued");

		// Startup recovery still sweeps running rows and stale queued rows.
		await (await getDb()).update(submissions).set({ updatedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(submissions.id, freshQueuedId));
		const startupCleaned = await SubmissionsEntity.failRunningEmails();
		expect(startupCleaned.map((row) => row.id)).toContain(liveRunningId);
		expect(startupCleaned.map((row) => row.id)).toContain(freshQueuedId);
		expect((await SubmissionsEntity.get(liveRunningId))?.status).toBe("failed");
		expect((await SubmissionsEntity.get(freshQueuedId))?.status).toBe("failed");
	});

	test("permanent HTTP 400 errors mentioning usage limits fail immediately without sleeping", async () => {
		const id = 392_345_927_421_005_915n;
		const eml = ["From: a@example.test", "To: b@example.test", "Subject: Test", "", "Body"].join("\r\n");
		await SubmissionsEntity.create({ id, kind: "email", data: { kind: "email" }, dedupeKey: `email:400-test-${id}`, status: "running" });

		const sleeps: number[] = [];
		const analysisClient = {
			responses: {
				create: async () => {
					throw Object.assign(new Error("The usage limit has been reached"), { status: 400 });
				},
			},
		} as unknown as AnalysisClient;

		await analyzeMail(eml, id, {}, {
			analysisClient,
			renderMail: async () => { throw new Error("no browser"); },
			sleep: async (ms) => { sleeps.push(ms); },
		});

		expect(sleeps).toEqual([]);
		expect((await SubmissionsEntity.get(id))?.status).toBe("failed");
	});

	test("aborts cooldown wait cleanly on signal and CAS-transitions queued to failed so restarts never strand it", async () => {
		const abortId = 392_345_927_421_005_916n;
		const eml = ["From: a@example.test", "To: b@example.test", "Subject: Test", "", "Body"].join("\r\n");
		await SubmissionsEntity.create({ id: abortId, kind: "email", data: { kind: "email" }, dedupeKey: `email:abort-test-${abortId}`, status: "running" });
		const controller = new AbortController();
		let abortCalls = 0;
		const rateLimitedClient = {
			responses: {
				create: async () => {
					abortCalls++;
					throw new LlmRateLimitedError("all adapters are in cooldown", 60_000);
				},
			},
		} as unknown as AnalysisClient;
		await analyzeMail(eml, abortId, {}, {
			analysisClient: rateLimitedClient,
			renderMail: async () => { throw new Error("no browser"); },
			signal: controller.signal,
			sleep: async () => { controller.abort(); },
		});
		expect(abortCalls).toBe(3); // 1 streamed run (3 retries), no post-abort retry.
		const aborted = await SubmissionsEntity.get(abortId);
		expect(aborted?.status).toBe("failed");
		expect(aborted?.info).toContain("interrupted while waiting for AI capacity");
	});

	test("refuses to clobber a queued email row superseded by a manual retry while sleeping", async () => {
		const raceId = 392_345_927_421_005_917n;
		const eml = ["From: a@example.test", "To: b@example.test", "Subject: Test", "", "Body"].join("\r\n");
		await SubmissionsEntity.create({ id: raceId, kind: "email", data: { kind: "email" }, dedupeKey: `email:race-test-${raceId}`, status: "running" });
		let raceCalls = 0;
		const raceClient = {
			responses: {
				create: async () => {
					raceCalls++;
					throw new LlmRateLimitedError("all adapters are in cooldown", 60_000);
				},
			},
		} as unknown as AnalysisClient;
		await analyzeMail(eml, raceId, {}, {
			analysisClient: raceClient,
			renderMail: async () => { throw new Error("no browser"); },
			sleep: async () => {
				// Simulate a manual retry claiming and reporting the row while this waiter slept.
				await SubmissionsEntity.update(raceId, { status: "reported", info: "Reported by manual retry." });
			},
		});
		expect(raceCalls).toBe(3);
		const afterRace = await SubmissionsEntity.get(raceId);
		expect(afterRace?.status).toBe("reported");
		expect(afterRace?.info).toBe("Reported by manual retry.");
	});
});
