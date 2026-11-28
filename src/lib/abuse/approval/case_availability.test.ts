import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { submissions } from "../../db/schema";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { recordSiteCheck } from "../../liveness/repository";
import { ESCALATION_EVENT } from "../escalation/ladder";
import { openEscalationSteps } from "../escalation/manual";
import { AbuseRepository } from "../repository";
import { reportConfirmedWebsiteAbuse } from "../submission_reports";
import { approveDraftedMail, draftMailRoute, listDraftedMails } from "./drafted_mail";

useTemporaryDatabase();

const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
beforeAll(() => { process.env.ABUSE_TRACKING_TOKEN_SECRET = "case-availability-test-secret-32-bytes"; });
afterAll(() => {
	if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
	else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
});

async function createReportWithSubmission(domain = "stale-case.cc") {
	const url = `https://${domain}/login`;
	const submissionId = await SubmissionsEntity.create({
		kind: "website",
		source: "web",
		dedupeKey: `availability:${domain}`,
		data: {
			kind: "website",
			website: { url },
		},
	});
	const created = await reportConfirmedWebsiteAbuse({
		submissionId,
		urls: [url],
		analysisText: "Phishing page impersonating a bank.",
		reporter: {},
		finding: { finding: "malware" },
	});
	const targets = await AbuseRepository.listTargets(created.reportId);
	return { submissionId, reportId: created.reportId, targetId: targets[0]!.id };
}

describe("approval queue availability checks", () => {
	test("openEscalationSteps hides ICANN complaint when the target is taken down or removed", async () => {
		const { reportId, targetId } = await createReportWithSubmission("taken-down.cc");
		await AbuseRepository.appendEvent({
			reportId,
			targetId,
			eventType: ESCALATION_EVENT,
			data: {
				level: 4,
				step: "oversight",
				action: "drafted",
				manual: [{ kind: "icann_complaint", formUrl: "https://icann.org/form", registrar: "ExampleReg", text: "Complaint text" }],
			},
		});

		expect((await openEscalationSteps()).map((s) => s.reportId)).toContain(reportId.toString());

		await recordSiteCheck(
			{ reportId, targetId },
			{
				url: "https://taken-down.cc/login",
				state: "removed",
				httpStatus: 404,
				finalUrl: "https://taken-down.cc/login",
				resolvedAddresses: ["198.51.100.10"],
				hosting: null,
				domainStatuses: [],
				pageFingerprints: null,
				detail: "HTTP 404 Not Found",
				checkedAt: new Date("2026-11-28T12:00:00.000Z"),
			},
		);

		expect((await openEscalationSteps()).map((s) => s.reportId)).not.toContain(reportId.toString());
	});

	test("openEscalationSteps and listDraftedMails dequeue when the underlying submission is deleted", async () => {
		const { submissionId, reportId, targetId } = await createReportWithSubmission("deleted-case.cc");
		await AbuseRepository.appendEvent({
			reportId,
			targetId,
			eventType: ESCALATION_EVENT,
			data: {
				level: 4,
				step: "oversight",
				action: "drafted",
				manual: [{ kind: "icann_complaint", formUrl: "https://icann.org/form", registrar: "ExampleReg", text: "Complaint text" }],
			},
		});
		const route = await draftMailRoute({
			targetId,
			routeKey: "escalation:cert:incident@cert-in.org.in",
			registryKey: "escalation:cert",
			recipient: "incident@cert-in.org.in",
			recipientLabel: "CERT-In",
			draft: { subject: "Phishing report for deleted-case.cc", body: "Please investigate https://deleted-case.cc/login." },
			provenance: { source: "escalation_oversight", kind: "cert" },
			snapshot: { escalationKind: "cert", escalationReason: "AS registered in IN." },
		});

		expect((await openEscalationSteps()).map((s) => s.reportId)).toContain(reportId.toString());
		expect((await listDraftedMails()).map((m) => m.routeId)).toContain(route.id.toString());

		// Marking the underlying submission invalid makes the case unavailable even while rows remain.
		const db = await getDb();
		await db.update(submissions).set({ status: "invalid" }).where(eq(submissions.id, submissionId));

		expect((await openEscalationSteps()).map((s) => s.reportId)).not.toContain(reportId.toString());
		expect((await listDraftedMails()).map((m) => m.routeId)).not.toContain(route.id.toString());
		await expect(approveDraftedMail(route.id)).rejects.toThrow(/no longer available/i);

		// Deleting the underlying submission also removes everything cleanly.
		await db.delete(submissions).where(eq(submissions.id, submissionId));
		expect((await openEscalationSteps()).map((s) => s.reportId)).not.toContain(reportId.toString());
		expect((await listDraftedMails()).map((m) => m.routeId)).not.toContain(route.id.toString());
	});

	test("listDraftedMails and approveDraftedMail block escalation drafts when site is domain_suspended, but keep campaign referrals", async () => {
		const { reportId, targetId } = await createReportWithSubmission("suspended-case.cc");
		const escRoute = await draftMailRoute({
			targetId,
			routeKey: "escalation:cert:cert@example.org",
			registryKey: "escalation:cert",
			recipient: "cert@example.org",
			recipientLabel: "National CERT",
			draft: { subject: "Escalation for suspended-case.cc", body: "Please review https://suspended-case.cc/login." },
			provenance: { source: "escalation_oversight", kind: "cert" },
			snapshot: { escalationKind: "cert", escalationReason: "Unacted report." },
		});
		const refRoute = await draftMailRoute({
			targetId,
			routeKey: "referral:preservation:legal@example.org",
			registryKey: "referral:preservation",
			recipient: "legal@example.org",
			recipientLabel: "Law Enforcement",
			draft: { subject: "Preservation notice", body: "Please preserve records for https://suspended-case.cc/login." },
			provenance: { source: "referral", kind: "preservation_notice" },
			snapshot: { referralMailKind: "preservation_notice" },
		});

		await recordSiteCheck(
			{ reportId, targetId },
			{
				url: "https://suspended-case.cc/login",
				state: "domain_suspended",
				httpStatus: null,
				finalUrl: null,
				resolvedAddresses: [],
				hosting: null,
				domainStatuses: ["client hold"],
				pageFingerprints: null,
				detail: "clientHold",
				checkedAt: new Date("2026-11-28T12:00:00.000Z"),
			},
		);

		const remaining = (await listDraftedMails()).map((m) => m.routeId);
		expect(remaining).not.toContain(escRoute.id.toString());
		expect(remaining).toContain(refRoute.id.toString());
		await expect(approveDraftedMail(escRoute.id)).rejects.toThrow(/no longer available/i);
	});
});
