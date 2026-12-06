import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { simpleParser } from "mailparser";

import { SubmissionsEntity } from "../../../db/entities/submissions";
import { useTemporaryDatabase } from "../../../db/test_helpers";
import { AbuseRepository } from "../../repository";
import { resolveAbuseTarget } from "../../resolver";
import { reportConfirmedEmailPhishing, reportConfirmedWebsiteAbuse } from "../../submission_reports";
import { routeContext } from "../../worker/shared";
import type { AbuseMailTransport } from "../../mail/types";
import { defineProvider } from "../kit/provider";
import { reportReference } from "../kit/report_reference";
import { NETCRAFT_MAIL_PROVIDER } from "../netcraft_mail/definition";
import { executeProviderSubmission, ProviderSubmissionUnknownExternalStateError } from "../submission_execution";
import { ProviderSubmissionNotSentError } from "../submission_contracts";
import { listProviderSubmissionProviders } from "../submission_registry_default";
import { APWG_REPORT_MAIL_PROVIDER } from "./definition";
import { apwgReportMailAvailable, apwgReportMailDraft, prepareApwgReportMail, submitApwgReportMail } from "./submission";

useTemporaryDatabase();

const ENVIRONMENT = {
	APWG_REPORT_MAIL_ENABLED: "true",
	SMTP_HOST: "smtp.test.invalid",
	SMTP_USER: "relay-user",
	SMTP_PASS: "relay-pass",
	SMTP_FROM: "Phishing Support <support@phishing.support>",
	REPLY_DOMAIN: "phishing.support",
} as const;
const originalEnvironment = Object.fromEntries(Object.keys(ENVIRONMENT).map((name) => [name, process.env[name]]));

