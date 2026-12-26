import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import sharp from "sharp";

import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { sendAbuseEmailRoute } from "../abuse/mail/send";
import { AbuseRepository } from "../abuse/repository";
import { reportConfirmedEmailPhishing, reportConfirmedWebsiteAbuse } from "../abuse/submission_reports";
import { getSubmissionDetails } from "./details";
import { getDb } from "../db";
import { jobs } from "../abuse/schema";
import { reportExfiltrationBackend } from "../exfiltration/reporting";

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

async function createWebsiteReport(submissionId: bigint) {
	await SubmissionsEntity.create({
		id: submissionId,
		kind: "website",
		data: { kind: "website", website: { url: "https://shop.example.com/" } },
		dedupeKey: `website-report-details-test:${submissionId.toString()}`,
		status: "reported",
	});
	const report = await reportConfirmedWebsiteAbuse({
		submissionId,
		urls: ["https://shop.example.com/"],
		analysisText: "The captured page impersonates a trusted service and collects credentials.",
		reporter: {},
		finding: { finding: "phishing", phishingBasis: "credential_theft" },
	});
	const [target] = await AbuseRepository.listTargets(report.reportId);
	if (!target) throw new Error("The test target was not persisted.");
	return { report, target };
}

describe("submission report read model", () => {
	test("a route carries how each provider decision was answered, in order", async () => {
		const submissionId = 351387190816673790n;
		const { report, target } = await createWebsiteReport(submissionId);
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:cloudflare:contact", providerRegistryKey: "cloudflare", providerDisplayName: "Cloudflare Abuse",
			routeType: "provider_submission", resolverProvenance: { source: "test" }, resolutionSnapshot: { source: "test" }, status: "submitted",
		});
		await AbuseRepository.appendEvent({ reportId: report.reportId, routeId: route.id, eventType: "provider_decision.not_answered", data: { state: "denied", detail: "no_abuse_found", reason: "The domain no longer resolves; there is nothing left for them to act on." } });
		await AbuseRepository.appendEvent({ reportId: report.reportId, routeId: route.id, eventType: "provider_decision.followed_up", data: { state: "denied", detail: "content_removed", summary: "The kit still loads for residential visitors; asked them to review it again.", to: "abusereply@cloudflare.com" } });

		const details = await getSubmissionDetails(submissionId.toString());
		const shown = details!.reports[0]!.routes.find((item) => item.id === route.id)!;
		expect(shown.decisionFollowUps.map(({ outcome, decision, explanation }) => ({ outcome, decision, explanation }))).toEqual([
			{ outcome: "not_replied", decision: "no_abuse_found", explanation: "The domain no longer resolves; there is nothing left for them to act on." },
			{ outcome: "replied", decision: "content_removed", explanation: "The kit still loads for residential visitors; asked them to review it again. Sent to abusereply@cloudflare.com." },
		]);
		// Another route of the report has no follow-ups of its own.
		expect(details!.reports[0]!.routes.filter((item) => item.id !== route.id).every((item) => item.decisionFollowUps.length === 0)).toBeTrue();
	});

	test("holds every confirmed site's report for its investigation, malware included", async () => {
		const credential = await createWebsiteReport(351387190816673788n);
		const malwareSubmissionId = 351387190816673789n;
		await SubmissionsEntity.create({ id: malwareSubmissionId, kind: "website", data: { kind: "website", website: { url: "https://malware.example.org/" } }, dedupeKey: "malware-only" });
		await reportConfirmedWebsiteAbuse({
			submissionId: malwareSubmissionId,
			urls: ["https://malware.example.org/"],
			analysisText: "The page pushes a malicious executable.",
			reporter: {},
			finding: { finding: "malware" },
		});
		const queuedJobs = (await getDb()).select().from(jobs).all();
		expect(queuedJobs.filter((job) => job.jobType === "resolve_report")).toEqual([]);
		const investigations = queuedJobs.filter((job) => job.jobType === "investigate_report");
		expect(investigations).toHaveLength(2);
		expect(investigations.find((job) => job.reportId === credential.report.reportId)).toMatchObject({
			payload: { submissionId: "351387190816673788", pageUrl: "https://shop.example.com/", finding: { finding: "phishing", phishingBasis: "credential_theft" }, pasteCommands: [] },
		});
		expect((await AbuseRepository.getReport(credential.report.reportId))?.status).toBe("investigating");
		const malwareReport = await AbuseRepository.getReportForSubmission(malwareSubmissionId);
		expect(malwareReport).toMatchObject({ status: "investigating", allegationCategory: "malware" });
		expect(investigations.find((job) => job.reportId === malwareReport?.id)?.payload).toMatchObject({ finding: { finding: "malware" } });
	});

	test("shows independently routed discovered backends on the original submission", async () => {
		const submissionId = 351387190816673791n;
		const { report } = await createWebsiteReport(submissionId);
		const endpointUrl = "https://api.collector.com/submit";
		const backend = {
			kind: "domain" as const,
			key: "domain:api.collector.com",
			endpointUrl,
			hostname: "api.collector.com",
			method: "POST",
			matchedCanaries: ["email" as const],
			request: { timestamp: "2026-10-28T00:00:00.000Z", method: "POST", url: endpointUrl, postData: "synthetic" },
		};
		await reportExfiltrationBackend({ submissionId, sourceReportId: report.reportId, backend, pageUrl: "https://shop.example.com/", observedAt: new Date("2026-10-28T00:00:00Z"), reporter: {} });
		const replay = await reportExfiltrationBackend({ submissionId, sourceReportId: report.reportId, backend, pageUrl: "https://shop.example.com/", observedAt: new Date("2026-10-28T00:00:00Z"), reporter: {} });
		expect(replay.created).toBeFalse();

		const details = await getSubmissionDetails(submissionId.toString());
		expect(details?.reports).toHaveLength(2);
		expect(details?.reports[1]?.description).toContain("api.collector.com/submit");
		expect(details?.reports[1]?.routes).toEqual([]);
	});

	test("lists a case's own site reports, then the reports derived from them, then other cases' reports it joined; each names the cases it covers", async () => {
		const owner = 351387190816673801n;
		const { report } = await createWebsiteReport(owner);
		const endpointUrl = "https://api.collector.com/submit";
		await reportExfiltrationBackend({
			submissionId: owner, sourceReportId: report.reportId, pageUrl: "https://shop.example.com/", observedAt: new Date("2026-10-28T00:00:00Z"), reporter: {},
			backend: { kind: "domain", key: "domain:api.collector.com", endpointUrl, hostname: "api.collector.com", method: "POST", matchedCanaries: ["email"], request: { timestamp: "2026-10-28T00:00:00.000Z", method: "POST", url: endpointUrl, postData: "synthetic" } },
		});
		// A second case reaches the same shop, and a kit of its own.
		const joiner = 351387190816673802n;
		await SubmissionsEntity.create({ id: joiner, kind: "website", data: { kind: "website", website: { url: "https://lure.example.com/" } }, dedupeKey: "website-report-details-test:joiner", status: "reported" });
		const own = await reportConfirmedWebsiteAbuse({ submissionId: joiner, urls: ["https://kit.example.net/login"], analysisText: "A credential kit.", reporter: {}, finding: { finding: "phishing", phishingBasis: "credential_theft" } });
		const joined = await reportConfirmedWebsiteAbuse({ submissionId: joiner, urls: ["https://shop.example.com/"], analysisText: "The same shop.", reporter: {}, finding: { finding: "phishing", phishingBasis: "credential_theft" } });
		expect(joined).toMatchObject({ reportId: report.reportId, created: false, joined: { submissionId: owner } });

		const ownerReports = (await getSubmissionDetails(owner.toString()))!.reports;
		expect(ownerReports.map(({ id, submissionId, primary, target, joinedCases }) => ({ id, submissionId, primary, target, joinedCases }))).toEqual([
			{ id: report.reportId, submissionId: owner, primary: true, target: "shop.example.com", joinedCases: [joiner] },
			{ id: expect.any(BigInt), submissionId: owner, primary: false, target: "api.collector.com", joinedCases: [] },
		]);
		const joinerReports = (await getSubmissionDetails(joiner.toString()))!.reports;
		expect(joinerReports.map(({ id, submissionId, primary, target }) => ({ id, submissionId, primary, target }))).toEqual([
			{ id: own.reportId, submissionId: joiner, primary: true, target: "kit.example.net" },
			{ id: report.reportId, submissionId: owner, primary: true, target: "shop.example.com" },
		]);
	});

	test("returns no report for a submission that was never confirmed", async () => {
		const submissionId = 351387190816673790n;
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: "https://benign.example.com/" } }, dedupeKey: "unreported" });
		expect((await getSubmissionDetails(submissionId.toString()))?.reports).toEqual([]);
	});

	test("shows a sent abuse email and its provider reply on the same route", async () => {
		const submissionId = 351387190816673794n;
		const { report, target } = await createWebsiteReport(submissionId);
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "email:abuse@provider.example.test",
			providerRegistryKey: "email:provider.example.test",
			providerDisplayName: "Provider abuse desk",
			routeType: "email",
			verifiedEmail: "abuse@provider.example.test",
			resolverProvenance: { source: "test" },
			resolutionSnapshot: { source: "test" },
			status: "verified",
		});
		const run = await AbuseRepository.beginEmailDelivery({ routeId: route.id, providerPayload: { source: "test" }, correlationKey: `details-test:${submissionId.toString()}` });
		if (!run) throw new Error("The test delivery run was not created.");
		await sendAbuseEmailRoute({
			reportId: report.reportId,
			routeId: route.id,
			runId: run.run.id,
			recipient: "abuse@provider.example.test",
			subject: "[Phishing Support] Abuse report for shop.example.com",
			body: "Please investigate the credential-harvesting page.",
			correlationKey: run.run.correlationKey,
			transport: { sendMail: async () => ({ messageId: "smtp-test" }) },
		});
		await AbuseRepository.settleEmailDelivery({ runId: run.run.id, expectedRunStatus: "starting", expectedRouteStatus: "running", outcome: "sent" });
		const outbound = await AbuseRepository.getOutboundMailForRun(run.run.id);
		await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: report.reportId,
			routeId: route.id,
			kind: "reply",
			fromAddress: "abuse@provider.example.test",
			toAddresses: [outbound!.replyAddress!],
			subject: "Re: abuse report",
			textBody: "The site was suspended.",
			messageId: "<reply@provider.example.test>",
			inReplyTo: outbound!.messageId!,
			mailbox: "INBOX",
			uidValidity: 1,
			uid: 7,
			rawMime: { name: "reply.eml", buffer: Buffer.from("From: abuse@provider.example.test\r\n\r\nThe site was suspended.") },
			attachments: [],
		});

		const details = await getSubmissionDetails(submissionId.toString());
		expect(details?.reports[0]?.status).toBe("waiting_provider");
		const mailRoute = details?.reports[0]?.routes.find((item) => item.routeType === "email");
		expect(mailRoute).toMatchObject({ provider: "Provider abuse desk", target: "shop.example.com", status: "awaiting_provider_reply", body: null });
		expect(mailRoute?.messages.map((message) => [message.direction, message.status])).toEqual([["outbound", "sent"], ["inbound", "received"]]);
		expect(mailRoute?.messages[0]).not.toHaveProperty("messageId");
		expect(mailRoute?.messages[0]).not.toHaveProperty("replyAddress");
		expect(mailRoute?.messages[1]).not.toHaveProperty("messageId");
		expect(mailRoute?.messages[1]).not.toHaveProperty("replyAddress");
		expect(JSON.stringify(mailRoute?.messages)).not.toContain(outbound!.messageId!);
		expect(JSON.stringify(mailRoute?.messages)).not.toContain(outbound!.replyAddress!);
		const rawId = mailRoute?.messages[1]?.rawArtifactId;
		expect(details?.reports[0]?.artifacts.find((artifact) => artifact.id === rawId)).toMatchObject({ name: "reply.eml", kind: "inbound_mail_mime" });
		expect(mailRoute?.messages[0]?.rawArtifactId).toBe(outbound!.rawArtifactId);
		expect(details?.reports[0]?.artifacts.find((artifact) => artifact.id === outbound!.rawArtifactId)).toMatchObject({ name: "outbound-email.eml", kind: "outbound_mail_mime" });
		expect(JSON.stringify(details?.reports[0]?.artifacts)).not.toContain("blob");
	});

	test("shows pinned provider text and outcomes without exposing provider payloads", async () => {
		const submissionId = 352342673387950094n;
		const { target } = await createWebsiteReport(submissionId);
		const submittedRoute = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:google_safe_browsing:test",
			providerRegistryKey: "google_safe_browsing",
			providerDisplayName: "Google Safe Browsing",
			routeType: "provider_submission",
			providerDefinitionVersion: "test-v1",
			providerDefinitionHash: "a".repeat(64),
			resolverProvenance: { source: "test" },
			resolutionSnapshot: { source: "test" },
			status: "verified",
		});
		const submitted = await AbuseRepository.beginProviderExecution({
			routeId: submittedRoute.id,
			providerPayload: { report: { explanation: "The submitted Google report explains the credential-harvesting evidence.", privateToken: "do-not-expose" } },
			correlationKey: `google-safe-browsing:${submissionId.toString()}`,
			expectedStatus: "verified",
		});
		if (!submitted) throw new Error("The submitted provider run was not created.");
		expect(await AbuseRepository.prepareProviderSubmission(submitted.run.id)).toBeTrue();
		expect(await AbuseRepository.settleProviderRun({
			runId: submitted.run.id,
			executionStatus: "completed",
			routeStatus: "submitted",
			confirmationId: "google-confirmation-123",
			confirmationText: "The URL was submitted.",
			submittedTargets: [target.normalizedTarget],
		})).toBeTrue();

		const unresolvedRoute = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:cloudflare:test",
			providerRegistryKey: "cloudflare",
			providerDisplayName: "Cloudflare Abuse",
			routeType: "provider_submission",
			providerDefinitionVersion: "test-v1",
			providerDefinitionHash: "b".repeat(64),
			resolverProvenance: { source: "test" },
			resolutionSnapshot: { source: "test" },
			status: "verified",
		});
		const unresolved = await AbuseRepository.beginProviderExecution({
			routeId: unresolvedRoute.id,
			providerPayload: { report: { justification: "The Cloudflare report explains the impersonation evidence.", privateCookie: "do-not-expose" } },
			correlationKey: `cloudflare:${submissionId.toString()}`,
			expectedStatus: "verified",
		});
		if (!unresolved) throw new Error("The unresolved provider run was not created.");
		expect(await AbuseRepository.prepareProviderSubmission(unresolved.run.id)).toBeTrue();
		await AbuseRepository.markUnknownExternalState({ routeId: unresolvedRoute.id, runId: unresolved.run.id, error: "The provider response could not be verified.", reason: "test_unknown_external_state" });

		const details = await getSubmissionDetails(submissionId.toString());
		expect(details?.reports[0]?.routes).toEqual(expect.arrayContaining([
			expect.objectContaining({
				provider: "Google Safe Browsing",
				status: "submitted",
				bodySource: "prepared",
				body: "The submitted Google report explains the credential-harvesting evidence.",
				observedUrls: ["https://shop.example.com/"],
				submittedTargets: ["shop.example.com"],
				confirmationId: "google-confirmation-123",
			}),
			expect.objectContaining({
				provider: "Cloudflare Abuse",
				status: "unknown_external_state",
				body: "The Cloudflare report explains the impersonation evidence.",
				error: "The provider route did not complete safely.",
			}),
		]));
		// One provider stuck in an unknown state must not hide the confirmed submission.
		expect(details?.reports[0]?.status).toBe("partially_submitted");
		expect(JSON.stringify(details)).not.toContain("do-not-expose");
	});

	test("shows a provider-specific preview instead of an unprepared draft or one without text", async () => {
		const submissionId = 352342673387950095n;
		const { report, target } = await createWebsiteReport(submissionId);
		const persisted = await AbuseRepository.getReport(report.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:netcraft:preview",
			providerRegistryKey: "netcraft",
			providerDisplayName: "Netcraft",
			routeType: "provider_submission",
			providerDefinitionVersion: "test-v1",
			providerDefinitionHash: "c".repeat(64),
			resolverProvenance: { source: "test" },
			resolutionSnapshot: { source: "test" },
			status: "verified",
		});
		const unprepared = (await getSubmissionDetails(submissionId.toString()))?.reports[0]?.routes.find((item) => item.provider === "Netcraft");
		expect(unprepared).toMatchObject({ status: "verified", bodySource: "preview" });
		expect(unprepared?.body).toContain("Netcraft");
		expect(unprepared?.body).not.toContain(persisted!.description);

		await AbuseRepository.beginProviderExecution({
			routeId: route.id,
			providerPayload: { privateField: "must-not-be-rendered" },
			correlationKey: `no-text:${submissionId.toString()}`,
			expectedStatus: "verified",
		});
		const withoutText = await getSubmissionDetails(submissionId.toString());
		const running = withoutText?.reports[0]?.routes.find((item) => item.provider === "Netcraft");
		expect(running).toMatchObject({ status: "running", bodySource: "historical" });
		expect(running?.body).not.toContain(persisted!.description);
		expect(JSON.stringify(withoutText)).not.toContain("must-not-be-rendered");
	});

	test("files a confirmed email as one report: the message for mail providers and the sending IP for its abuse contact", async () => {
		const submissionId = 372818777718394942n;
		await SubmissionsEntity.create({ id: submissionId, kind: "email", data: { kind: "email" }, dedupeKey: "email-report-details" });
		const screenshot = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#123456" } }).png().toBuffer();
		const eml = "From: Wallet <notice@express.example.com>\r\nTo: [redacted]\r\nSubject: Verify\r\n\r\nVerify your wallet.";
		const first = await reportConfirmedEmailPhishing({
			submissionId,
			analysisText: "The email impersonates a wallet provider.",
			redactedEml: eml,
			sendingIp: "199.102.178.225",
			screenshotPng: screenshot,
			reporter: { reporterIp: "8.8.8.8" },
		});
		const replay = await reportConfirmedEmailPhishing({ submissionId, analysisText: "A different retry analysis.", redactedEml: eml, reporter: {} });
		expect(replay).toMatchObject({ reportId: first.reportId, created: false });

		const targets = await AbuseRepository.listTargets(first.reportId);
		expect(targets.map((item) => [item.normalizedTarget, item.targetType])).toEqual([["phishing-email", "email"], ["199.102.178.225", "ip"]]);
		const evidence = await AbuseRepository.listArtifacts(first.reportId, ["user_evidence_original"]);
		expect(evidence.map((item) => [item.name, item.mimeType])).toEqual([["phishing-email.eml", "message/rfc822"], ["phishing-email.png", "image/png"]]);
		expect(evidence[0]?.blob.toString()).toBe(eml);
		expect((await getSubmissionDetails(submissionId.toString()))?.reports[0]).toMatchObject({ status: "accepted" });
	});

	test("rejects a private sending IP instead of routing it", async () => {
		const submissionId = 372818777718394943n;
		await SubmissionsEntity.create({ id: submissionId, kind: "email", data: { kind: "email" }, dedupeKey: "email-private-ip" });
		const created = await reportConfirmedEmailPhishing({ submissionId, analysisText: "Phishing.", redactedEml: "Subject: x\r\n\r\nbody", sendingIp: "10.0.0.5", reporter: {} });
		expect((await AbuseRepository.listTargets(created.reportId)).map((item) => item.targetType)).toEqual(["email"]);
	});

	test("exposes submitted provider payload evidence and generated route attachments on the route view", async () => {
		const submissionId = 372818777718394944n;
		const { report, target } = await createWebsiteReport(submissionId);
		const screenshotId = await AbuseRepository.saveArtifact({
			reportId: report.reportId,
			name: "website.png",
			kind: "user_evidence_original",
			mimeType: "image/png",
			buffer: Buffer.from("png-bytes"),
		});
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:gname:attachments-test",
			providerRegistryKey: "gname",
			providerDisplayName: "GNAME Abuse Complaint",
			routeType: "provider_submission",
			providerDefinitionVersion: "test-v1",
			providerDefinitionHash: "d".repeat(64),
			resolverProvenance: { source: "test" },
			resolutionSnapshot: { source: "test" },
			status: "verified",
		});
		const exec = await AbuseRepository.beginProviderExecution({
			routeId: route.id,
			providerPayload: {
				evidence: { artifactId: screenshotId.toString(), filename: "website.png", mimeType: "image/png" },
				source: { artifactId: "999999999999999999" },
			},
			correlationKey: `gname-att:${submissionId.toString()}`,
			expectedStatus: "verified",
		});
		if (!exec) throw new Error("provider run was not created");
		const dossierId = await AbuseRepository.saveRouteArtifactOnce({
			reportId: report.reportId,
			routeId: route.id,
			runId: exec.run.id,
			name: "evidence-dossier.pdf",
			kind: "provider_submission_attachment",
			mimeType: "application/pdf",
			buffer: Buffer.from("%PDF-1.4\n%%EOF\n"),
		});
		expect(await AbuseRepository.prepareProviderSubmission(exec.run.id)).toBeTrue();
		expect(await AbuseRepository.settleProviderRun({
			runId: exec.run.id,
			executionStatus: "completed",
			routeStatus: "submitted",
			confirmationId: "GW202612090099",
			submittedTargets: [target.normalizedTarget],
		})).toBeTrue();

		const details = await getSubmissionDetails(submissionId.toString());
		const gnameRoute = details?.reports[0]?.routes.find((item) => item.id === route.id);
		expect(gnameRoute?.submittedArtifactIds).toEqual([screenshotId.toString(), dossierId.toString()]);
		const dossierMeta = details?.reports[0]?.artifacts.find((item) => item.id === dossierId);
		expect(dossierMeta).toMatchObject({ name: "evidence-dossier.pdf", kind: "provider_submission_attachment", routeId: route.id, runId: exec.run.id });
		expect(dossierMeta?.createdAt).toBeInstanceOf(Date);
		expect(dossierMeta?.sha256).toHaveLength(64);
	});

	test("public submission details never leak pending replyAddress or messageId for unknown_external_state email routes", async () => {
		const submissionId = 372818777718394945n;
		const { report, target } = await createWebsiteReport(submissionId);
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "email:abuse@uncertain-host.example.test",
			providerRegistryKey: "email:uncertain-host.example.test",
			providerDisplayName: "Uncertain Host",
			routeType: "email",
			verifiedEmail: "abuse@uncertain-host.example.test",
			resolverProvenance: { source: "test" },
			resolutionSnapshot: { source: "test" },
			status: "verified",
		});
		const delivery = await AbuseRepository.beginEmailDelivery({
			routeId: route.id,
			providerPayload: { source: "test" },
			correlationKey: `email-run:${route.id.toString()}`,
		});
		const sendResult = await sendAbuseEmailRoute({
			reportId: report.reportId,
			routeId: route.id,
			runId: delivery!.run.id,
			recipient: "abuse@uncertain-host.example.test",
			subject: "[Phishing Support] Abuse report for shop.example.com",
			body: "Please investigate.",
			correlationKey: delivery!.run.correlationKey,
			transport: {
				sendMail: async () => {
					throw Object.assign(new Error("socket hang up after DATA"), { code: "ECONNRESET" });
				},
			},
		});
		expect(sendResult.status).toBe("unknown_external_state");
		await AbuseRepository.markUnknownExternalState({
			routeId: route.id,
			runId: delivery!.run.id,
			error: "socket hang up after DATA",
			reason: "smtp_ambiguous",
		});

		const outbound = await AbuseRepository.getOutboundMailForRun(delivery!.run.id);
		expect(outbound?.status).toBe("pending");
		expect(outbound?.replyAddress).toBeTruthy();
		expect(outbound?.messageId).toBeTruthy();

		const details = await getSubmissionDetails(submissionId.toString());
		const serialized = JSON.stringify(details);
		expect(serialized).not.toContain(outbound!.replyAddress!);
		expect(serialized).not.toContain(outbound!.messageId!);
		expect(serialized).not.toContain(outbound!.messageId!.slice(1, -1));
		const mailRoute = details?.reports[0]?.routes.find((item) => item.id === route.id);
		expect(mailRoute?.messages).toHaveLength(1);
		expect(mailRoute?.messages[0]?.rawArtifactId).toBeNull();
		expect(details?.reports[0]?.artifacts.some((artifact) => artifact.id === outbound!.rawArtifactId)).toBeFalse();
		expect(details?.reports[0]?.artifacts.some((artifact) => artifact.kind === "outbound_mail_mime")).toBeFalse();
		expect("messageId" in mailRoute!.messages[0]!).toBe(false);
		expect("replyAddress" in mailRoute!.messages[0]!).toBe(false);
	});
});
