import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { sendAbuseEmailRoute } from "@/lib/abuse/mail/send";
import { AbuseRepository } from "@/lib/abuse/repository";
import { reportConfirmedWebsiteAbuse } from "@/lib/abuse/submission_reports";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { GET } from "./route";

useTemporaryDatabase();

const environmentNames = ["SMTP_FROM", "REPLY_DOMAIN"] as const;
const originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));

beforeEach(() => {
	process.env.SMTP_FROM = "support@phishing.support";
	process.env.REPLY_DOMAIN = "phishing.support";
});

afterAll(() => {
	for (const name of environmentNames) {
		const value = originalEnvironment[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const get = (reportId: bigint | string, artifactId: bigint | string) =>
	GET(new Request(`http://localhost/api/reports/${String(reportId)}/artifacts/${String(artifactId)}`), {
		params: Promise.resolve({ reportId: String(reportId), artifactId: String(artifactId) }),
	});

async function seedEmailRoute(submissionId: bigint, recipient = "abuse@host.example.test") {
	await SubmissionsEntity.create({
		id: submissionId,
		kind: "website",
		data: { kind: "website", website: { url: "https://shop.example.com/" } },
		dedupeKey: `report-artifact-route-test:${submissionId.toString()}`,
		status: "reported",
	});
	const report = await reportConfirmedWebsiteAbuse({
		submissionId,
		urls: ["https://shop.example.com/"],
		analysisText: "The captured page collects credentials.",
		reporter: {},
		finding: { finding: "phishing", phishingBasis: "credential_theft" },
	});
	const [target] = await AbuseRepository.listTargets(report.reportId);
	const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: `email:${recipient}`,
		providerRegistryKey: `email:${recipient.split("@")[1]}`,
		providerDisplayName: "Host Abuse Desk",
		routeType: "email",
		verifiedEmail: recipient,
		resolverProvenance: { source: "test" },
		resolutionSnapshot: { source: "test" },
		status: "verified",
	});
	return { reportId: report.reportId, route };
}

describe("GET /api/reports/[reportId]/artifacts/[artifactId]", () => {
	test("returns 404 for pending (unknown_external_state), failed, and unowned outbound_mail_mime artifacts", async () => {
		const { reportId, route } = await seedEmailRoute(390000000000000001n);

		// Pending (ambiguous SMTP failure -> unknown_external_state)
		const pendingDelivery = await AbuseRepository.beginEmailDelivery({
			routeId: route.id,
			providerPayload: { source: "test" },
			correlationKey: `pending-run:${route.id.toString()}`,
		});
		const pendingResult = await sendAbuseEmailRoute({
			reportId,
			routeId: route.id,
			runId: pendingDelivery!.run.id,
			recipient: "abuse@host.example.test",
			subject: "[Phishing Support] Abuse report",
			body: "Pending delivery body.",
			correlationKey: pendingDelivery!.run.correlationKey,
			transport: {
				sendMail: async () => {
					throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
				},
			},
		});
		expect(pendingResult.status).toBe("unknown_external_state");
		const pendingOutbound = (await AbuseRepository.getOutboundMailForRun(pendingDelivery!.run.id))!;
		expect(pendingOutbound.status).toBe("pending");
		expect((await get(reportId, pendingOutbound.rawArtifactId!)).status).toBe(404);

		// Failed (explicit SMTP 5xx rejection)
		const failedRoute = await AbuseRepository.upsertResolvedRoute((await AbuseRepository.listTargets(reportId))[0]!.id, {
			routeKey: "email:failed@host.example.test",
			providerRegistryKey: "email:failed.example.test",
			providerDisplayName: "Failed Desk",
			routeType: "email",
			verifiedEmail: "failed@host.example.test",
			resolverProvenance: { source: "test" },
			resolutionSnapshot: { source: "test" },
			status: "verified",
		});
		const failedDelivery = await AbuseRepository.beginEmailDelivery({
			routeId: failedRoute.id,
			providerPayload: { source: "test" },
			correlationKey: `failed-run:${failedRoute.id.toString()}`,
		});
		const failedResult = await sendAbuseEmailRoute({
			reportId,
			routeId: failedRoute.id,
			runId: failedDelivery!.run.id,
			recipient: "failed@host.example.test",
			subject: "[Phishing Support] Abuse report",
			body: "Rejected delivery body.",
			correlationKey: failedDelivery!.run.correlationKey,
			transport: {
				sendMail: async () => {
					throw Object.assign(new Error("550 mailbox unavailable"), { responseCode: 550 });
				},
			},
		});
		expect(failedResult.status).toBe("failed");
		const failedOutbound = (await AbuseRepository.getOutboundMailForRun(failedDelivery!.run.id))!;
		expect(failedOutbound.status).toBe("failed");
		expect((await get(reportId, failedOutbound.rawArtifactId!)).status).toBe(404);

		// Unowned outbound_mail_mime artifact
		const orphanId = await AbuseRepository.saveArtifact({
			reportId,
			routeId: route.id,
			name: "outbound-abuse-0123456789abcdef01234567@phishing.support.eml",
			kind: "outbound_mail_mime",
			mimeType: "message/rfc822",
			buffer: Buffer.from("From: support@phishing.support\r\nReply-To: abuse-0123456789abcdef01234567@phishing.support\r\n\r\nOrphan"),
		});
		expect((await get(reportId, orphanId)).status).toBe(404);
	});

	test("serves sent outbound_mail_mime with sanitized filename, non-immutable cache headers, and redacted internal correlation headers", async () => {
		const { reportId, route } = await seedEmailRoute(390000000000000002n);
		const delivery = await AbuseRepository.beginEmailDelivery({
			routeId: route.id,
			providerPayload: { source: "test" },
			correlationKey: `sent-run:${route.id.toString()}`,
		});
		const sentResult = await sendAbuseEmailRoute({
			reportId,
			routeId: route.id,
			runId: delivery!.run.id,
			recipient: "abuse@host.example.test",
			subject: "[Phishing Support] Abuse report for shop.example.com",
			body: "Please investigate the credential-harvesting page at https://shop.example.com/.",
			correlationKey: delivery!.run.correlationKey,
			transport: { sendMail: async () => ({ messageId: "smtp-ok" }) },
		});
		expect(sentResult.status).toBe("sent");
		const outbound = (await AbuseRepository.getOutboundMailForRun(delivery!.run.id))!;
		expect(outbound.status).toBe("sent");

		const response = await get(reportId, outbound.rawArtifactId!);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-disposition")).toBe('attachment; filename="outbound-email.eml"; filename*=UTF-8\'\'outbound-email.eml');
		expect(response.headers.get("content-disposition")).not.toMatch(/abuse-[0-9a-f]{16,}@/i);
		expect(response.headers.get("cache-control")).toBe("private, no-store");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("content-security-policy")).toBe("sandbox");

		const body = await response.text();
		expect(body).not.toContain(outbound.replyAddress!);
		expect(body).not.toContain(outbound.messageId!);
		expect(body).not.toContain(outbound.messageId!.slice(1, -1));
		expect(body).not.toMatch(/^Reply-To:/im);
		expect(body).not.toMatch(/^Message-ID:/im);
		expect(body).not.toMatch(/^X-Abuse-Report-Correlation:/im);
		expect(body).toContain("From: support@phishing.support");
		expect(body).toContain("To: abuse@host.example.test");
		expect(body).toContain("Subject: [Phishing Support] Abuse report for shop.example.com");
		expect(body.replace(/=\r?\n/g, "")).toContain("Please investigate the credential-harvesting page at https://shop.example.com/.");
	});

	test("strips folded sensitive headers and internal message-id references while leaving body and non-outbound artifacts intact", async () => {
		const { reportId, route } = await seedEmailRoute(390000000000000003n);
		const delivery = await AbuseRepository.beginEmailDelivery({
			routeId: route.id,
			providerPayload: { source: "test" },
			correlationKey: `folded-run:${route.id.toString()}`,
		});
		const foldedMime = [
			"From: support@phishing.support",
			"To: abuse@host.example.test",
			"Reply-To:",
			" abuse-0123456789abcdef01234567@phishing.support",
			"Message-ID:",
			"\t<abuse-fedcba9876543210fedcba98@phishing.support>",
			"X-Abuse-Report-Correlation:",
			" email-run:secret-token",
			"In-Reply-To: <abuse-111122223333444455556666@phishing.support>",
			"References: <abuse-111122223333444455556666@phishing.support> <provider-reply@host.example.test>",
			"Subject: Folded header test",
			"",
			"Body line mentioning Reply-To: literally should stay.",
			"Message-ID: <example@body.test>",
		].join("\r\n");
		const rawArtifactId = await AbuseRepository.saveArtifact({
			reportId,
			routeId: route.id,
			runId: delivery!.run.id,
			name: "outbound-abuse-fedcba9876543210fedcba98@phishing.support.eml",
			kind: "outbound_mail_mime",
			mimeType: "message/rfc822",
			buffer: Buffer.from(foldedMime),
		});
		const msgId = await AbuseRepository.createOutboundMail({
			reportId,
			routeId: route.id,
			runId: delivery!.run.id,
			fromAddress: "support@phishing.support",
			toAddresses: ["abuse@host.example.test"],
			subject: "Folded header test",
			textBody: "Body",
			messageId: "<abuse-fedcba9876543210fedcba98@phishing.support>",
			replyAddress: "abuse-0123456789abcdef01234567@phishing.support",
			correlationKey: delivery!.run.correlationKey,
			rawArtifactId,
			attachmentArtifactIds: [],
		});
		await AbuseRepository.settleOutboundMail({ messageId: msgId, status: "sent" });

		const response = await get(reportId, rawArtifactId);
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).not.toContain("abuse-0123456789abcdef01234567@phishing.support");
		expect(text).not.toContain("abuse-fedcba9876543210fedcba98@phishing.support");
		expect(text).not.toContain("abuse-111122223333444455556666@phishing.support");
		expect(text).not.toContain("email-run:secret-token");
		expect(text).toContain("References: <provider-reply@host.example.test>");
		expect(text).not.toMatch(/^In-Reply-To:/im);
		expect(text).toContain("Body line mentioning Reply-To: literally should stay.");
		expect(text).toContain("Message-ID: <example@body.test>");

		// Regular evidence artifact remains public and immutable.
		const evidenceId = await AbuseRepository.saveArtifact({
			reportId,
			name: "notes.txt",
			kind: "user_evidence_original",
			mimeType: "text/plain",
			buffer: Buffer.from("evidence bytes"),
		});
		const evidence = await get(reportId, evidenceId);
		expect(evidence.status).toBe(200);
		expect(evidence.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(await evidence.text()).toBe("evidence bytes");
	});
});