beforeEach(() => Object.assign(process.env, ENVIRONMENT));
afterAll(() => {
	for (const [name, value] of Object.entries(originalEnvironment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

/** A recipient-redacted phishing mail as the analysis stores it: CRLF, folded and non-ASCII headers, an 8-bit body. */
const PHISHING_EML = [
	"From: \"Sparkasse Kundenservice\" <service@sparkasse-sicherheit.example>",
	"To: [redacted] <[redacted]>",
	"Subject: =?utf-8?Q?Ihr_Konto_wurde_eingeschr=C3=A4nkt?=",
	"Message-ID: <a1b2c3@sparkasse-sicherheit.example>",
	"Date: Fri, 04 Dec 2026 09:12:00 +0000",
	"MIME-Version: 1.0",
	"Content-Type: text/plain; charset=utf-8",
	"Content-Transfer-Encoding: 8bit",
	"",
	"Sehr geehrter Kunde [redacted],",
	"bitte bestätigen Sie Ihre Daten: https://sparkasse-sicherheit.example/login?id=42",
	"",
].join("\r\n");

type Sent = { raw: string; envelope: { from: string; to: string[] } };

/** A relay that records every mail it is handed and answers as `answer` says. */
function relay(answer: (call: number) => Promise<{ messageId?: string }> = async () => ({ messageId: "relay-accepted" })) {
	const sent: Sent[] = [];
	const transport: AbuseMailTransport = {
		sendMail: async ({ raw, envelope }) => {
			sent.push({ raw: raw.toString("utf8"), envelope });
			return answer(sent.length);
		},
	};
	return { sent, transport };
}

/** The provider as the registry wires it, with the relay replaced. */
const providerSendingThrough = (transport: AbuseMailTransport) => defineProvider({
	definition: APWG_REPORT_MAIL_PROVIDER,
	available: apwgReportMailAvailable,
	draft: apwgReportMailDraft,
	external: { prepare: prepareApwgReportMail, submit: (context, preflight) => submitApwgReportMail(context, preflight, { transport }) },
});

const smtpError = (message: string, responseCode?: number) => Object.assign(new Error(message), responseCode === undefined ? {} : { responseCode });

let nextSubmissionId = 372157972019056816n;

async function reportEmail(eml = PHISHING_EML) {
	const submissionId = nextSubmissionId++;
	await SubmissionsEntity.create({ id: submissionId, kind: "email", data: { kind: "email" }, dedupeKey: `apwg-mail-${submissionId.toString()}` });
	const report = await reportConfirmedEmailPhishing({ submissionId, analysisText: "A phishing email impersonating a savings bank.", redactedEml: eml, reporter: {} });
	const [target] = await AbuseRepository.listTargets(report.reportId);
	return { submissionId, report, target: target! };
}

async function apwgRoute(eml = PHISHING_EML) {
	const reported = await reportEmail(eml);
	const resolved = await resolveAbuseTarget(reported.target);
	expect(resolved.routes.map((route) => route.providerRegistryKey).sort()).toEqual([APWG_REPORT_MAIL_PROVIDER.key, NETCRAFT_MAIL_PROVIDER.key]);
	const route = await AbuseRepository.upsertResolvedRoute(reported.target.id, resolved.routes.find((candidate) => candidate.providerRegistryKey === APWG_REPORT_MAIL_PROVIDER.key)!);
	return { ...reported, route };
}

const outboundMailOf = async (reportId: bigint, routeId: bigint) => (await AbuseRepository.listMailForReport(reportId))
	.filter((mail) => mail.routeId === routeId && mail.direction === "outbound");

describe("APWG report mail provider", () => {
	test("is registered for email targets only, and as APWG's blocklist intake", () => {
		const registered = listProviderSubmissionProviders().find((provider) => provider.definition.key === APWG_REPORT_MAIL_PROVIDER.key);
		expect(registered?.definition).toMatchObject({ supplemental: true, supplementalTargets: [{ targetType: "email" }], mailbox: "reportphishing@apwg.org" });
	});

	test("forwards the stored recipient-redacted message as its one message/rfc822 attachment, once", async () => {
		const { submissionId, report, route } = await apwgRoute();
		const { sent, transport } = relay();
		const provider = providerSendingThrough(transport);

		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "submitted" });
		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toEqual({ outcome: "not_eligible" });
		expect(sent).toHaveLength(1);
		expect(sent[0]!.envelope).toEqual({ from: "support@phishing.support", to: ["reportphishing@apwg.org"] });

		const mail = await simpleParser(sent[0]!.raw);
		expect(mail.to).toMatchObject({ value: [{ address: "reportphishing@apwg.org" }] });
		expect(mail.from).toMatchObject({ value: [{ address: "support@phishing.support" }] });
		expect(mail.subject).toBe(`Phishing email ${reportReference(report.reportId, route.id)}`);
		expect(mail.text).toContain("confirmed it as phishing");
		expect(mail.text).toContain(`Case: https://phishing.support/submissions/${submissionId.toString()}`);
		expect(mail.attachments).toHaveLength(1);
		const [attachment] = mail.attachments;
		expect(attachment!.contentType).toBe("message/rfc822");
		expect(attachment!.filename).toBe("phishing-email.eml");
		const stored = (await routeContext(route.id)).evidenceArtifacts.find((artifact) => artifact.mimeType === "message/rfc822")!;
		expect(stored.blob.equals(Buffer.from(PHISHING_EML, "utf8"))).toBe(true);
		expect(attachment!.content.equals(stored.blob)).toBe(true);

		// The receipt is the Message-ID the relay took; the sent bytes stay on record with the route.
		const [run] = await AbuseRepository.listProviderRunsForReport(report.reportId);
		expect(run).toMatchObject({ executionStatus: "completed", confirmationId: "relay-accepted", submittedTargets: ["phishing-email"] });
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "submitted" });
		const outbound = await outboundMailOf(report.reportId, route.id);
		expect(outbound).toHaveLength(1);
		expect(outbound[0]).toMatchObject({ status: "sent", toAddresses: ["reportphishing@apwg.org"], messageId: mail.messageId });
	});

	test("attaches a message stored with bare LF line ends byte for byte as well", async () => {
		const lf = PHISHING_EML.replace(/\r\n/g, "\n");
		const { route } = await apwgRoute(lf);
		const { sent, transport } = relay();
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerSendingThrough(transport) })).resolves.toMatchObject({ outcome: "submitted" });
		const [attachment] = (await simpleParser(sent[0]!.raw)).attachments;
		expect(attachment?.contentDisposition).toBe("attachment");
		expect(attachment?.content.equals(Buffer.from(lf, "utf8"))).toBe(true);
	});

	test("uses its own Message-ID as the receipt when the relay names none", async () => {
		const { report, route } = await apwgRoute();
		const { sent, transport } = relay(async () => ({}));
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerSendingThrough(transport) })).resolves.toMatchObject({ outcome: "submitted" });
		const messageId = (await simpleParser(sent[0]!.raw)).messageId;
		expect(messageId).toMatch(/^<abuse-[0-9a-f]{48}@phishing\.support>$/);
		const [run] = await AbuseRepository.listProviderRunsForReport(report.reportId);
		expect(run?.confirmationId).toBe(messageId!);
	});

	test("gets one route per email target: a replayed report and a second resolution add none", async () => {
		const { submissionId, report, target, route } = await apwgRoute();
		const { sent, transport } = relay();
		const provider = providerSendingThrough(transport);
		await executeProviderSubmission({ routeId: route.id, provider });

		// The case's analysis runs again: the same report, the same target, the same route.
		const replayed = await reportConfirmedEmailPhishing({ submissionId, analysisText: "A phishing email impersonating a savings bank.", redactedEml: PHISHING_EML, reporter: {} });
		expect(replayed).toMatchObject({ reportId: report.reportId, created: false });
		expect((await AbuseRepository.listTargets(report.reportId)).map((candidate) => candidate.id)).toEqual([target.id]);
		const again = await resolveAbuseTarget(target);
		const reupserted = await AbuseRepository.upsertResolvedRoute(target.id, again.routes.find((candidate) => candidate.providerRegistryKey === APWG_REPORT_MAIL_PROVIDER.key)!);
		expect(reupserted.id).toBe(route.id);
		const apwgRoutes = (await AbuseRepository.listRoutes(report.reportId)).filter((candidate) => candidate.providerRegistryKey === APWG_REPORT_MAIL_PROVIDER.key);
		expect(apwgRoutes.map((candidate) => candidate.id)).toEqual([route.id]);

		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toEqual({ outcome: "not_eligible" });
		expect(sent).toHaveLength(1);
	});

	test("gets no route while switched off, without SMTP, or for a website", async () => {
		const variants: Array<Partial<Record<keyof typeof ENVIRONMENT, string | undefined>>> = [{ APWG_REPORT_MAIL_ENABLED: undefined }, { APWG_REPORT_MAIL_ENABLED: "false" }, { SMTP_HOST: undefined }, { SMTP_PASS: undefined }];
		for (const variant of variants) {
			Object.assign(process.env, ENVIRONMENT);
			for (const [name, value] of Object.entries(variant)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			const { target } = await reportEmail();
			const resolved = await resolveAbuseTarget(target);
			expect(resolved.routes.map((route) => route.providerRegistryKey)).toEqual([NETCRAFT_MAIL_PROVIDER.key]);
		}

		Object.assign(process.env, ENVIRONMENT);
		const submissionId = nextSubmissionId++;
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: "https://login.example.com/" } }, dedupeKey: `apwg-mail-website-${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({ submissionId, urls: ["https://login.example.com/"], analysisText: "Credential page.", reporter: {}, finding: { finding: "phishing", phishingBasis: "credential_theft" } });
		const targets = await AbuseRepository.listTargets(report.reportId);
		expect(targets.length).toBeGreaterThan(0);
		for (const target of targets) {
			const resolved = await resolveAbuseTarget(target, {
				fetch: async () => new Response("{}", { status: 404 }),
				assertPublicHost: async () => undefined,
				resolveDomainAddresses: async () => [],
				port43Query: async () => "",
			});
			expect(resolved.routes.map((route) => route.providerRegistryKey)).not.toContain(APWG_REPORT_MAIL_PROVIDER.key);
		}
	});

	test("a route made while on goes to a person, unsent, once the switch is turned off", async () => {
		const { route } = await apwgRoute();
		delete process.env.APWG_REPORT_MAIL_ENABLED;
		const { sent, transport } = relay();
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerSendingThrough(transport) })).resolves.toMatchObject({ outcome: "needs_human" });
		expect(sent).toHaveLength(0);
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "needs_human" });
	});

	test("a temporary SMTP refusal never left: the same run is retried and mailed once", async () => {
		const { report, route } = await apwgRoute();
		const { sent, transport } = relay(async (call) => {
			if (call === 1) throw smtpError("451 4.3.0 Try again later", 451);
			return { messageId: "relay-accepted-on-retry" };
		});
		const provider = providerSendingThrough(transport);

		await expect(executeProviderSubmission({ routeId: route.id, provider })).rejects.toBeInstanceOf(ProviderSubmissionNotSentError);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "submitted" });
		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toEqual({ outcome: "not_eligible" });
		expect(sent).toHaveLength(2);
		const runs = await AbuseRepository.listProviderRunsForReport(report.reportId);
		expect(runs.filter((run) => run.routeId === route.id)).toEqual([expect.objectContaining({ executionStatus: "completed", confirmationId: "relay-accepted-on-retry" })]);
		expect((await outboundMailOf(report.reportId, route.id)).map((mail) => mail.status).sort()).toEqual(["failed", "sent"]);
	});

	test("a mail that could not be built before SMTP is retried, never counted as sent", async () => {
		const { route } = await apwgRoute();
		delete process.env.REPLY_DOMAIN;
		const { sent, transport } = relay();
		const provider = providerSendingThrough(transport);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).rejects.toBeInstanceOf(ProviderSubmissionNotSentError);
		expect(sent).toHaveLength(0);

		process.env.REPLY_DOMAIN = ENVIRONMENT.REPLY_DOMAIN;
		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "submitted" });
		expect(sent).toHaveLength(1);
	});

	test("a permanent SMTP refusal settles the route as rejected and is not sent again", async () => {
		const { route } = await apwgRoute();
		const { sent, transport } = relay(async () => { throw smtpError("550 5.7.1 Message rejected as spam", 550); });
		const provider = providerSendingThrough(transport);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "provider_rejected" });
		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toEqual({ outcome: "not_eligible" });
		expect(sent).toHaveLength(1);
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "provider_rejected" });
	});

	test("nodemailer's refusal of the mail itself, without an SMTP code, settles the route as rejected at once", async () => {
		for (const code of ["EENVELOPE", "EMESSAGE", "EINVALIDRECIPIENT"]) {
			const { route } = await apwgRoute();
			const { sent, transport } = relay(async () => { throw Object.assign(new Error(`refused: ${code}`), { code }); });
			const provider = providerSendingThrough(transport);
			await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "provider_rejected" });
			await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toEqual({ outcome: "not_eligible" });
			expect(sent).toHaveLength(1);
		}
	});

	test("a local socket failure before anything left is retried and mailed once", async () => {
		const { route } = await apwgRoute();
		const { sent, transport } = relay(async (call) => {
			if (call === 1) throw Object.assign(new Error("bind failed"), { code: "EADDRNOTAVAIL" });
			return { messageId: "relay-accepted" };
		});
		const provider = providerSendingThrough(transport);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).rejects.toBeInstanceOf(ProviderSubmissionNotSentError);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "submitted" });
		expect(sent).toHaveLength(2);
	});

	test("a send whose answer was lost after the marker is never repeated", async () => {
		const { report, route } = await apwgRoute();
		const { sent, transport } = relay(async () => { throw new Error("Connection closed unexpectedly"); });
		const provider = providerSendingThrough(transport);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).rejects.toBeInstanceOf(ProviderSubmissionUnknownExternalStateError);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toEqual({ outcome: "not_eligible" });
		expect(sent).toHaveLength(1);
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "unknown_external_state" });
		expect((await outboundMailOf(report.reportId, route.id)).map((mail) => mail.status)).toEqual(["pending"]);
	});

	test("refuses a message that changed after its draft was made, before anything is sent", async () => {
		const { route } = await apwgRoute();
		const prepared = await apwgReportMailDraft.prepare({ routeId: route.id, payload: {} });
		if (prepared.outcome !== "ready") throw new Error("Expected a ready APWG mail payload.");
		const tampered = { ...prepared.payload, message: { ...(prepared.payload.message as Record<string, unknown>), sha256: "0".repeat(64) } };
		await expect(apwgReportMailDraft.verify({ routeId: route.id, payload: tampered })).rejects.toThrow("no longer matches the report");
		const rewritten = { ...prepared.payload, mail: { ...(prepared.payload.mail as Record<string, unknown>), body: "Something else." } };
		await expect(apwgReportMailDraft.verify({ routeId: route.id, payload: rewritten })).rejects.toThrow("no longer matches the report");
	});

	test("a message over the size bound is insufficient evidence and is not sent", async () => {
		const oversized = `${PHISHING_EML}${"x".repeat(APWG_REPORT_MAIL_PROVIDER.maximumMessageBytes)}`;
		const { route } = await apwgRoute(oversized);
		const { sent, transport } = relay();
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerSendingThrough(transport) })).resolves.toMatchObject({ outcome: "insufficient_evidence" });
		expect(sent).toHaveLength(0);
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "insufficient_evidence" });
	});
});
