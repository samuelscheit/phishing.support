import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { AbuseRepository } from "../abuse/repository";
import { SubmissionsEntity } from "../db/entities/submissions";
import type { WebsiteSubmissionData } from "../db/schema";
import { useTemporaryDatabase } from "../db/test_helpers";
import notchyAd from "./fixtures/notchy_ad_post.json";
import { parseSyndicatedPost, X_POST_EVIDENCE_NAME, type XPost } from "./post";
import { buildXPostReportRequest, caseXPixelIds, reportCaseXPosts, reportReportedCaseXPosts, X_NOTICE_MAX_LENGTH, xPostFindingOf, xPostNotice, xPostOutcomeText } from "./reporting";

useTemporaryDatabase();

const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
beforeAll(() => { process.env.ABUSE_TRACKING_TOKEN_SECRET = "x-post-reporting-test-secret-of-32-bytes"; });
afterAll(() => {
	if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
	else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
});

const CONFIRMED = new Date("2026-12-11T21:40:00Z");
/** The promoted post that sent readers to the notchy.* ClickFix kit (case 389815957935100182). */
const AD = parseSyndicatedPost(notchyAd, new Date("2026-12-11T22:30:00Z"))!;
const KIT_RESOURCES: WebsiteSubmissionData["kitResources"] = [
	{ url: "https://notchy.fit/assets/portal-analytics.js", mimeType: "application/javascript", size: 5371, sha256: "a".repeat(64), adPixels: ["x-pixel:rlwi9"] },
	{ url: "https://notchy.fit/assets/main.js", mimeType: "application/javascript", size: 1, sha256: "b".repeat(64), adPixels: ["x-pixel:rlwi9", "meta-pixel:123"] },
	{ url: "https://notchy.fit/assets/theme.js", mimeType: "application/javascript", size: 1, sha256: "c".repeat(64) },
];

async function websiteCase(id: bigint, website: WebsiteSubmissionData, status: "running" | "reported" = "running") {
	await SubmissionsEntity.create({ id, kind: "website", data: { kind: "website", website }, dedupeKey: `website-x-${id}`, status });
	return id;
}

