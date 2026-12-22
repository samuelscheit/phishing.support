import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { runReportInvestigation, type InvestigationDependencies } from "../../investigation/run";
import { readInvestigationJobPayload } from "../../investigation/payload";
import type { WebsiteNavigationHop, WebsiteSiteAssessment } from "../../website/types";
import { AbuseRepository } from "../repository";
import { jobs, retractedSiteGroups } from "../schema";
import { siteGroupOf } from "../../network/registered_domain";
import { reportConfirmedWebsiteAbuse } from "../submission_reports";
import { ArtifactsEntity } from "../../db/entities/artifacts";
import { chainHopBodyFileName } from "../../website/visit/capture_files";
import { buildRedirectorRequest, reportRedirectors, type RedirectorReportDependencies } from "./redirector_report";
import { chainFeedersOf, enqueueRedirectorWatch, redirectorOf, watchDedupeKey, type RedirectorCheck, type RedirectorOf } from "./redirector_watch";
import { navigationHop } from "../../website/test_helpers";

const ROTATOR = "https://openanonymity.chat/x/?ots-cmpgn-refer=TEST_REFERRER";
const ROTATOR_PAGE = `<meta http-equiv="refresh" content="0;url=https://assistdeparments-x.com//"><script>window.location.replace("https://assistdeparments-x.com/");</script>`;
const CAPTURED_AT = new Date("2026-11-11T11:18:20.000Z");
const CHECKED_AT = "2026-11-11T11:19:00.000Z";
// A decodable 1×1 PNG: the destination's screenshot evidence.
const SCREENSHOT = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");


/** Production case 378865704574652495: the redirector, submitted by hand, sent the case on to the X clone. */
const ROTATOR_HOPS = [navigationHop(0, ROTATOR, { redirectTo: "https://assistdeparments-x.com/" }), navigationHop(1, "https://assistdeparments-x.com/", { contentCaptured: true })];

const REDIRECTOR: RedirectorOf = { url: ROTATOR, destinationUrl: "https://assistdeparments-x.com/", recorded: { caseId: 378865704574652495n, createdAt: CAPTURED_AT, hops: ROTATOR_HOPS }, reportedInCase: false };
const STILL_FORWARDING: RedirectorCheck = {
	kind: "destination",
	url: "https://assistdeparments-x.com/",
	urls: [ROTATOR, "https://assistdeparments-x.com/"],
	page: { url: ROTATOR, status: 200, html: ROTATOR_PAGE },
};
const X_LOGIN = { finding: "phishing" as const, phishingBasis: "credential_theft" as const };

const evidenceJson = (request: ReturnType<typeof buildRedirectorRequest>) => JSON.parse(request.evidence[0]!.buffer.toString("utf8"));

