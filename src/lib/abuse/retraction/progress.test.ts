import { describe, expect, test } from "bun:test";

import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { getSubmissionDetails } from "@/lib/submissions/details";
import { submissionSeo } from "@/lib/seo/submission";
import { navigationHop } from "@/lib/website/test_helpers";
import { recordingSend } from "../host_move/report.fixtures";
import { openEscalationSteps, resolveEscalationStep } from "../escalation/manual";
import { AbuseRepository } from "../repository";
import { retractSubmission, retryCorrection } from "./retract";
import { correctionProgress, listPendingCorrections } from "./progress";
import { retractionKey } from "./events";
import { retractedSiteGroup } from "./guard";
import { AT, CASE, providers, seedCase } from "./test_helpers";

useTemporaryDatabase();

describe("corrections by recipient", () => {
	test("a late correction bounce supersedes the earlier send time and reopens only that recipient", async () => {
		const { site } = await seedCase();
		const { providerFor } = providers();
		const result = await retractSubmission({ submissionId: CASE, reason: "This report was mistaken.", notLegitimate: true },
			{ send: recordingSend().send, providerFor, now: () => AT });
		const id = result.routes.find((route) => route.provider.startsWith("Sollutium"))!.routeId;
		const key = retractionKey(BigInt(id));
		const mail = (await AbuseRepository.listMailForReport(site.reportId)).find((candidate) => candidate.correlationKey === key)!;
		expect((await correctionProgress(CASE)).find((entry) => entry.routeId === id)?.status).toBe("sent");
		expect(await AbuseRepository.settleOutboundMail({ messageId: mail.id, status: "failed", error: "Late bounce" })).toBeTrue();
		const bounced = (await AbuseRepository.listMailForReport(site.reportId)).find((candidate) => candidate.id === mail.id)!;
		expect((await correctionProgress(CASE)).find((entry) => entry.routeId === id)).toMatchObject({ status: "failed", at: bounced.updatedAt.toISOString() });
		expect((await listPendingCorrections()).filter((item) => item.status === "failed").map(({ routeId }) => routeId)).toEqual([id]);
		const retried = recordingSend();
		await retryCorrection(CASE, BigInt(id), { send: retried.send, providerFor });
		expect(retried.sent).toHaveLength(1);
		expect((await correctionProgress(CASE)).find((entry) => entry.routeId === id)?.status).toBe("sent");
		expect((await listPendingCorrections()).filter((entry) => entry.routeId === id)).toEqual([]);
	});

	test("withdrawn sites drop their public accusation while a separate finding and the original evidence survive", async () => {
		await seedCase();
		const url = "https://trylevo.app/";
		const other = "https://hostsync.pro/file";
		await SubmissionsEntity.update(CASE, {
			info: "Phishing confirmed at trylevo.app.",
			data: { kind: "website", website: { url, routes: [{
				hops: [navigationHop(0, url), navigationHop(1, other)], analyzedHopIndex: 0,
				siteAssessments: [
					{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in" },
					{ hopIndex: 1, finding: "malware", evidenceQuote: "An unrelated finding" },
				],
			}] } },
		});
		const reason = "The original site does not collect the information alleged.";
		await retractSubmission({ submissionId: CASE, sites: ["trylevo.app"], reason, notLegitimate: true },
			{ send: recordingSend().send, providerFor: providers().providerFor, now: () => AT });
		const details = (await getSubmissionDetails(CASE.toString()))!;
		expect(details.status).toBe("reported");
		expect(details.reportedAs).toBe("malware");
		expect(details.info).toContain(reason);
		expect(details.info).not.toContain("Phishing confirmed");
		expect(details.data.kind === "website" && details.data.website.routes![0]!.siteAssessments).toMatchObject([
			{ hopIndex: 0, finding: "insufficient_evidence", retractedFinding: "phishing", evidenceQuote: "Sign in" },
			{ hopIndex: 1, finding: "malware", evidenceQuote: "An unrelated finding" },
		]);
		expect(submissionSeo({ ...details, reporterIp: null })).toMatchObject({ tone: "neutral", indexable: false, verdict: "Some findings withdrawn" });
		const original = (await SubmissionsEntity.get(CASE))!;
		expect(original.data.kind === "website" && original.data.website.routes![0]!.siteAssessments![0]!.finding).toBe("phishing");
		const tile = (await SubmissionsEntity.listTiles({ limit: 10, statuses: ["reported"] })).find((row) => row.id === CASE);
		expect(tile?.reportedAs).toBe("malware");
		expect((await SubmissionsEntity.listSitemapEntries(20)).map((item) => item.id)).not.toContain(CASE);
	});

	test("inbox retry tells only the selected recipient and refuses a route from a different case or a standing report", async () => {
		const { payloadHost, busy } = await seedCase();
		const { providerFor } = providers();
		const reason = "The original site does not collect the information alleged.";
		const first = await retractSubmission({ submissionId: CASE, sites: ["trylevo.app"], reason, notLegitimate: true },
			{ send: recordingSend({ refuse: "550 mailbox unavailable" }).send, providerFor, now: () => AT });
		const failed = first.routes.filter((route) => route.action === "failed");
		expect(failed).toHaveLength(2);
		const routeId = BigInt(failed[0]!.routeId);
		const sent = recordingSend();
		const deps = { send: sent.send, providerFor };
		await expect(retryCorrection(CASE + 1n, routeId, deps)).rejects.toThrow("withdrawn report");
		await expect(retryCorrection(CASE, (await AbuseRepository.listRoutes(payloadHost.reportId))[0]!.id, deps)).rejects.toThrow("withdrawn report");
		expect((await retryCorrection(CASE, busy, deps)).action).toBe("in_flight");
		expect(sent.sent).toEqual([]);
		expect((await retryCorrection(CASE, routeId, deps)).action).toBe("retraction_sent");
		expect((await retryCorrection(CASE, routeId, deps)).action).toBe("already_retracted");
		expect(sent.sent).toHaveLength(1);
		expect(sent.sent[0]!.body).toContain(reason);
		expect(sent.sent[0]!.body).not.toContain("legitimate brand");
		expect((await listPendingCorrections()).filter((item) => item.status === "failed").map((item) => item.routeId)).toEqual([failed[1]!.routeId]);
		expect((await getSubmissionDetails(CASE.toString()))?.corrections?.map((row) => row.target)).not.toContain("hostsync.pro");
		expect((await AbuseRepository.getReport(payloadHost.reportId))?.status).toBe("submitted");
	});

	test("the public case shows pending, failed, manual and completed notices separately without exposing private errors", async () => {
		const { site } = await seedCase();
		expect(await correctionProgress(CASE)).toEqual([]);
		const { providerFor } = providers();
		await retractSubmission({ submissionId: CASE, reason: "The sign-in was not corroborated.", notLegitimate: true },
			{ send: recordingSend({ refuse: "550 internal rejection detail" }).send, providerFor, now: () => AT });
		const progress = await correctionProgress(CASE);
		expect(progress).toHaveLength(10);
		expect(progress.filter((item) => item.reportId === site.reportId.toString()).map(({ status }) => status).sort()).toEqual(
			["canceled", "canceled", "failed", "failed", "in_flight", "manual", "sent"],
		);
		expect(JSON.stringify(progress)).not.toContain("internal rejection detail");
		const pending = await listPendingCorrections();
		expect(pending.map(({ status }) => status).sort()).toEqual(["failed", "failed", "in_flight", "in_flight"]);
		expect(pending.every((item) => item.caseHref === `/submissions/${CASE}`)).toBeTrue();
		expect(pending.find((item) => item.status === "failed")?.reason).toContain("internal rejection detail");
		const manual = (await openEscalationSteps()).find((step) => step.kind === "retraction" && step.provider === "NameSilo Phishing Report")!;
		await resolveEscalationStep(BigInt(manual.eventId), "filed");
		expect((await correctionProgress(CASE)).find((item) => item.provider === "NameSilo Phishing Report")?.status).toBe("resolved");
		const details = await getSubmissionDetails(CASE.toString());
		expect(details?.corrections).toEqual(await correctionProgress(CASE));
		expect(details?.info).not.toContain("providers that had received one were asked");
	});

	test("replaying a site-only correction restores the original decision and leaves the rest of the case standing", async () => {
		const { site, payloadHost } = await seedCase();
		const { providerFor } = providers();
		const reason = "The original site does not collect the information alleged.";
		const first = await retractSubmission({ submissionId: CASE, sites: ["trylevo.app"], reason, notLegitimate: true },
			{ send: recordingSend({ refuse: "550 mailbox unavailable" }).send, providerFor, now: () => AT });
		expect(first.routes.filter((route) => route.action === "failed")).toHaveLength(2);
		const sent = recordingSend();
		const again = await retractSubmission({ submissionId: CASE, sites: ["trylevo.app"], reason: "a different reason" }, { send: sent.send, providerFor });
		expect(again.verdict).toEqual({ verdict: "insufficient_evidence", ownership: "unverified", reason, at: AT.toISOString() });
		expect(sent.sent).toHaveLength(2);
		expect(sent.sent.every((message) => message.body.includes(reason) && !message.body.includes("legitimate brand"))).toBeTrue();
		expect((await AbuseRepository.getReport(payloadHost.reportId))?.status).toBe("submitted");
		expect((await AbuseRepository.getReport(site.reportId))?.status).toBe("canceled");
		expect((await SubmissionsEntity.get(CASE))?.status).toBe("reported");
		expect((await getSubmissionDetails(CASE.toString()))?.status).toBe("reported");
	});

	test("a replay of the same decision without the original sites cannot broaden it to unrelated reports", async () => {
		const { payloadHost } = await seedCase();
		const { providerFor } = providers();
		const reason = "The original site does not collect the information alleged.";
		await retractSubmission({ submissionId: CASE, sites: ["trylevo.app"], reason, notLegitimate: true },
			{ send: recordingSend({ refuse: "550 mailbox unavailable" }).send, providerFor, now: () => AT });
		const replay = await retractSubmission({ submissionId: CASE, reason: "A retry may not rewrite the operator decision." }, { send: recordingSend().send, providerFor });
		expect(replay.cases).toEqual([]);
		expect(replay.reports).not.toContain(payloadHost.reportId.toString());
		expect(replay.verdict).toMatchObject({ ownership: "unverified", reason, at: AT.toISOString() });
		expect((await AbuseRepository.getReport(payloadHost.reportId))?.status).toBe("submitted");
		expect((await SubmissionsEntity.get(CASE))?.status).toBe("reported");
		await expect(retractSubmission({ submissionId: CASE, reason, sites: ["trylevo.app"], wholeCase: true, dryRun: true })).rejects.toThrow("both");
		const whole = await retractSubmission({ submissionId: CASE, reason, wholeCase: true, dryRun: true });
		expect(whole.cases).toEqual([CASE.toString()]);
		expect(whole.reports).toContain(payloadHost.reportId.toString());
		// Expanding the scope later must not retroactively vouch for the original site.
		const final = await retractSubmission({ submissionId: CASE, reason: "The asset host is the legitimate operator's.", wholeCase: true },
			{ send: recordingSend().send, providerFor });
		expect(final.siteGroups).not.toContain("trylevo.app");
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();
		expect((await getSubmissionDetails(CASE.toString()))?.status).toBe("retracted");
	});
});