describe("the notice X's form takes", () => {
	test("it names the post, its account, where it sends readers, the confirmed site, the ad pixel, the law and the evidence", () => {
		const notice = xPostNotice({ post: AD, finding: "malware", pageUrl: "https://notchy.fit/", confirmedAt: CONFIRMED, pixelIds: ["rlwi9"], caseUrl: "https://phishing.support/submissions/389815957935100182" });
		expect(notice).toBe(
			"Malware advertising: the promoted post https://x.com/joshraymond/status/2131440808431858085 by @joshraymond (X account ID 643723), posted 2026-12-11, "
			+ "shows notchy.dev and sends readers to https://notchy.s.gy/dev, which leads to https://notchy.fit/. "
			+ "Our analysis on 2026-12-11 confirmed that this site distributes malware to the visitors the ad sends there. "
			+ "The site loads X Ads pixel rlwi9, which identifies the X Ads account paying for these ads. "
			+ "Distributing malware is computer sabotage and computer fraud (StGB §202c, §303a, §303b, §263a; EU Directive 2013/40/EU). "
			+ "Please remove the ad and stop the advertiser; a long-standing verified account running such ads is usually hijacked. "
			+ "Evidence: https://phishing.support/submissions/389815957935100182",
		);
		expect(notice.length).toBeLessThanOrEqual(X_NOTICE_MAX_LENGTH);
	});

	test("an ordinary post that links straight to a phishing page names neither a shown domain, a hop nor a pixel", () => {
		const post: XPost = { ...AD, ad: false, destinationUrl: "https://kit.example/login" };
		delete post.displayedDomain;
		const notice = xPostNotice({ post, finding: "phishing", pageUrl: "https://kit.example/login", confirmedAt: CONFIRMED, pixelIds: [] });
		expect(notice).toStartWith("Phishing advertising: the post https://x.com/joshraymond/status/2131440808431858085 by @joshraymond (X account ID 643723), posted 2026-12-11, sends readers to https://kit.example/login. Our analysis");
		expect(notice).toContain("is a phishing page that steals the credentials");
		expect(notice).not.toContain("pixel");
		expect(notice).not.toContain("Evidence:");
	});

	test("long URLs give way to their hosts so the notice fits the form's 1000 characters", () => {
		const post: XPost = { ...AD, destinationUrl: `https://notchy.s.gy/${"d".repeat(500)}` };
		const notice = xPostNotice({ post, finding: "malware", pageUrl: `https://notchy.fit/${"p".repeat(500)}`, confirmedAt: CONFIRMED, pixelIds: ["rlwi9"], caseUrl: "https://phishing.support/submissions/1" });
		expect(notice.length).toBeLessThanOrEqual(X_NOTICE_MAX_LENGTH);
		expect(notice).toContain("sends readers to notchy.s.gy, which leads to notchy.fit.");
		expect(notice).toEndWith("Evidence: https://phishing.support/submissions/1");
	});

	test("the case's X Ads pixels, once each, and no other network's", () => {
		expect(caseXPixelIds({ kitResources: KIT_RESOURCES })).toEqual(["rlwi9"]);
		expect(caseXPixelIds({})).toEqual([]);
	});

	test("only phishing and malware give the notice a ground", () => {
		expect(xPostFindingOf("malware")).toBe("malware");
		expect(xPostFindingOf("phishing_and_malware")).toBe("malware");
		expect(xPostFindingOf("phishing")).toBe("phishing");
		expect(xPostFindingOf("deceptive_funnel")).toBeUndefined();
		expect(xPostFindingOf("impersonation")).toBeUndefined();
		expect(xPostFindingOf(undefined)).toBeUndefined();
	});
});

