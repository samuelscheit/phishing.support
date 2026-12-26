import { expect, test } from "bun:test";
import { AbuseRepository } from "../abuse/repository";
import { reportConfirmedEmailPhishing, reportConfirmedWebsiteAbuse } from "../abuse/submission_reports";
import { SubmissionsEntity } from "../db/entities/submissions";
import { SubmissionRetriesEntity } from "../db/entities/submission_retries";
import { useTemporaryDatabase } from "../db/test_helpers";
import { emailSubmissionDedupeKey } from "./email";
import { claimRetry, getRetryableSubmission, SubmissionRetryError } from "./retry";
import { createWebsiteSubmission, websiteSubmissionDedupeKey } from "./website";

useTemporaryDatabase();

test("a fresh upload after an interruption between report and verdict preserves the case, report and evidence", async () => {
	const eml = ["From: sender@example.org", "To: person@example.test", "Subject: In-memory report",
		"Date: Sat, 26 Dec 2026 10:00:00 +0000", "Message-ID: <in-memory@example.org>", "", "Local test evidence"].join("\r\n");
	const entry = { kind: "email", data: { kind: "email" }, dedupeKey: emailSubmissionDedupeKey(eml) } as const;
	const submissionId = await SubmissionsEntity.create({ ...entry, id: 101n });
	const { reportId } = await reportConfirmedEmailPhishing({
		submissionId, redactedEml: eml, reporter: {}, analysisText: "Synthetic fixture for an interrupted report.",
	});
	const evidence = await AbuseRepository.listArtifacts(reportId);
	expect(evidence.length).toBeGreaterThan(0);

	await SubmissionsEntity.failRunningEmails();
	const repeat = await SubmissionsEntity.create({ ...entry, id: 102n });
	expect(repeat).toBe(submissionId);
	expect((await AbuseRepository.listReportsForSubmission(submissionId)).map((row) => row.id)).toEqual([reportId]);
	expect(await AbuseRepository.listArtifacts(reportId)).toEqual(evidence);
	expect(await SubmissionsEntity.get(submissionId)).toMatchObject({ status: "reported", reportedAs: "phishing" });
});

test("a report committed after preflight blocks the retry claim and a failed website keeps its original case", async () => {
	const url = "https://review.example.org/";
	const id = await SubmissionsEntity.create({
		kind: "website", data: { kind: "website", website: { url } }, status: "failed",
		dedupeKey: websiteSubmissionDedupeKey(url), reporterCountry: "DE",
	});
	const { submission } = await getRetryableSubmission(id, "website");
	const { reportId } = await reportConfirmedWebsiteAbuse({
		submissionId: id, urls: [url], reporter: {}, analysisText: "Synthetic evidence.",
		finding: { finding: "phishing", phishingBasis: "credential_theft" },
	});
	await expect(claimRetry(submission, "manual")).rejects.toBeInstanceOf(SubmissionRetryError);
	expect(await SubmissionRetriesEntity.listForSubmission(id)).toHaveLength(0);
	const repeats = await Promise.all(Array.from({ length: 5 }, () => createWebsiteSubmission({ url, reporterCountry: "FR", reporterIp: "192.0.2.1" })));
	for (const repeat of repeats) expect(repeat).toMatchObject({ id, status: "reported" });
	expect(await SubmissionsEntity.get(id)).toMatchObject({ reporterCountry: "DE", reporterIp: "192.0.2.1" });
	expect((await AbuseRepository.listReportsForSubmission(id)).map((row) => row.id)).toEqual([reportId]);
});
