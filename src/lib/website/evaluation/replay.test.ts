import { describe, expect, test } from "bun:test";

import { reviewedExamples } from "./reviewed_examples";
import { replayDecisions } from "./replay";

describe("offline replay of reviewed website decisions", () => {
	test("reviewed captures exercise the same ownership, quote and target checks as the reporting path", async () => {
		const run = await replayDecisions(reviewedExamples);
		expect(run.totals).toMatchObject({
			cases: 10, reportedTargets: 3, reviewTargets: 2, incorrectCases: 0, wrongTargets: 0, missedTargets: 0,
			firstReportMs: { count: 0, median: null },
		});
		expect(run.bySource).toMatchObject({ confirmed: 3, withdrawn: 3, unreported: 4 });
		expect(run.cases.find(({ id }) => id === "linked-sign-in")?.actual).toEqual({ report: [], review: ["https://login.example.net/account"] });
		expect(run.cases.find(({ id }) => id === "sign-in-with-transfer")?.actual.report).toEqual(["https://mirror.example.net/session"]);
		expect(run.cases.find(({ id }) => id === "quoted-text-absent")?.actual.report).toEqual([]);
	});

	test("a candidate that reports the wrong page loses the real target and records an erroneous one", async () => {
		const item = reviewedExamples.find(({ id }) => id === "exact-target")!;
		const run = await replayDecisions([item], { candidate: [{
			id: item.id, firstReportMs: 480_000, answers: [
				{ ...item.pages[1]!.answer, impersonatedBrand: "", brandOfficialUrl: "", brandEvidenceSource: "none", evidenceQuote: "Directory" },
				item.pages[0]!.answer,
			],
		}] });
		expect(run.totals).toMatchObject({ wrongTargets: 1, missedTargets: 1, incorrectCases: 1, firstReportMs: { count: 1, median: 480_000 } });
		expect(run.cases[0]!.wrong).toEqual(["https://directory.example.com/list"]);
		expect(run.cases[0]!.missed).toEqual(["https://payment.example.net/billing"]);
	});

	test("holdout campaigns cannot leak into development, even when evaluating only the holdout", async () => {
		const duplicate = { ...reviewedExamples[0]!, id: "another-host", split: "evaluation" };
		await expect(replayDecisions([...reviewedExamples, duplicate], { split: "evaluation" })).rejects.toThrow("both splits");
		await expect(replayDecisions([...reviewedExamples, reviewedExamples[0]])).rejects.toThrow("Duplicate case");
	});

	test("sampling unreported cases is repeatable and has no effect on positive and withdrawn controls", async () => {
		const options = { split: "evaluation" as const, seed: "comparison-1", unreportedSample: 2 };
		const run = await replayDecisions(reviewedExamples, options);
		const repeated = await replayDecisions([...reviewedExamples].reverse(), options);
		expect(run.bySource).toEqual({ confirmed: 2, withdrawn: 1, unreported: 2 });
		expect(run.cases.map((item) => item.id).sort()).toEqual(repeated.cases.map((item) => item.id).sort());
		expect(run.cases.every((item) => item.split === "evaluation")).toBeTrue();
	});

	test("malformed or incomplete candidate batches fail explicitly rather than quietly using baseline answers", async () => {
		const item = reviewedExamples.find(({ id }) => id === "exact-target")!;
		await expect(replayDecisions([item], { candidate: [] })).rejects.toThrow("Missing candidate");
		await expect(replayDecisions([item], { candidate: [{ id: item.id, answers: [{}] }] })).rejects.toThrow("2 answers");
		await expect(replayDecisions([item], { candidate: [{ id: item.id, answers: [{}, {}] }] })).rejects.toThrow("invalid finding");
	});

	test("normalizes officialUrl without trailing slash, non-canonical hostnames, and brand-owned API endpoints on verified mirrors", async () => {
		const mirror = reviewedExamples.find(({ id }) => id === "verified-mirror")!;
		const basePage = mirror.pages[0]!;

		const noSlash = {
			...mirror,
			id: "verified-mirror-no-slash",
			pages: [{ ...basePage, officialUrl: "https://www.example.org" }],
			expected: { report: [], review: [] },
		};
		const nonCanonicalHost = {
			...mirror,
			id: "verified-mirror-non-canonical-host",
			pages: [{ ...basePage, url: "https://REGIONAL.EXAMPLE.NET./" }],
			expected: { report: [], review: [] },
		};
		const brandOwnApi = {
			...mirror,
			id: "verified-mirror-brand-api",
			pages: [{
				...basePage,
				dataSent: [{ url: "https://api.example.org/auth/login", method: "POST", sameSite: false, fields: ["password" as const] }],
			}],
			expected: { report: [], review: [] },
		};
		const tenantDrop = {
			...mirror,
			id: "verified-mirror-tenant-drop",
			pages: [{
				...basePage,
				dataSent: [{ url: "https://docs.google.com/forms/d/e/1FAIpQL/formResponse", method: "POST", sameSite: false, fields: ["password" as const] }],
			}],
			expected: { report: [basePage.url], review: [] },
		};

		const run = await replayDecisions([noSlash, nonCanonicalHost, brandOwnApi, tenantDrop]);
		expect(run.cases.find(({ id }) => id === "verified-mirror-no-slash")?.actual).toEqual({ report: [], review: [] });
		expect(run.cases.find(({ id }) => id === "verified-mirror-non-canonical-host")?.actual).toEqual({ report: [], review: [] });
		expect(run.cases.find(({ id }) => id === "verified-mirror-brand-api")?.actual).toEqual({ report: [], review: [] });
		expect(run.cases.find(({ id }) => id === "verified-mirror-tenant-drop")?.actual).toEqual({ report: [basePage.url], review: [] });
		expect(run.totals.incorrectCases).toBe(0);
	});
});
