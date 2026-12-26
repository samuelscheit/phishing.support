import { describe, expect, test } from "bun:test";

import { ArtifactsEntity } from "../db/entities/artifacts";
import { SubmissionRetriesEntity } from "../db/entities/submission_retries";
import { SubmissionsEntity } from "../db/entities/submissions";
import { AnalysisRunsEntity } from "../db/entities/analysis_runs";
import { useTemporaryDatabase } from "../db/test_helpers";
import { getDb } from "../db";
import { AbuseRepository } from "../abuse/repository";
import { SubmissionRetryError, emailSubmissionDedupeKey, retryEmailAnalysis } from "./email";

useTemporaryDatabase();

describe("emailSubmissionDedupeKey", () => {
	test("deduplicates an exact source message without collapsing unrelated mail from the same sender", () => {
		const first = [
			"From: sender@example.test",
			"Subject: First phishing lure",
			"",
			"Open https://phish.example.test/first",
		].join("\r\n");
		const second = [
			"From: sender@example.test",
			"Subject: Second phishing lure",
			"",
			"Open https://phish.example.test/second",
		].join("\r\n");

		expect(emailSubmissionDedupeKey(first)).toMatch(/^email:[a-f0-9]{64}$/);
		expect(emailSubmissionDedupeKey(first)).toBe(emailSubmissionDedupeKey(first));
		expect(emailSubmissionDedupeKey(second)).not.toBe(emailSubmissionDedupeKey(first));
	});

});

describe("retryEmailAnalysis", () => {
	const EML = ["From: sender@example.test", "To: reporter@example.test", "Subject: Verify your mailbox", "", "Open https://phish.example.test/"].join("\r\n");

	async function emailCase(id: bigint, status: "failed" | "invalid", withSource = true) {
		await SubmissionsEntity.create({ id, kind: "email", data: { kind: "email" }, dedupeKey: `email-retry-${id}`, status });
		if (withSource) await ArtifactsEntity.saveBuffer({ submissionId: id, name: "mail.eml", kind: "eml", mimeType: "message/rfc822", buffer: Buffer.from(EML) });
		return id;
	}

	test("a missing source is refused before the claim: the case stays retryable and no retry is recorded", async () => {
		const id = await emailCase(1n, "failed", false);
		await expect(retryEmailAnalysis(id)).rejects.toBeInstanceOf(SubmissionRetryError);
		expect((await SubmissionsEntity.get(id))?.status).toBe("failed");
		expect(await SubmissionRetriesEntity.listForSubmission(id)).toEqual([]);
	});

	test("a rejected queue insert also rolls back the retry and its history", async () => {
		const id = await emailCase(5n, "failed");
		const db = await getDb();
		db.$client.exec("CREATE TRIGGER reject_retry BEFORE INSERT ON jobs WHEN new.job_type = 'analyze_email' BEGIN SELECT raise(ABORT, 'queue unavailable'); END");
		await expect(retryEmailAnalysis(id)).rejects.toThrow();
		expect((await SubmissionsEntity.get(id))?.status).toBe("failed");
		expect(await SubmissionRetriesEntity.listForSubmission(id)).toEqual([]);
	});

	for (const status of ["invalid", "failed"] as const) {
		test(`a ${status} email keeps its history and concurrent retry requests queue one durable analysis`, async () => {
			const id = await emailCase(2n, status);
			await SubmissionsEntity.update(id, { info: "previous attempt" });
			for (const kind of ["analysis", "classification"] as const) await AnalysisRunsEntity.complete(await AnalysisRunsEntity.create(id, kind));
			const results = await Promise.allSettled([retryEmailAnalysis(id), retryEmailAnalysis(id)]);
			expect(results.filter((result) => result.status === "fulfilled")).toEqual([{ status: "fulfilled", value: { status: "queued" } }]);
			expect((await SubmissionsEntity.get(id))?.status).toBe("queued");
			expect(await SubmissionRetriesEntity.listForSubmission(id)).toEqual([
				expect.objectContaining({ submissionId: id, fromStatus: status, previousInfo: "previous attempt", previousFinding: null, trigger: "manual" }),
			]);
			expect(await AnalysisRunsEntity.listForSubmission(id)).toHaveLength(2);
			expect(await AbuseRepository.claimNextJob("first", 30_000)).toMatchObject({ jobType: "analyze_email", payload: { submissionId: id.toString() } });
			expect(await AbuseRepository.claimNextJob("second", 30_000)).toBeUndefined();
		});
	}
});
