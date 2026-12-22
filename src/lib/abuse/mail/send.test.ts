import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { simpleParser } from "mailparser";

import { useTemporaryDatabase } from "../../db/test_helpers";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";
import { sendAbuseEmailRoute, smtpRejection } from "./send";
import { buildXarfReport } from "./xarf";

const failure = (fields: { responseCode?: number; code?: string }) => Object.assign(new Error("smtp"), fields);

describe("smtpRejection", () => {
	test("a 5xx reply is permanent and a 4xx reply temporary, whatever nodemailer's code", () => {
		expect(smtpRejection(failure({ responseCode: 550, code: "EENVELOPE" }))).toBe("permanent");
		expect(smtpRejection(failure({ responseCode: 554, code: "EMESSAGE" }))).toBe("permanent");
		expect(smtpRejection(failure({ responseCode: 451, code: "EENVELOPE" }))).toBe("temporary");
		expect(smtpRejection(failure({ responseCode: 421 }))).toBe("temporary");
	});

	test("nodemailer's refusal of the mail itself is permanent, a local socket failure temporary", () => {
		for (const code of ["EENVELOPE", "EMESSAGE", "EINVALIDRECIPIENT", "eenvelope"]) expect(smtpRejection(failure({ code }))).toBe("permanent");
		for (const code of ["EADDRINUSE", "EADDRNOTAVAIL"]) expect(smtpRejection(failure({ code }))).toBe("temporary");
	});

	test("anything else is no known rejection: the mail may have been taken", () => {
		for (const error of [failure({}), failure({ code: "ECONNRESET" }), failure({ code: "ETIMEDOUT" }), failure({ responseCode: 250 }), failure({ responseCode: 354 }), "string", undefined, null]) {
			expect(smtpRejection(error)).toBeUndefined();
		}
	});
});

describe("MIME transfer encoding (rspamd MIME_BASE64_TEXT_BOGUS)", () => {
	useTemporaryDatabase();

	const originalFrom = process.env.SMTP_FROM;
	const originalReplyDomain = process.env.REPLY_DOMAIN;
	beforeEach(() => {
		process.env.SMTP_FROM = "support@phishing.support";
		process.env.REPLY_DOMAIN = "phishing.support";
	});
	afterAll(() => {
		if (originalFrom === undefined) delete process.env.SMTP_FROM;
		else process.env.SMTP_FROM = originalFrom;
		if (originalReplyDomain === undefined) delete process.env.REPLY_DOMAIN;
		else process.env.REPLY_DOMAIN = originalReplyDomain;
	});

	async function setupEmailRun() {
		const request = await validateAbuseReportRequest({
			targets: ["evil.example.com"],
			allegationCategory: "phishing",
			description: "Confirmed phishing.",
			observedUrls: [{ target: "evil.example.com", urls: ["https://evil.example.com/login"] }],
		});
		const created = await AbuseRepository.createReport({ request, reporter: {} });
		const [target] = await AbuseRepository.listTargets(created.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "email:abuse@provider.example.com",
			providerRegistryKey: "email:provider.example.com",
			providerDisplayName: "Provider",
			routeType: "email",
			verifiedEmail: "abuse@provider.example.com",
			resolverProvenance: { source: "test" },
			resolutionSnapshot: {},
			status: "verified",
		});
		const delivery = await AbuseRepository.beginEmailDelivery({ routeId: route.id, providerPayload: {}, correlationKey: `email-run:${route.id.toString()}` });
		return { reportId: created.reportId, routeId: route.id, runId: delivery!.run.id, correlationKey: delivery!.run.correlationKey };
	}

	test("uses quoted-printable for text/plain and application/json attachments while keeping PNG base64 and message/rfc822 7bit", async () => {
		const ctx = await setupEmailRun();
		let rawMime = "";
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
		const xarfJson = Buffer.from(JSON.stringify({ xarf_version: "4.0.0", category: "content", type: "phishing" }, null, 2), "utf8");
		const txt = Buffer.from("From: phish@evil.example.com\r\nSubject: Verify\r\n\r\nHello world — UTF-8 text.", "utf8");
		const eml = Buffer.from("From: phish@evil.example.com\r\nSubject: Verify\r\n\r\nBody", "utf8");

		await sendAbuseEmailRoute({
			...ctx,
			recipient: "abuse@provider.example.com",
			subject: "Abuse report for evil.example.com",
			body: "Confirmed phishing report.",
			attachments: [
				{ filename: "xarf.json", mimeType: "application/json", content: xarfJson },
				{ filename: "phishing-email.eml.txt", mimeType: "text/plain", content: txt },
				{ filename: "phishing-email.eml", mimeType: "message/rfc822", content: eml },
				{ filename: "landing.png", mimeType: "image/png", content: png },
			],
			transport: {
				sendMail: async (message) => {
					rawMime = message.raw.toString("utf8");
					return { messageId: "<sent@phishing.support>" };
				},
			},
		});

		expect(rawMime).toMatch(/Content-Type: application\/json; name=xarf\.json[\s\S]*?Content-Transfer-Encoding: quoted-printable/i);
		expect(rawMime).toMatch(/Content-Type: text\/plain;[\s\S]*?name=phishing-email\.eml\.txt[\s\S]*?Content-Transfer-Encoding: quoted-printable/i);
		expect(rawMime).toMatch(/Content-Type: message\/rfc822; name=phishing-email\.eml[\s\S]*?Content-Transfer-Encoding: 7bit/i);
		expect(rawMime).toMatch(/Content-Type: image\/png; name=landing\.png[\s\S]*?Content-Transfer-Encoding: base64/i);

		const parsed = await simpleParser(rawMime);
		const byName = new Map(parsed.attachments.map((att) => [att.filename, att.content]));
		expect(byName.get("xarf.json")?.toString("utf8")).toBe(xarfJson.toString("utf8"));
		expect(byName.get("phishing-email.eml.txt")?.toString("utf8")).toBe(txt.toString("utf8"));
		expect(byName.get("landing.png")?.equals(png)).toBe(true);
	});

	test("keeps XARF-only multipart/report structure compliant", async () => {
		const ctx = await setupEmailRun();
		let rawMime = "";
		const xarf = buildXarfReport({
			reportId: "00000000-0000-4000-8000-000000000001",
			allegationCategory: "phishing",
			observedAt: new Date("2026-12-20T00:00:00Z"),
			target: "evil.example.com",
			observedUrls: ["https://evil.example.com/login"],
			description: "Phishing",
		})!;

		await sendAbuseEmailRoute({
			...ctx,
			recipient: "abuse@provider.example.com",
			subject: "Abuse report for evil.example.com",
			body: "Confirmed phishing report.",
			xarf,
			transport: {
				sendMail: async (message) => {
					rawMime = message.raw.toString("utf8");
					return { messageId: "<sent-xarf@phishing.support>" };
				},
			},
		});
		expect(rawMime).toContain("multipart/report; report-type=feedback-report");
		expect(rawMime).toContain("message/feedback-report");
		expect(rawMime).toContain("application/json; name=xarf.json");
	});
});
