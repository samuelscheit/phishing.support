import { describe, expect, test } from "bun:test";

import type { SubmissionDetail, SubmissionReport } from "@/lib/submissions/details";
import { parseMail } from "@/lib/mail/ai";
import { submissionPollIntervalMs } from "./useSubmissionDetail";

function makeSubmission(overrides: Partial<SubmissionDetail> = {}): SubmissionDetail {
	return {
		id: 387603825243985698n,
		kind: "website",
		source: null,
		data: { kind: "website", website: { url: "https://www.metafinance.cc/login" } },
		dedupeKey: "website:https://www.metafinance.cc/login",
		status: "reported",
		info: null,
		reporterCountry: null,
		reporterHeaders: null,
		siteGroup: "metafinance.cc",
		title: "metafinance.cc",
		reportedAs: "phishing",
		verdictOverride: null,
		createdAt: new Date("2026-12-05T13:59:13.000Z"),
		updatedAt: new Date("2026-12-05T14:12:03.505Z"),
		analysisRuns: [],
		reports: [],
		artifacts: [],
		campaigns: [],
		watchFollowUps: [],
		retries: { count: 0, lastAt: null },
		...overrides,
	};
}

function makeReport(overrides: Partial<SubmissionReport> = {}): SubmissionReport {
	return {
		id: 1n,
		submissionId: 387603825243985698n,
		status: "partially_submitted",
		allegationCategory: "phishing",
		target: "www.metafinance.cc",
		primary: true,
		createdAt: new Date("2026-12-05T14:00:00.000Z"),
		latestCheck: null,
		artifacts: [],
		routes: [],
		...overrides,
	} as SubmissionReport;
}

describe("submissionPollIntervalMs", () => {
	test("review decisions refresh on a slower cadence while the case is visible", () => {
		expect(submissionPollIntervalMs(makeSubmission({ status: "review" }))).toBe(60_000);
	});

	test("an email stays live while failed links retry, including when revisiting a reported case", async () => {
		const mail = await parseMail("Subject: Delivery update\r\n\r\nExample message", { getInfo: async () => ({ ip_rdaps: [] }) });
		const submission = makeSubmission({ kind: "email", data: { kind: "email", email: { ...mail, retryingLinks: true } } });
		expect(submissionPollIntervalMs(submission)).toBe(3_000);
		expect(submissionPollIntervalMs({ ...submission, data: { kind: "email", email: mail } })).toBeNull();
	});

	test("returns null when there is no submission", () => {
		expect(submissionPollIntervalMs(null)).toBeNull();
	});

	test.each(["queued", "running"] as const)("polls every 3s while submission status is %s", (status) => {
		expect(submissionPollIntervalMs(makeSubmission({ status }))).toBe(3_000);
	});

	test.each(["reported", "invalid", "failed", "collected", "retracted"] as const)("stops polling when settled in %s state", (status) => {
		expect(submissionPollIntervalMs(makeSubmission({ status }))).toBeNull();
	});

	test("polls every 3s while an analysis run is still running", () => {
		const submission = makeSubmission({
			status: "reported",
			analysisRuns: [{ id: 1n, submissionId: 1n, status: "running" } as SubmissionDetail["analysisRuns"][number]],
		});
		expect(submissionPollIntervalMs(submission)).toBe(3_000);
	});

	test.each(["queued", "running"] as const)("polls every 3s while website investigation is %s", (invStatus) => {
		const submission = makeSubmission({
			status: "reported",
			data: {
				kind: "website",
				website: {
					url: "https://www.metafinance.cc/login",
					investigation: { status: invStatus, updatedAt: "2026-12-05T14:00:00.000Z" },
				},
			},
		});
		expect(submissionPollIntervalMs(submission)).toBe(3_000);
	});

	test("polls every 5s while a report or route is actively dispatching", () => {
		expect(submissionPollIntervalMs(makeSubmission({ reports: [makeReport({ status: "resolving" })] }))).toBe(5_000);
		expect(
			submissionPollIntervalMs(
				makeSubmission({
					reports: [
						makeReport({
							status: "partially_submitted",
							routes: [{ id: 10n, status: "queued", nextWork: [] } as unknown as SubmissionReport["routes"][number]],
						}),
					],
				}),
			),
		).toBe(5_000);
		expect(
			submissionPollIntervalMs(
				makeSubmission({
					reports: [
						makeReport({
							status: "submitted",
							routes: [{ id: 10n, status: "submitted", nextWork: [{ kind: "status_check", at: new Date(), running: true }] } as unknown as SubmissionReport["routes"][number]],
						}),
					],
				}),
			),
		).toBe(5_000);
	});

	test("stops polling for a settled reported case with only background status checks scheduled", () => {
		const submission = makeSubmission({
			status: "reported",
			data: {
				kind: "website",
				website: {
					url: "https://www.metafinance.cc/login",
					investigation: { status: "completed", updatedAt: "2026-12-05T14:12:03.505Z" },
				},
			},
			analysisRuns: [{ id: 1n, submissionId: 1n, status: "completed" } as SubmissionDetail["analysisRuns"][number]],
			reports: [
				makeReport({
					status: "partially_submitted",
					routes: [
						{ id: 1n, status: "needs_human", nextWork: [] },
						{ id: 2n, status: "submitted", nextWork: [{ kind: "status_check", at: new Date("2026-12-11T17:32:21.620Z") }] },
						{ id: 3n, status: "awaiting_provider_reply", nextWork: [] },
					] as unknown as SubmissionReport["routes"],
				}),
			],
		});
		expect(submissionPollIntervalMs(submission)).toBeNull();
	});
});