describe("reporting a case's X posts", () => {
	test("the report names the posting account, observed at the post, keyed by the post alone", () => {
		const request = buildXPostReportRequest({ submissionId: 7n, sourceReportId: 8n, post: AD, finding: "malware", pageUrl: "https://notchy.fit/", confirmedAt: CONFIRMED, pixelIds: ["rlwi9"] });
		expect(request.targets).toEqual([{ ordinal: 0, originalInput: "x-account:joshraymond", originalInputs: ["x-account:joshraymond"], normalizedTarget: "x-account:joshraymond", targetType: "service_account", observedUrls: [AD.url] }]);
		expect(request.idempotencyKey).toBe("x-post:2131440808431858085");
		expect(request.allegationCategory).toBe("malware");
		expect(request.evidence.map((file) => file.filename)).toEqual([X_POST_EVIDENCE_NAME]);
		expect(JSON.parse(request.evidence[0]!.buffer.toString("utf8"))).toMatchObject({ kind: "x_post", sourceReportId: "8", xPixelIds: ["rlwi9"], post: { handle: "joshraymond", ad: true } });
		// A later run reaches the same post at another time and must find this report.
		expect(buildXPostReportRequest({ submissionId: 7n, sourceReportId: 8n, post: AD, finding: "malware", pageUrl: "https://notchy.fit/", confirmedAt: new Date(), pixelIds: [] }).requestPayloadHash).toBe(request.requestPayloadHash);
	});

	test("each post of the confirmed site is reported once, beside the site's report; a post of another site is not", async () => {
		const elsewhere: XPost = { ...AD, postId: "2131440808431858999", url: "https://x.com/joshraymond/status/2131440808431858999", destinationUrl: "https://other.example/" };
		const submissionId = await websiteCase(389815957935100182n, { url: "https://notchy.s.gy/dev", kitResources: KIT_RESOURCES, xPosts: [AD, elsewhere] });
		const params = { submissionId, sourceReportId: 1n, finding: "malware" as const, pageUrl: "https://notchy.fit/", reporter: {} };

		const first = await reportCaseXPosts(params, { now: () => CONFIRMED });
		expect(first.map(xPostOutcomeText)).toEqual([
			"X post https://x.com/joshraymond/status/2131440808431858085 by @joshraymond is being reported to X with a Digital Services Act notice.",
			"X post https://x.com/joshraymond/status/2131440808431858999 by @joshraymond not reported: the post links to https://other.example/, not to the case's site https://notchy.s.gy/dev.",
		]);
		const reportId = "report" in first[0]! ? first[0].report.reportId : undefined;
		const [target] = await AbuseRepository.listTargets(reportId!);
		expect(target).toMatchObject({ normalizedTarget: "x-account:joshraymond", targetType: "service_account", observedUrls: [AD.url] });
		expect((await AbuseRepository.getReport(reportId!))?.description).toContain("The site loads X Ads pixel rlwi9");

		const again = await reportCaseXPosts(params, { now: () => new Date() });
		expect(again.map(xPostOutcomeText)[0]).toBe("X post https://x.com/joshraymond/status/2131440808431858085 by @joshraymond was already reported to X.");
		expect("report" in again[0]! && again[0].report.reportId).toBe(reportId!);
	});

	test("a case without X posts reports nothing", async () => {
		const submissionId = await websiteCase(389815957935100190n, { url: "https://plain.example/" });
		await expect(reportCaseXPosts({ submissionId, sourceReportId: 1n, finding: "phishing", pageUrl: "https://plain.example/", reporter: {} })).resolves.toEqual([]);
	});

	test("a post added to a case already reported goes with the case's site report and the page its verdict rests on", async () => {
		const created: Array<{ sourceReportId: string; pageUrl: string; finding: string }> = [];
		const submissionId = await websiteCase(389815957935100191n, { url: "https://notchy.s.gy/dev", archiveUrl: "https://notchy.fit/", xPosts: [AD], routes: [{ hops: [], siteAssessments: [{ finding: "malware", hopIndex: 0 } as never] }] }, "reported");
		const site = await AbuseRepository.createReport({
			request: { originalRequest: {}, targets: [{ ordinal: 0, originalInput: "notchy.s.gy", originalInputs: ["notchy.s.gy"], normalizedTarget: "notchy.s.gy", targetType: "domain", observedUrls: ["https://notchy.s.gy/dev"] }], allegationCategory: "malware", description: "site", observedUrls: [], evidence: [], requestPayloadHash: "site-hash" },
			reporter: {},
			submissionId,
		});
		await reportReportedCaseXPosts(submissionId, {}, {
			createReport: async ({ request }) => {
				const original = request.originalRequest as { sourceReportId: string; pageUrl: string; finding: string };
				created.push({ sourceReportId: original.sourceReportId, pageUrl: original.pageUrl, finding: original.finding });
				return { reportId: 1n, trackingToken: "t", created: true };
			},
		});
		expect(created).toEqual([{ sourceReportId: site.reportId.toString(), pageUrl: "https://notchy.fit/", finding: "malware" }]);
	});

	test("a case not reported, or reported for what X's form has no ground for, files no X notice now", async () => {
		const createReport = async () => { throw new Error("no report expected"); };
		const running = await websiteCase(389815957935100192n, { url: "https://notchy.s.gy/dev", xPosts: [AD] });
		await expect(reportReportedCaseXPosts(running, {}, { createReport })).resolves.toEqual([]);
		const funnel = await websiteCase(389815957935100193n, { url: "https://notchy.s.gy/dev", xPosts: [AD], routes: [{ hops: [], funnel: { verdict: { finding: "deceptive_funnel" } } as never }] }, "reported");
		await expect(reportReportedCaseXPosts(funnel, {}, { createReport })).resolves.toEqual([]);
	});
});