describe("the report of a redirector", () => {
	test("states what the URL did and keeps the recorded chain and today's check as evidence", () => {
		const request = buildRedirectorRequest({
			submissionId: 378865919855693904n,
			sourceReportId: 378866156691263576n,
			redirector: REDIRECTOR,
			destination: { url: "https://assistdeparments-x.com/", finding: X_LOGIN, evidenceQuote: "Email or username" },
			check: { ...STILL_FORWARDING, checkedAt: CHECKED_AT },
			pageScreenshot: { buffer: SCREENSHOT, mimeType: "image/png" },
		});
		expect(request.allegationCategory).toBe("phishing");
		expect(request.targets.map(({ normalizedTarget }) => normalizedTarget)).toEqual(["openanonymity.chat"]);
		expect(request.observedUrls).toEqual([{ target: "openanonymity.chat", urls: [ROTATOR] }]);
		expect(request.description).toBe([
			"This URL forwards visitors to a confirmed credential phishing page: on 2026-11-11T11:18:20.000Z it sent our capture to https://assistdeparments-x.com/, which we confirmed as credential phishing.",
			`Redirect mechanism observed in page source:\n<meta http-equiv="refresh" content="0;url=https://assistdeparments-x.com//">`,
			`That page shows: "Email or username".`,
			"Checked again at 2026-11-11T11:19:00.000Z: it serves a page that immediately sends the visitor on to https://assistdeparments-x.com/.",
			"Disabling this URL stops the links already handed out for this campaign from reaching its current page and the ones it moves to next.",
		].join("\n"));
		expect(request.evidence.map(({ filename, mimeType }) => [filename, mimeType])).toEqual([["redirector-evidence.json", "application/json"], ["lure-page.png", "image/png"]]);
		const evidence = evidenceJson(request);
		expect(evidence.recorded).toEqual({
			capturedAt: CAPTURED_AT.toISOString(),
			caseId: "378865704574652495",
			chain: [{ url: ROTATOR, status: 200, redirectTo: "https://assistdeparments-x.com/" }, { url: "https://assistdeparments-x.com/", status: 200 }],
		});
		expect(evidence.check).toEqual({
			checkedAt: CHECKED_AT,
			kind: "destination",
			urls: STILL_FORWARDING.urls,
			destination: "https://assistdeparments-x.com/",
			page: { url: ROTATOR, status: 200, html: ROTATOR_PAGE, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
		});
		// One report per redirector, whichever case reached it.
		expect(request.idempotencyKey).toMatch(/^redirector:378865919855693904:[a-f0-9]{32}$/);
	});

	test("collapses consecutive hops on the same site in the delivery chain and omits it for two-site hops", () => {
		const repeatedTwoSiteHops = [
			navigationHop(0, "https://custemere-area.gauravwebdev1991.workers.dev/"),
			navigationHop(1, "https://custemere-area.gauravwebdev1991.workers.dev/"),
			navigationHop(2, "https://tuvan.acman.vn/arubait/login.php"),
			navigationHop(3, "https://tuvan.acman.vn/arubait/log.php"),
			navigationHop(4, "https://tuvan.acman.vn/arubait/"),
			navigationHop(5, "https://tuvan.acman.vn/arubait/"),
		];
		const twoSite = buildRedirectorRequest({
			submissionId: 389480179669405866n,
			sourceReportId: 389487183477610907n,
			redirector: {
				url: "https://custemere-area.gauravwebdev1991.workers.dev/",
				destinationUrl: "https://tuvan.acman.vn/arubait/login.php",
				recorded: { caseId: 389480179669405866n, createdAt: CAPTURED_AT, hops: repeatedTwoSiteHops },
				reportedInCase: false,
			},
			destination: { url: "https://tuvan.acman.vn/arubait/login.php", finding: X_LOGIN },
			check: { kind: "stays", urls: ["https://custemere-area.gauravwebdev1991.workers.dev/"], checkedAt: CHECKED_AT },
		});
		expect(twoSite.description).not.toContain("Observed delivery chain:");

		const threeSiteHops = [
			navigationHop(0, "https://doorway-test.org/start"),
			navigationHop(1, "https://doorway-test.org/start"),
			navigationHop(2, "https://hop-test.net/go"),
			navigationHop(3, "https://hop-test.net/go?step=2"),
			navigationHop(4, "https://phish-test.com/login"),
			navigationHop(5, "https://phish-test.com/card"),
			navigationHop(6, "https://phish-test.com/card"),
		];
		const threeSite = buildRedirectorRequest({
			submissionId: 389480179669405866n,
			sourceReportId: 389487183477610907n,
			redirector: {
				url: "https://doorway-test.org/start",
				destinationUrl: "https://phish-test.com/login",
				recorded: { caseId: 389480179669405866n, createdAt: CAPTURED_AT, hops: threeSiteHops },
				reportedInCase: false,
			},
			destination: { url: "https://phish-test.com/login", finding: X_LOGIN },
			check: { kind: "stays", urls: ["https://doorway-test.org/start"], checkedAt: CHECKED_AT },
		});
		expect(threeSite.description).toContain("Observed delivery chain: https://doorway-test.org/start -> https://hop-test.net/go -> https://phish-test.com/login.");
	});

	test("says when the redirector has moved on, redirects by HTTP, or only forwards browsers", () => {
		const build = (check: RedirectorCheck, finding = X_LOGIN as Parameters<typeof buildRedirectorRequest>[0]["destination"]["finding"]) => buildRedirectorRequest({
			submissionId: 1n,
			sourceReportId: 2n,
			redirector: { ...REDIRECTOR, destinationUrl: "https://x-com.email/" },
			destination: { url: "https://x-com.email/", finding },
			check: { ...check, checkedAt: CHECKED_AT },
		});
		const moved = build(STILL_FORWARDING);
		expect(moved.description).toContain("it serves a page that immediately sends the visitor on to https://assistdeparments-x.com/. That is a new host: the campaign moves its pages to new hosts and keeps handing out this URL.");
		expect(moved.description).not.toContain("That page shows");
		expect(moved.evidence).toHaveLength(1);
		expect(build({ kind: "destination", url: "https://x-com.email/login", urls: [] }).description).toContain("Checked again at 2026-11-11T11:19:00.000Z: it redirects to https://x-com.email/login.\n");
		expect(build({ kind: "stays", urls: [ROTATOR] }).description).toContain("the URL still answers; it sends a browser on by script, which a plain HTTP request does not run.");
		const malware = build(STILL_FORWARDING, { finding: "malware" });
		expect(malware.allegationCategory).toBe("malware");
		expect(malware.description).toStartWith("This URL forwards visitors to a confirmed malware distribution page:");
		expect(build(STILL_FORWARDING, { finding: "phishing", phishingBasis: "payment_fraud" }).description).toStartWith("This URL forwards visitors to a confirmed payment fraud page:");
	});
});

const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
beforeAll(() => { process.env.ABUSE_TRACKING_TOKEN_SECRET = "redirector-test-secret-at-least-32-bytes!"; });
afterAll(() => {
	if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
	else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
});

const X_PAGE = { finding: "phishing" as const, phishingBasis: "credential_theft" as const, evidenceQuote: "Email or username" };

/**
 * A case whose chain went through `hops` to the page it confirmed and reported, the chain's last page:
 * every hop of the page's site shares its verdict, the others showed nothing.
 */
async function confirmedThrough(id: bigint, hops: WebsiteNavigationHop[], verdicts: Record<number, WebsiteSiteAssessment> = {}) {
	const pageUrl = hops.at(-1)!.url;
	const site = new URL(pageUrl).hostname;
	const assessments: WebsiteSiteAssessment[] = hops.map((hop) => verdicts[hop.index] ?? (hop.hostname === site ? { ...X_PAGE, hopIndex: hop.index, judgedHopIndex: hops.at(-1)!.index } : { hopIndex: hop.index, finding: "insufficient_evidence" }));
	await SubmissionsEntity.create({
		id,
		kind: "website",
		data: { kind: "website", website: { url: hops[0]!.url, archiveUrl: pageUrl, routes: [{ hops, analyzedHopIndex: hops.at(-1)!.index, siteAssessments: assessments }] } },
		dedupeKey: `website-${id.toString()}`,
		status: "reported",
	});
	const created = await reportConfirmedWebsiteAbuse({
		submissionId: id,
		urls: [pageUrl],
		analysisText: "The page impersonates X and asks for the account's email or username.",
		reporter: { reporterCountry: "CH" },
		finding: X_LOGIN,
		screenshots: [{ filename: "website.png", png: SCREENSHOT }],
	});
	return { ...created, pageUrl };
}

/** The report step with no network: a fixed popular list and today's check. */
function offline(check: RedirectorCheck = STILL_FORWARDING, popular: string[] = ["x.com", "pstmrk.it"]) {
	const checked: string[] = [];
	let listLoads = 0;
	const dependencies: RedirectorReportDependencies = {
		loadPopularDomains: async () => { listLoads++; return new Set(popular); },
		checkRedirector: async (url) => { checked.push(url); return check; },
		now: () => new Date(CHECKED_AT),
	};
	return { dependencies, checked, listLoads: () => listLoads };
}

const reportsOn = async (submissionId: bigint) => AbuseRepository.listReportsForSubmission(submissionId);

describe("reporting a confirmed page's redirector", () => {
	useTemporaryDatabase();

	test("files one linked report against the redirector, whichever of its destinations is reported", async () => {
		const first = await confirmedThrough(440000000000000002n, ROTATOR_HOPS);
		const net = offline();
		const [outcome] = await reportRedirectors({ reportId: first.reportId, pageUrl: first.pageUrl, submissionId: 440000000000000002n, finding: X_LOGIN, reporter: { reporterCountry: "CH" }, pageScreenshot: async () => ({ buffer: SCREENSHOT, mimeType: "image/png" }) }, net.dependencies);
		expect(outcome).toMatchObject({ kind: "reported", role: "redirector", url: ROTATOR, report: { created: true } });
		expect(net.checked).toEqual([ROTATOR]);
		const linked = await AbuseRepository.getReport(outcome?.kind === "reported" ? outcome.report.reportId : 0n);
		expect(linked).toMatchObject({ submissionId: 440000000000000002n, allegationCategory: "phishing" });
		// The capture time is when the case that went through the redirector was opened.
		const recorded = await SubmissionsEntity.get(440000000000000002n);
		expect(linked?.description).toContain(`on ${recorded!.createdAt.toISOString()} it sent our capture to https://assistdeparments-x.com/`);
		expect((await AbuseRepository.listTargets(linked!.id)).map(({ normalizedTarget }) => normalizedTarget)).toEqual(["openanonymity.chat"]);

		// The watch's visit of the redirector later reached the next host.
		const next = await confirmedThrough(440000000000000004n, [navigationHop(0, ROTATOR, { redirectTo: "https://next-kit-host.com/" }), navigationHop(1, "https://next-kit-host.com/", { contentCaptured: true })]);
		const [again] = await reportRedirectors({ reportId: next.reportId, pageUrl: next.pageUrl, submissionId: 440000000000000004n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined }, offline().dependencies);
		expect(again).toMatchObject({ kind: "reported", role: "redirector", report: { reportId: linked!.id, created: false } });
	});

	test("leaves out a mail provider's click tracker, a shortener, and a redirector that is gone, and stops upstream at a well-known boundary", async () => {
		const tracker = await confirmedThrough(440000000000000012n, [
			navigationHop(0, "https://upstream-newsletter.example/click", { status: 302, redirectTo: "https://track.pstmrk.it/3s/kit" }),
			navigationHop(1, "https://track.pstmrk.it/3s/kit", { status: 302, redirectTo: "https://kit-a-host.com/" }),
			navigationHop(2, "https://kit-a-host.com/", { contentCaptured: true }),
		]);
		const trackerNet = offline();
		expect(await reportRedirectors({ reportId: tracker.reportId, pageUrl: tracker.pageUrl, submissionId: 440000000000000012n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined }, trackerNet.dependencies))
			.toEqual([{ kind: "skipped", role: "redirector", url: "https://track.pstmrk.it/3s/kit", reason: "a well-known site (Tranco top list), such as a mail provider's click tracker" }]);
		expect(trackerNet.checked).toEqual([]);

		const shortener = await confirmedThrough(440000000000000014n, [
			navigationHop(0, "https://bit.ly/3kitXyz", { status: 301, redirectTo: "https://kit-b-host.com/" }),
			navigationHop(1, "https://kit-b-host.com/", { contentCaptured: true }),
		]);
		const shortenerNet = offline();
		expect(await reportRedirectors({ reportId: shortener.reportId, pageUrl: shortener.pageUrl, submissionId: 440000000000000014n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined }, shortenerNet.dependencies))
			.toMatchObject([{ kind: "skipped", role: "redirector", reason: "a shared link service, whose links are reported to the service itself" }]);
		expect(shortenerNet.listLoads()).toBe(0);

		const supportedShortener = await confirmedThrough(440000000000000015n, [
			navigationHop(0, "https://upstream-above-shortener.example/go", { status: 302, redirectTo: "https://tinyurl.com/notchy123" }),
			navigationHop(1, "https://tinyurl.com/notchy123", { status: 301, redirectTo: "https://kit-short-host.com/" }),
			navigationHop(2, "https://kit-short-host.com/", { contentCaptured: true }),
		]);
		const supportedNet = offline({ kind: "destination", url: "https://kit-short-host.com/", urls: ["https://tinyurl.com/notchy123", "https://kit-short-host.com/"] });
		const supportedOutcomes = await reportRedirectors({ reportId: supportedShortener.reportId, pageUrl: supportedShortener.pageUrl, submissionId: 440000000000000015n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined }, supportedNet.dependencies);
		expect(supportedOutcomes).toHaveLength(1);
		expect(supportedOutcomes[0]).toMatchObject({ kind: "reported", role: "redirector", url: "https://tinyurl.com/notchy123", report: { created: true } });
		const shortReports = await reportsOn(440000000000000015n);
		const shortReport = shortReports.find((r) => r.id !== supportedShortener.reportId);
		expect(shortReport).toBeDefined();
		const shortTargets = await AbuseRepository.listTargets(shortReport!.id);
		expect(shortTargets).toMatchObject([{ normalizedTarget: "short-link:tinyurl.com/notchy123", targetType: "service_account" }]);

		const gone = await confirmedThrough(440000000000000016n, ROTATOR_HOPS.map((item) => ({ ...item, url: item.url.replace("assistdeparments-x.com", "kit-c-host.com"), redirectTo: item.redirectTo?.replace("assistdeparments-x.com", "kit-c-host.com") })));
		expect(await reportRedirectors({ reportId: gone.reportId, pageUrl: gone.pageUrl, submissionId: 440000000000000016n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined }, offline({ kind: "unreachable", reason: "queryA ENOTFOUND openanonymity.chat", urls: [] }).dependencies))
			.toEqual([{ kind: "skipped", role: "redirector", url: ROTATOR, reason: "it no longer answers (queryA ENOTFOUND openanonymity.chat)" }]);
		for (const id of [440000000000000012n, 440000000000000014n, 440000000000000016n]) expect(await reportsOn(id)).toHaveLength(1);
	});

	test("does nothing for a direct submission, and skips a non-doorway interactive page while stopping upstream", async () => {
		const net = offline();
		const direct = await confirmedThrough(440000000000000021n, [navigationHop(0, "https://kit-d-host.com/", { contentCaptured: true })]);
		expect(await reportRedirectors({ reportId: direct.reportId, pageUrl: direct.pageUrl, submissionId: 440000000000000021n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => { throw new Error("must not be read"); } }, net.dependencies)).toEqual([]);
		expect(net.listLoads()).toBe(0);

		const stepped = await confirmedThrough(440000000000000022n, [
			navigationHop(0, "https://pre-blog.example/", { redirectTo: "https://blog-e.com/" }),
			navigationHop(1, "https://blog-e.com/", { redirectTo: "https://kit-e-host.com/", visitorStep: { submitted: [] } }),
			navigationHop(2, "https://kit-e-host.com/", { contentCaptured: true }),
		]);
		const outcomes = await reportRedirectors(
			{ reportId: stepped.reportId, pageUrl: stepped.pageUrl, submissionId: 440000000000000022n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => { throw new Error("must not be read"); } },
			{
				...offline({ kind: "stays", urls: ["https://blog-e.com/"], page: { url: "https://blog-e.com/", status: 200, html: "<html><body>Ordinary blog post</body></html>" } }).dependencies,
				classifyDoorway: async () => ({ finding: "not_doorway", reason: "independent blog post" }),
			},
		);
		expect(outcomes).toEqual([{ kind: "skipped", role: "doorway", url: "https://blog-e.com/", reason: "independent blog post" }]);
		expect(await reportsOn(440000000000000022n)).toHaveLength(1);
	});

	test("reports the full multi-hop malware delivery chain (doorway + all automatic redirectors), enriches evidence, and watches from the top", async () => {
		const subId = 440000000000000045n;
		const DOORWAY_URL = "https://macfilemegaz.com/?utm_source=chatgpt.com";
		const MID_URL = "https://getmacapps.org/?h=e40c2afc7ac558a5569606655fa81a64&z=182";
		const LOADER_URL = "https://macstorehub.download/?m=182&token=abc";
		const DEST_URL = "https://macorax.com/";
		const DOORWAY_HTML = `<html><body><h1>Premium Download Hub</h1><button onclick="goNow()">Download for Windows</button><script>var _a = "aHR0cHM6Ly9nZXRtYWNhcHBzLm9yZy8/"; function goNow() { var w = window.open('', '_blank'); w.location.href = atob(_a); }</script></body></html>`;
		const MID_HTML = `<script>window.open("${LOADER_URL}", "_self");</script>`;
		const LOADER_HTML = `<script>const finalRedirectURL = '${DEST_URL}'; window.location.href = finalRedirectURL;</script>`;

		const chain = [
			navigationHop(0, DOORWAY_URL, { redirectTo: MID_URL, visitorStep: { submitted: [] }, contentCaptured: true, bodyCaptured: true }),
			navigationHop(1, MID_URL, { redirectTo: LOADER_URL }),
			navigationHop(2, LOADER_URL, { redirectTo: DEST_URL }),
			navigationHop(3, DEST_URL, { contentCaptured: true }),
		];
		const page = await confirmedThrough(subId, chain);
		await ArtifactsEntity.saveBuffer({
			submissionId: subId,
			name: chainHopBodyFileName(0, 0),
			kind: "website_hop_body",
			mimeType: "application/octet-stream",
			archivedAt: CAPTURED_AT,
			buffer: Buffer.from(DOORWAY_HTML, "utf8"),
		});
		await enqueueRedirectorWatch(page.reportId, subId, DEST_URL, new Date(CHECKED_AT));

		const outcomes = await reportRedirectors(
			{
				reportId: page.reportId,
				pageUrl: DEST_URL,
				submissionId: subId,
				finding: { finding: "malware" },
				reporter: { reporterCountry: "DE" },
				pageScreenshot: async () => ({ buffer: SCREENSHOT, mimeType: "image/png" }),
				payloads: [{ url: "https://5ztzs.angelinnhotels.com/ConvertImagesToWebP.sh", sha256: "deadbeef".repeat(8), verdict: "malwarebazaar: malicious" }],
			},
			{
				loadPopularDomains: async () => new Set(["x.com", "pstmrk.it"]),
				checkRedirector: async (url) => {
					if (url === LOADER_URL) return { kind: "destination", url: DEST_URL, urls: [LOADER_URL, DEST_URL], page: { url: LOADER_URL, status: 200, html: LOADER_HTML } };
					if (url === MID_URL) return { kind: "destination", url: DEST_URL, urls: [MID_URL, LOADER_URL, DEST_URL], page: { url: MID_URL, status: 200, html: MID_HTML } };
					return { kind: "stays", urls: [DOORWAY_URL], page: { url: DOORWAY_URL, status: 200, html: DOORWAY_HTML } };
				},
				classifyDoorway: async () => ({
					finding: "dedicated_doorway",
					reason: "Fake download hub using Base64-obfuscated goNow() into malware TDS",
					evidenceQuote: "Premium Download Hub",
					redirectSnippet: `var _a = "aHR0cHM6Ly9nZXRtYWNhcHBzLm9yZy8/";`,
				}),
				now: () => new Date(CHECKED_AT),
			},
		);

		expect(outcomes.map(({ kind, role, url }) => ({ kind, role, url }))).toEqual([
			{ kind: "reported", role: "redirector", url: LOADER_URL },
			{ kind: "reported", role: "redirector", url: MID_URL },
			{ kind: "reported", role: "doorway", url: DOORWAY_URL },
		]);

		const allReports = await reportsOn(subId);
		expect(allReports).toHaveLength(4);
		const doorwayReport = allReports.find((r) => r.idempotencyKey?.startsWith("doorway:"))!;
		expect(doorwayReport).toBeDefined();
		expect(doorwayReport.description).toContain("This doorway page funnels visitors into a confirmed malware distribution chain");
		expect(doorwayReport.description).toContain("Observed delivery chain:");
		expect(doorwayReport.description).toContain(`var _a = "aHR0cHM6Ly9nZXRtYWNhcHBzLm9yZy8/";`);
		expect(doorwayReport.description).toContain("https://5ztzs.angelinnhotels.com/ConvertImagesToWebP.sh");
		expect(doorwayReport.description).toContain("malwarebazaar: malicious");

		const queuedWatches = (await getDb()).select().from(jobs).where(eq(jobs.jobType, "watch_redirector")).all().filter((j) => j.status === "queued");
		expect(queuedWatches.map((j) => j.dedupeKey).sort()).toEqual([watchDedupeKey(MID_URL), watchDedupeKey(DOORWAY_URL)].sort());
		const doorwayWatch = queuedWatches.find((j) => j.dedupeKey === watchDedupeKey(DOORWAY_URL))!;
		expect(doorwayWatch.payload).toMatchObject({ doorway: true, lastPageSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
	});

	test("continues upstream when a lower redirector is already unreachable", async () => {
		const subId = 440000000000000046n;
		const MID_URL = "https://alive-mid-host.com/go";
		const DEAD_URL = "https://dead-loader-host.com/step";
		const DEST_URL = "https://kit-z-host.com/";
		const page = await confirmedThrough(subId, [
			navigationHop(0, MID_URL, { redirectTo: DEAD_URL }),
			navigationHop(1, DEAD_URL, { redirectTo: DEST_URL }),
			navigationHop(2, DEST_URL, { contentCaptured: true }),
		]);
		await enqueueRedirectorWatch(page.reportId, subId, DEST_URL, new Date(CHECKED_AT));

		const outcomes = await reportRedirectors(
			{ reportId: page.reportId, pageUrl: DEST_URL, submissionId: subId, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined },
			{
				loadPopularDomains: async () => new Set(),
				checkRedirector: async (url) => url === DEAD_URL
					? { kind: "unreachable", reason: "ENOTFOUND", urls: [] }
					: { kind: "destination", url: DEST_URL, urls: [MID_URL, DEST_URL] },
				now: () => new Date(CHECKED_AT),
			},
		);
		expect(outcomes.map(({ kind, url }) => ({ kind, url }))).toEqual([
			{ kind: "skipped", url: DEAD_URL },
			{ kind: "reported", url: MID_URL },
		]);
		const queuedWatches = (await getDb()).select().from(jobs).where(eq(jobs.jobType, "watch_redirector")).all().filter((j) => j.status === "queued");
		expect(queuedWatches.map((j) => j.dedupeKey)).toEqual([watchDedupeKey(MID_URL)]);
	});

	test("takes the immediate redirector via redirectorOf and all upstream feeders via chainFeedersOf", async () => {
		const chain = [
			navigationHop(0, "https://onlinesafetyall.com/", { status: 302, redirectTo: "https://wtrck.com/a" }),
			navigationHop(1, "https://wtrck.com/a", { status: 302, redirectTo: "https://ultimateprizesearch.com/" }),
			navigationHop(2, "https://ultimateprizesearch.com/", { redirectTo: "https://miamitrk.com/c" }),
			navigationHop(3, "https://miamitrk.com/c", { status: 302, redirectTo: "https://zatos-kit.com/" }),
			navigationHop(4, "https://zatos-kit.com/", { status: 302, redirectTo: "https://zatos-kit.com/login" }),
			navigationHop(5, "https://zatos-kit.com/login", { contentCaptured: true }),
		];
		const page = await confirmedThrough(440000000000000041n, chain);
		const redirector = await redirectorOf(440000000000000041n, page.pageUrl);
		expect(redirector).toMatchObject({ url: "https://miamitrk.com/c", destinationUrl: "https://zatos-kit.com/login", recorded: { caseId: 440000000000000041n, hops: chain }, reportedInCase: false });
		expect(redirector?.destinationAssessment).toMatchObject({ finding: "phishing", evidenceQuote: "Email or username" });
		const allFeeders = await chainFeedersOf(440000000000000041n, page.pageUrl);
		expect(allFeeders.map((f) => f.url)).toEqual([
			"https://miamitrk.com/c",
			"https://ultimateprizesearch.com/",
			"https://wtrck.com/a",
			"https://onlinesafetyall.com/",
		]);
		expect((await redirectorOf(440000000000000041n, "https://ultimateprizesearch.com/"))?.url).toBe("https://wtrck.com/a");
		expect(await redirectorOf(440000000000000041n, "https://elsewhere.example/")).toBeUndefined();
	});

	test("leaves out a redirector whose own site the case confirmed: it has its own report", async () => {
		const lure = "https://rotator-kit.com/start";
		const hops = [navigationHop(0, lure, { redirectTo: "https://final-kit.com/" }), navigationHop(1, "https://final-kit.com/", { contentCaptured: true })];
		const page = await confirmedThrough(440000000000000051n, hops, { 0: { ...X_PAGE, hopIndex: 0, judgedHopIndex: 0 } });
		const net = offline();
		expect(await reportRedirectors({ reportId: page.reportId, pageUrl: page.pageUrl, submissionId: 440000000000000051n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined }, net.dependencies))
			.toEqual([{ kind: "skipped", role: "redirector", url: lure, reason: "its site is confirmed in the same chain and reported in its own right" }]);
		expect(net.checked).toEqual([]);
	});

	test("the investigation reports the redirector with the page's screenshot before it releases the page's report", async () => {
		const page = await confirmedThrough(440000000000000032n, ROTATOR_HOPS);
		const job = (await getDb()).select().from(jobs).where(eq(jobs.reportId, page.reportId)).all().find(({ jobType }) => jobType === "investigate_report")!;
		const net = offline();
		const deps: Partial<InvestigationDependencies> = {
			reportRedirectors: (params) => reportRedirectors(params, net.dependencies),
			now: () => new Date(CHECKED_AT),
		};
		await runReportInvestigation({ reportId: page.reportId, payload: readInvestigationJobPayload(job.payload), reporter: { reporterCountry: "CH" } }, deps);

		expect((await AbuseRepository.getReport(page.reportId))?.status).toBe("accepted");
		const reports = await reportsOn(440000000000000032n);
		expect(reports).toHaveLength(2);
		const redirector = reports.find(({ id }) => id !== page.reportId)!;
		const input = await AbuseRepository.getReportInput(redirector.id);
		expect(input?.evidenceArtifacts.map(({ mimeType }) => mimeType).sort()).toEqual(["application/json", "image/png"]);
		const events = (await AbuseRepository.listEvents(page.reportId)).filter(({ eventType }) => eventType.startsWith("redirector."));
		expect(events.map(({ eventType, data }) => [eventType, data])).toEqual([["redirector.reported", { submissionId: expect.any(String), role: "redirector", url: ROTATOR, reportId: redirector.id.toString(), created: true }]]);

		// A retried investigation finds the same report.
		await runReportInvestigation({ reportId: page.reportId, payload: readInvestigationJobPayload(job.payload), reporter: {} }, deps);
		expect(await reportsOn(440000000000000032n)).toHaveLength(2);
	});

	test("a redirector of a site group an operator found legitimate is left out, and the page's report is released all the same", async () => {
		const page = await confirmedThrough(440000000000000033n, ROTATOR_HOPS);
		(await getDb()).insert(retractedSiteGroups).values({ siteGroup: siteGroupOf(ROTATOR).key, submissionId: 440000000000000033n, reason: "The rotator is the brand's own link shortener." }).run();
		const job = (await getDb()).select().from(jobs).where(eq(jobs.reportId, page.reportId)).all().find(({ jobType }) => jobType === "investigate_report")!;
		const net = offline();
		await runReportInvestigation({ reportId: page.reportId, payload: readInvestigationJobPayload(job.payload), reporter: {} }, { reportRedirectors: (params) => reportRedirectors(params, net.dependencies), now: () => new Date(CHECKED_AT) });

		expect((await AbuseRepository.getReport(page.reportId))?.status).toBe("accepted");
		expect(await reportsOn(440000000000000033n)).toHaveLength(1);
		expect((await AbuseRepository.listEvents(page.reportId)).filter(({ eventType }) => eventType.startsWith("redirector."))).toMatchObject([
			{ eventType: "redirector.skipped", data: { role: "redirector", url: ROTATOR, reason: "its site group was marked legitimate by an operator" } },
		]);
	});

	test("sibling redirector subdomains across submissions join one open redirector report instead of filing duplicates", async () => {
		const hopsA = [
			navigationHop(0, "https://a.sibling-rotator.cc/go", { redirectTo: "https://dest-alpha.cc/" }),
			navigationHop(1, "https://dest-alpha.cc/", { contentCaptured: true }),
		];
		const hopsB = [
			navigationHop(0, "https://b.sibling-rotator.cc/go", { redirectTo: "https://dest-beta.cc/" }),
			navigationHop(1, "https://dest-beta.cc/", { contentCaptured: true }),
		];
		const firstCase = await confirmedThrough(440000000000000061n, hopsA);
		const secondCase = await confirmedThrough(440000000000000062n, hopsB);

		const out1 = await reportRedirectors(
			{ reportId: firstCase.reportId, pageUrl: firstCase.pageUrl, submissionId: 440000000000000061n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined },
			offline({ kind: "destination", url: "https://dest-alpha.cc/", urls: ["https://a.sibling-rotator.cc/go", "https://dest-alpha.cc/"] }).dependencies,
		);
		const out2 = await reportRedirectors(
			{ reportId: secondCase.reportId, pageUrl: secondCase.pageUrl, submissionId: 440000000000000062n, finding: X_LOGIN, reporter: {}, pageScreenshot: async () => undefined },
			offline({ kind: "destination", url: "https://dest-beta.cc/", urls: ["https://b.sibling-rotator.cc/go", "https://dest-beta.cc/"] }).dependencies,
		);

		expect(out1).toMatchObject([{ kind: "reported", role: "redirector", url: "https://a.sibling-rotator.cc/go", report: { created: true } }]);
		expect(out2).toMatchObject([{ kind: "reported", role: "redirector", url: "https://b.sibling-rotator.cc/go", report: { created: false, joined: { submissionId: 440000000000000061n } } }]);
		expect(out2[0]?.kind === "reported" && out1[0]?.kind === "reported" && out2[0].report.reportId === out1[0].report.reportId).toBeTrue();
		expect(await reportsOn(440000000000000062n)).toHaveLength(1);
	});
});
