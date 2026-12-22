import { describe, expect, test } from "bun:test";
import { websiteReportSubject } from "@/lib/abuse/persistence/reports";
import { and, eq, ne } from "drizzle-orm";

import { getDb } from "../../db";
import { ArtifactsEntity } from "../../db/entities/artifacts";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { submissions } from "../../db/schema";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { campaignMembers, campaigns } from "../../campaign/schema";
import type { AnalyzeWebsiteOptions } from "../../website/analysis/ai";
import type { WebsiteNavigationHop } from "../../website/types";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";
import { abuseReportCases, abuseReports, jobs, type Job } from "../schema";
import { siteChecks } from "../../liveness/schema";
import { sha256Hex } from "../../util/hash";
import {
	addManualRedirectorWatch,
	checkRedirector,
	cleanupUnproductiveWatchSubmissions,
	documentRedirect,
	enqueueFeederWatch,
	enqueueRedirectorWatch,
	ensureRedirectorWatches,
	extractRedirectMechanism,
	listRedirectorWatches,
	REDIRECTOR_WATCH_ACTIVE_FOR_MS,
	REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS,
	REDIRECTOR_WATCH_BROWSER_BACKOFF_MS,
	REDIRECTOR_WATCH_BROWSER_INTERVAL_MS,
	REDIRECTOR_WATCH_FAIR_KEY,
	REDIRECTOR_WATCH_INTERVAL_MS,
	REDIRECTOR_WATCH_MISS_EXPIRY_MS,
	REDIRECTOR_WATCH_TAKEDOWN_DELAY_MS,
	REDIRECTOR_WATCH_TAKEDOWN_RECHECK_MS,
	removeRedirectorWatch,
	triggerRedirectorWatchNow,
	chainDestination,
	redirectorHop,
	upstreamFeederHops,
	wakeRedirectorWatchesForReport,
	type RedirectorCheck,
	type RedirectorWatchState,
	watchRedirector,
} from "./redirector_watch";
import { navigationHop } from "../../website/test_helpers";
import { WebsiteVisitPendingError } from "../../website/visit_queue/queue";
import { runQueuedVisits } from "../../website/visit_queue/test_helpers";

const ROTATOR = "https://openanonymity.chat/x/?ots-cmpgn-refer=TEST_REFERRER";

/** openanonymity.chat/x/ as it answered on 2026-11-11. */
const ROTATOR_PAGE = `<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta http-equiv="refresh" content="0;url=https://assistdeparments-x.com//">
    <script>
        window.location.replace("https://assistdeparments-x.com/");
    </script>
</head>
<body></body>
</html>`;

describe("a page that sends its visitor on by itself", () => {
	test("reads a meta refresh before a script, in either attribute order and quoting", () => {
		expect(documentRedirect(ROTATOR_PAGE, ROTATOR)).toBe("https://assistdeparments-x.com//");
		expect(documentRedirect(`<meta content="5; URL='/next?a=1'" http-equiv="Refresh">`, "https://r.example/x/")).toBe("https://r.example/next?a=1");
		expect(documentRedirect(`<meta http-equiv=refresh content="0.5,url=https://kit.example/">`, "https://r.example/")).toBe("https://kit.example/");
		// A refresh without a target only reloads the page.
		expect(documentRedirect(`<meta http-equiv="refresh" content="30">`, "https://r.example/")).toBeUndefined();
	});

	test("reads a literal location assignment in an inline script", () => {
		const page = (script: string) => `<html><body><script>${script}</script></body></html>`;
		expect(documentRedirect(page(`window.location.replace("https://kit.example/a")`), "https://r.example/")).toBe("https://kit.example/a");
		expect(documentRedirect(page(`location.href = 'https://kit.example/b';`), "https://r.example/")).toBe("https://kit.example/b");
		expect(documentRedirect(page("document.location = `https://kit.example/c`"), "https://r.example/")).toBe("https://kit.example/c");
		expect(documentRedirect(page(`top.location="/relative"`), "https://r.example/x/")).toBe("https://r.example/relative");
		expect(documentRedirect(page(`location.assign( "https://kit.example/d" )`), "https://r.example/")).toBe("https://kit.example/d");
	});

	test("leaves computed targets, other schemes, external scripts and page text to the browser", () => {
		const page = (body: string) => `<html><body>${body}</body></html>`;
		expect(documentRedirect(page(`<script>location.href = atob("aHR0cHM6Ly9raXQuZXhhbXBsZS8=")</script>`), "https://r.example/")).toBeUndefined();
		expect(documentRedirect(page(`<script>location.href = "javascript:alert(1)"</script>`), "https://r.example/")).toBeUndefined();
		expect(documentRedirect(page(`<meta http-equiv="refresh" content="0;url=data:text/html,hi">`), "https://r.example/")).toBeUndefined();
		expect(documentRedirect(page(`<script src="/go.js">location.href = "https://kit.example/"</script>`), "https://r.example/")).toBeUndefined();
		expect(documentRedirect(page(`<p>Set location.href = "https://kit.example/" to continue</p>`), "https://r.example/")).toBeUndefined();
		expect(documentRedirect(page(`<script>var location2 = "https://kit.example/"; const relocation = "https://kit.example/"</script>`), "https://r.example/")).toBeUndefined();
		expect(documentRedirect(page(`<a href="https://kit.example/">Continue</a>`), "https://r.example/")).toBeUndefined();
	});
});

type Answer = { status?: number; location?: string; body?: string; contentType?: string };

/** A web of hosts for the cheap check: which answer each URL gets, and which hosts are not public or do not resolve. */
function web(answers: Record<string, Answer>, unsafeHosts: Record<string, string> = {}) {
	const requested: string[] = [];
	const dependencies = {
		fetch: async (input: string | URL, init?: RequestInit) => {
			const url = input.toString();
			requested.push(url);
			expect(init?.redirect).toBe("manual");
			const answer = answers[url];
			if (!answer) throw new TypeError(`fetch failed: ${url} refused the connection`);
			const headers: Record<string, string> = { "content-type": answer.contentType ?? "text/html; charset=utf-8" };
			if (answer.location) headers.location = answer.location;
			return new Response(answer.body ?? "", { status: answer.status ?? 200, headers });
		},
		assertPublicHost: async (hostname: string) => {
			if (unsafeHosts[hostname]) throw new Error(unsafeHosts[hostname]);
		},
	};
	return { dependencies, requested };
}

describe("the cheap check of a redirector", () => {
	test("follows HTTP redirects, a refresh page and the kit's own redirects to where the visitor ends up", async () => {
		const { dependencies, requested } = web({
			"https://openanonymity.chat/x?ots-cmpgn-refer=TEST_REFERRER": { status: 301, location: "/x/?ots-cmpgn-refer=TEST_REFERRER" },
			[ROTATOR]: { body: ROTATOR_PAGE },
			"https://assistdeparments-x.com//": { status: 302, location: "https://assistdeparments-x.com/" },
			"https://assistdeparments-x.com/": { body: "<title>X. It’s what’s happening / X</title>" },
		});
		const check = await checkRedirector("https://openanonymity.chat/x?ots-cmpgn-refer=TEST_REFERRER", dependencies);
		expect(check).toEqual({
			kind: "destination",
			url: "https://assistdeparments-x.com/",
			urls: ["https://openanonymity.chat/x?ots-cmpgn-refer=TEST_REFERRER", ROTATOR, "https://assistdeparments-x.com//", "https://assistdeparments-x.com/"],
			// The redirector's own page is kept as evidence; the kit's pages are not.
			page: { url: ROTATOR, status: 200, html: ROTATOR_PAGE },
		});
		expect(requested).toEqual(check.urls);
	});

	test("names the destination even when the kit host it leads to is gone or not public", async () => {
		// x-com.email after Railway dropped it: the redirector still pointed there.
		const gone = web({ [ROTATOR]: { body: ROTATOR_PAGE } }, { "assistdeparments-x.com": "queryA ENOTFOUND assistdeparments-x.com" });
		expect(await checkRedirector(ROTATOR, gone.dependencies)).toEqual({
			kind: "destination",
			url: "https://assistdeparments-x.com//",
			urls: [ROTATOR, "https://assistdeparments-x.com//"],
			page: { url: ROTATOR, status: 200, html: ROTATOR_PAGE },
		});
		expect(gone.requested).toEqual([ROTATOR]);

		const errors = web({ [ROTATOR]: { status: 302, location: "https://kit.example/" }, "https://kit.example/": { status: 404 } });
		expect(await checkRedirector(ROTATOR, errors.dependencies)).toMatchObject({ kind: "destination", url: "https://kit.example/" });

		// A redirect into the private network is recorded, never requested.
		const internal = web({ [ROTATOR]: { status: 302, location: "http://10.0.0.5/admin" } }, { "10.0.0.5": "Host resolves to a non-public address." });
		expect(await checkRedirector(ROTATOR, internal.dependencies)).toMatchObject({ kind: "destination", url: "http://10.0.0.5/admin" });
		expect(internal.requested).toEqual([ROTATOR]);
	});

	test("follows a redirect under any HTTP status; without one, a bare error page is unreachable and any other page stays", async () => {
		const redirect500 = web({
			[ROTATOR]: { status: 500, body: ROTATOR_PAGE },
			"https://assistdeparments-x.com//": { status: 200, body: "<title>Kit</title>" },
		});
		expect(await checkRedirector(ROTATOR, redirect500.dependencies)).toEqual({
			kind: "destination",
			url: "https://assistdeparments-x.com//",
			urls: [ROTATOR, "https://assistdeparments-x.com//"],
			page: { url: ROTATOR, status: 500, html: ROTATOR_PAGE },
		});
		const refresh = `<html><head><meta http-equiv="refresh" content="0;url=https://kit.example/"></head><body></body></html>`;
		for (const status of [404, 500]) {
			expect(await checkRedirector(ROTATOR, web({ [ROTATOR]: { status, body: refresh }, "https://kit.example/": { body: "kit" } }).dependencies)).toMatchObject({ kind: "destination", url: "https://kit.example/" });
		}
		// A dead redirector's server page, whatever status it answers with (a soft 200 too), and an empty error answer.
		for (const [status, body] of [[404, "Not Found"], [404, "<html><head><title>404 Not Found</title></head><body><center><h1>404 Not Found</h1></center><hr><center>nginx</center></body></html>"], [200, "<h1>Not Found</h1><p>The requested URL was not found on this server.</p>"], [502, "<html><title>502 Bad Gateway</title><body>502 Bad Gateway</body></html>"], [403, "<h1>403 Forbidden</h1>"], [404, ""], [503, " "]] as const) {
			expect(await checkRedirector(ROTATOR, web({ [ROTATOR]: { status, body } }).dependencies)).toEqual({ kind: "unreachable", reason: `HTTP ${status} at ${ROTATOR}`, urls: [ROTATOR] });
		}
		// An obfuscated cloaker under a 500 is a page of its own: the browser visits it.
		const cloaker = `<html><head><title>Loading</title></head><body><script>eval(atob("bG9jYXRpb24uaHJlZj0naHR0cHM6Ly9raXQuZXhhbXBsZS8nOw=="))</script></body></html>`;
		expect(await checkRedirector(ROTATOR, web({ [ROTATOR]: { status: 500, body: cloaker } }).dependencies)).toEqual({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 500, html: cloaker } });
		// A plain-text or JSON server error is one too; other plain text is no redirect a client can follow.
		for (const [status, body, contentType] of [[404, "404 page not found", "text/plain; charset=utf-8"], [502, "502 Bad Gateway", "text/plain"], [404, "{\"message\":\"Not Found\"}", "application/json"], [500, "", "text/plain"]] as const) {
			expect(await checkRedirector(ROTATOR, web({ [ROTATOR]: { status, body, contentType } }).dependencies)).toEqual({ kind: "unreachable", reason: `HTTP ${status} at ${ROTATOR}`, urls: [ROTATOR] });
		}
		expect(await checkRedirector(ROTATOR, web({ [ROTATOR]: { status: 200, body: "ok", contentType: "text/plain" } }).dependencies)).toEqual({ kind: "stays", urls: [ROTATOR] });
		// An empty 200 is no error answer.
		expect(await checkRedirector(ROTATOR, web({ [ROTATOR]: { status: 200, body: "" } }).dependencies)).toEqual({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 200, html: "" } });
	});

	test("reports a redirector that does not answer or does not resolve", async () => {
		const refused = web({});
		expect(await checkRedirector(ROTATOR, refused.dependencies)).toEqual({ kind: "unreachable", reason: expect.stringContaining("refused the connection"), urls: [ROTATOR] });
		const nxdomain = web({}, { "openanonymity.chat": "queryA ENOTFOUND openanonymity.chat" });
		expect(await checkRedirector(ROTATOR, nxdomain.dependencies)).toMatchObject({ kind: "unreachable", reason: expect.stringContaining("ENOTFOUND") });
		expect(nxdomain.requested).toEqual([]);
		// A same-site redirect that then fails is still the redirector failing.
		const internalHop = web({ [ROTATOR]: { status: 302, location: "https://openanonymity.chat/y/" } });
		expect(await checkRedirector(ROTATOR, internalHop.dependencies)).toMatchObject({ kind: "unreachable", urls: [ROTATOR, "https://openanonymity.chat/y/"] });
	});

	test("says the redirector stays put when its page sends the visitor nowhere a plain client can follow", async () => {
		// A cloaker that computes its target in script, a page that refreshes itself, a non-HTML answer.
		const computed = `<script>location.href = atob("aHR0cHM6Ly9raXQuZXhhbXBsZS8=")</script>`;
		expect(await checkRedirector(ROTATOR, web({ [ROTATOR]: { body: computed } }).dependencies))
			.toEqual({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 200, html: computed } });
		const refresh = `<meta http-equiv="refresh" content="0;url=${ROTATOR}">`;
		const loop = web({ [ROTATOR]: { body: refresh } });
		expect(await checkRedirector(ROTATOR, loop.dependencies)).toEqual({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 200, html: refresh } });
		expect(loop.requested).toEqual([ROTATOR]);
		const binary = web({ [ROTATOR]: { body: `location.href = "https://kit.example/"`, contentType: "application/octet-stream" } });
		expect(await checkRedirector(ROTATOR, binary.dependencies)).toEqual({ kind: "stays", urls: [ROTATOR] });
		const huge = web({ [ROTATOR]: { body: `${" ".repeat(600 * 1024)}<script>location.href = "https://kit.example/"</script>` } });
		expect(await checkRedirector(ROTATOR, huge.dependencies)).toEqual({ kind: "stays", urls: [ROTATOR] });
	});

	test("keeps at most 64 KiB of the redirector's page as evidence, and only of a page it read", async () => {
		const padded = `<meta http-equiv="refresh" content="0;url=https://kit.example/">${"x".repeat(100 * 1024)}`;
		const check = await checkRedirector(ROTATOR, web({ [ROTATOR]: { body: padded }, "https://kit.example/": { body: "kit" } }).dependencies);
		expect(check).toMatchObject({ kind: "destination", url: "https://kit.example/" });
		expect(check.page?.html).toBe(padded.slice(0, 64 * 1024));
		// An HTTP redirect has no page, nor has a bare error page; a page of any status is kept.
		expect((await checkRedirector(ROTATOR, web({ [ROTATOR]: { status: 302, location: "https://kit.example/" }, "https://kit.example/": { body: "kit" } }).dependencies)).page).toBeUndefined();
		expect((await checkRedirector(ROTATOR, web({ [ROTATOR]: { status: 404, body: "gone" } }).dependencies)).page).toBeUndefined();
		expect((await checkRedirector(ROTATOR, web({ [ROTATOR]: { status: 404, body: "<p>Lädt…</p>" } }).dependencies)).page).toEqual({ url: ROTATOR, status: 404, html: "<p>Lädt…</p>" });
	});

	test("stops following a chain of refresh pages after a bounded number", async () => {
		const answers: Record<string, Answer> = {};
		for (let page = 0; page < 20; page++) answers[`https://r.example/${page}`] = { body: `<meta http-equiv="refresh" content="0;url=/${page + 1}">` };
		const chain = web(answers);
		expect(await checkRedirector("https://r.example/0", chain.dependencies)).toMatchObject({ kind: "stays" });
		expect(chain.requested).toHaveLength(6);
	});
});


/** The hops of the email link in case 378201607612928051. */
const EMAIL_LINK_HOPS: WebsiteNavigationHop[] = [
	navigationHop(0, "https://tr.slicksalon.com/t/c/23701074", { status: 302, redirectTo: "https://track.pstmrk.it/3s/openanonymity.chat" }),
	navigationHop(1, "https://track.pstmrk.it/3s/openanonymity.chat", { status: 302, redirectTo: "https://openanonymity.chat/x?ots-cmpgn-refer=TEST_REFERRER" }),
	navigationHop(2, "https://openanonymity.chat/x?ots-cmpgn-refer=TEST_REFERRER", { status: 301, redirectTo: ROTATOR }),
	navigationHop(3, ROTATOR, { redirectTo: "https://x-com.email/" }),
	navigationHop(4, "https://x-com.email/", { contentCaptured: true }),
];

describe("which page of a chain is the redirector", () => {
	test("is the last page before the destination's site that sent the visitor on by itself", () => {
		expect(redirectorHop(EMAIL_LINK_HOPS, "https://x-com.email/")?.url).toBe(ROTATOR);
		// The destination's own redirects are part of the destination.
		expect(redirectorHop([...EMAIL_LINK_HOPS.slice(0, 4), navigationHop(4, "https://x-com.email/", { status: 302, redirectTo: "https://x-com.email/login" }), navigationHop(5, "https://x-com.email/login")], "https://x-com.email/login")?.url).toBe(ROTATOR);
	});

	test("is none when the visitor had to act, or the chain never left the destination", () => {
		expect(redirectorHop([navigationHop(0, "https://landing.example/", { redirectTo: "https://kit.example/", visitorStep: { submitted: [] } }), navigationHop(1, "https://kit.example/")], "https://kit.example/")).toBeUndefined();
		expect(redirectorHop([navigationHop(0, "https://landing.example/", { redirectTo: "https://kit.example/", visitorStep: { submitted: ["email"] } }), navigationHop(1, "https://kit.example/")], "https://kit.example/")).toBeUndefined();
		expect(redirectorHop([navigationHop(0, "https://kit.example/")], "https://kit.example/")).toBeUndefined();
		expect(redirectorHop(EMAIL_LINK_HOPS, "https://elsewhere.example/")).toBeUndefined();
	});
});

describe("where a redirector's case led", () => {
	const away = "https://openanonymity.chat/x/";
	test("is its verdict page when that is on another site", () => {
		expect(chainDestination({ routes: [{ hops: EMAIL_LINK_HOPS, analyzedHopIndex: 4 }] }, ROTATOR)).toBe("https://x-com.email/");
	});
	test("else the first page shown on another site, else where the chain ended", () => {
		const hops = [
			navigationHop(0, away, { redirectTo: "https://decoy-news.com/" }),
			navigationHop(1, "https://decoy-news.com/", { redirectTo: "https://later-site.com/", visitorStep: { submitted: [] } }),
			navigationHop(2, "https://later-site.com/", { contentCaptured: true }),
		];
		// The verdict rests on the redirector's own page: the chain still went on.
		expect(chainDestination({ routes: [{ hops: hops, analyzedHopIndex: 0 }] }, away)).toBe("https://decoy-news.com/");
		expect(chainDestination({ routes: [{ hops: [navigationHop(0, away, { status: 302, redirectTo: "https://gone.com/" }), navigationHop(1, "https://gone.com/", { status: 204 })] }] }, away)).toBe("https://gone.com/");
		expect(chainDestination({ routes: [{ hops: [navigationHop(0, away, { contentCaptured: true })], analyzedHopIndex: 0 }] }, away)).toBeUndefined();
	});
});

const CASE_ID = 430000000000000002n;
const DESTINATION = "https://x-com.email/";

/** A case whose chain went from the email link through the redirector to the page it confirmed and reported; or, `direct`, submitted at that page. */
async function confirmedDestination(options: { direct?: boolean } = {}) {
	const hops = options.direct ? [navigationHop(0, DESTINATION, { contentCaptured: true })] : EMAIL_LINK_HOPS;
	await SubmissionsEntity.create({
		id: CASE_ID,
		kind: "website",
		data: { kind: "website", website: { url: hops[0]!.url, archiveUrl: DESTINATION, routes: [{ hops, analyzedHopIndex: hops.at(-1)!.index }] } },
		dedupeKey: "website-case",
		status: "reported",
	});
	const domain = new URL(DESTINATION).hostname;
	const request = await validateAbuseReportRequest({
		targets: [domain],
		allegationCategory: "phishing",
		description: "Confirmed credential phishing.",
		observedUrls: [{ target: domain, urls: [DESTINATION] }],
	});
	return AbuseRepository.createReport({ request, reporter: { reporterCountry: "CH" }, submissionId: CASE_ID, subject: websiteReportSubject(`https://${domain}/`) });
}

const watchJobs = async () => (await getDb()).select().from(jobs).where(eq(jobs.jobType, "watch_redirector")).all();

describe("starting a redirector watch", () => {
	useTemporaryDatabase();

	test("watches the redirector a confirmed destination was reached through, once", async () => {
		const report = await confirmedDestination();
		const now = new Date("2026-11-11T12:00:00Z");
		await enqueueRedirectorWatch(report.reportId, CASE_ID, DESTINATION, now);
		await enqueueRedirectorWatch(report.reportId, CASE_ID, DESTINATION, now);
		const jobs = await watchJobs();
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({
			reportId: report.reportId,
			status: "queued",
			dedupeKey: `watch-redirector:${ROTATOR}`,
			nextAttemptAt: new Date(now.getTime() + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS),
			payload: { url: ROTATOR, sites: ["x-com.email"], checks: 0, misses: 0, lastNewAt: now.toISOString(), lastBrowserCheckAt: now.toISOString() },
		});
	});

	test("watches nothing for a case submitted directly at its page", async () => {
		const direct = await confirmedDestination({ direct: true });
		await enqueueRedirectorWatch(direct.reportId, CASE_ID, DESTINATION);
		expect(await watchJobs()).toEqual([]);
	});
});

const VISIT_DESTINATION = "https://new-kit.example/";

/**
 * The full analysis of a redirector visit, as the browser would end it: its
 * chain reached a page on another site and reported it, it failed to reach the
 * redirector, or it analyzed the redirector's own page.
 */
/** The browser visit's outcome: where it reached, or the redirector's own page it stayed on (`stays`, its raw body), and the case's status. */
function browser(outcome: { reaches?: string; stays?: { status: number; body: string }; status?: "failed" | "invalid" | "reported" }) {
	const visits: AnalyzeWebsiteOptions[] = [];
	const analyzeWebsite = async (options: AnalyzeWebsiteOptions) => {
		visits.push(options);
		if (outcome.stays) {
			const hops = [navigationHop(0, options.url, { status: outcome.stays.status, contentCaptured: true, bodyCaptured: true })];
			await ArtifactsEntity.saveBuffer({ submissionId: options.submissionId, name: "chain-hop-0.html", kind: "website_hop_body", buffer: Buffer.from(outcome.stays.body) });
			await SubmissionsEntity.update(options.submissionId, { status: outcome.status ?? "invalid", data: { kind: "website", website: { url: options.url, archiveUrl: options.url, routes: [{ hops, analyzedHopIndex: 0 }] } } });
		} else if (outcome.reaches) {
			const navigationHops = [navigationHop(0, options.url, { redirectTo: outcome.reaches }), navigationHop(1, outcome.reaches, { contentCaptured: true })];
			await SubmissionsEntity.update(options.submissionId, { status: outcome.status ?? "reported", data: { kind: "website", website: { url: options.url, archiveUrl: outcome.reaches, routes: [{ hops: navigationHops, analyzedHopIndex: 1 }] } } });
		} else {
			await SubmissionsEntity.update(options.submissionId, { status: outcome.status ?? "invalid" });
		}
		return options.submissionId;
	};
	return { analyzeWebsite, visits };
}

type ObservedDependencies = NonNullable<Parameters<typeof watchRedirector>[1]> & { analyzeWebsite: (options: AnalyzeWebsiteOptions) => Promise<unknown> };

/**
 * One check as the worker runs it: a check that opens a browser visit waits for
 * the visit queue, which runs the visit with this analysis, and then runs again
 * to read the finished case.
 */
async function watch(params: Parameters<typeof watchRedirector>[0], { analyzeWebsite, ...dependencies }: ObservedDependencies) {
	try {
		await watchRedirector(params, dependencies);
	} catch (error) {
		if (!(error instanceof WebsiteVisitPendingError)) throw error;
		await runQueuedVisits(analyzeWebsite);
		await watchRedirector(params, dependencies);
	}
}

async function watchJob(reportId: bigint, state: Partial<RedirectorWatchState> = {}): Promise<Job> {
	return AbuseRepository.enqueueJob({
		jobType: "watch_redirector",
		reportId,
		payload: { url: ROTATOR, sites: ["x-com.email"], checks: 0, misses: 0, lastNewAt: "2026-11-11T12:00:00.000Z", ...state },
		dedupeKey: `watch-redirector:${ROTATOR}`,
	});
}

const DAY = 24 * 60 * 60_000;
const CHECKED_AT = new Date("2026-11-12T12:00:00Z");
const checkFinds = (check: RedirectorCheck) => async () => check;

async function successor(job: Job) {
	const queued = (await watchJobs()).filter((candidate) => candidate.id !== job.id);
	expect(queued.length).toBeLessThanOrEqual(1);
	return queued[0];
}

async function lastEvent(reportId: bigint) {
	const events = (await AbuseRepository.listEvents(reportId)).filter(({ eventType }) => eventType === "redirector_watch.checked");
	return events.at(-1)?.data;
}

describe("a daily redirector check", () => {
	useTemporaryDatabase();

	test("checks cheaply and queues the next 30-minute check while the redirector is active and leads to a known host", async () => {
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId);
		const { analyzeWebsite, visits } = browser({});
		await watch({ job }, { checkRedirector: checkFinds({ kind: "destination", url: "https://x-com.email/", urls: [ROTATOR, "https://x-com.email/"] }), analyzeWebsite, now: () => CHECKED_AT });

		expect(visits).toEqual([]);
		expect(await successor(job)).toMatchObject({
			status: "queued",
			dedupeKey: `watch-redirector:${ROTATOR}`,
			nextAttemptAt: new Date(CHECKED_AT.getTime() + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS),
			payload: { url: ROTATOR, sites: ["x-com.email"], checks: 1, misses: 0, lastNewAt: "2026-11-11T12:00:00.000Z" },
		});
		expect(await lastEvent(report.reportId)).toEqual({ url: ROTATOR, check: { kind: "destination", url: "https://x-com.email/" }, newSites: [], checks: 1 });
	});

	test("visits in the browser as a dated case of its own when the redirector leads somewhere new", async () => {
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId);
		const { analyzeWebsite, visits } = browser({ reaches: "https://assistdeparments-x.com/" });
		await watch({ job }, { checkRedirector: checkFinds({ kind: "destination", url: "https://assistdeparments-x.com/", urls: [] }), analyzeWebsite, now: () => CHECKED_AT });

		expect(visits).toHaveLength(1);
		expect(visits[0]).toMatchObject({ url: ROTATOR, reporterCountry: "CH" });
		expect(visits[0]).not.toHaveProperty("visit");
		const visitCase = await SubmissionsEntity.get(visits[0]!.submissionId);
		expect(visitCase).toMatchObject({ status: "reported", source: `redirector-watch:${report.reportId.toString()}`, dedupeKey: "website-openanonymity.chat#rotation-assistdeparments-x.com" });
		expect(await successor(job)).toMatchObject({ payload: { sites: ["x-com.email", "assistdeparments-x.com"], checks: 1, misses: 0, lastNewAt: CHECKED_AT.toISOString() } });
		expect(await lastEvent(report.reportId)).toEqual({
			url: ROTATOR,
			check: { kind: "destination", url: "https://assistdeparments-x.com/" },
			visit: { submissionId: visits[0]!.submissionId.toString(), status: "reported", destination: "https://assistdeparments-x.com/" },
			newSites: ["assistdeparments-x.com"],
			checks: 1,
		});
	});

	test("records what the browser reached when a cloaker shows the plain client nothing", async () => {
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId, { checks: 3 });
		const { analyzeWebsite } = browser({ reaches: VISIT_DESTINATION });
		await watch({ job }, { checkRedirector: checkFinds({ kind: "stays", urls: [ROTATOR] }), analyzeWebsite, now: () => CHECKED_AT });
		expect(await successor(job)).toMatchObject({ payload: { sites: ["x-com.email", "new-kit.example"], checks: 4, lastNewAt: CHECKED_AT.toISOString() } });
	});

	test("runs a periodic browser check once 7 days have passed since lastBrowserCheckAt even when the plain client sees a known host", async () => {
		const report = await confirmedDestination();
		const sevenDaysAgo = new Date(CHECKED_AT.getTime() - REDIRECTOR_WATCH_BROWSER_INTERVAL_MS).toISOString();
		const job = await watchJob(report.reportId, { checks: 6, lastBrowserCheckAt: sevenDaysAgo });
		const { analyzeWebsite, visits } = browser({ reaches: VISIT_DESTINATION });
		await watch({ job }, { checkRedirector: checkFinds({ kind: "destination", url: "https://x-com.email/", urls: [] }), analyzeWebsite, now: () => CHECKED_AT });
		expect(visits).toHaveLength(1);
		expect(await successor(job)).toMatchObject({ payload: { sites: ["x-com.email", "new-kit.example"], checks: 7, lastBrowserCheckAt: CHECKED_AT.toISOString() } });
	});

	test("counts unreachable checks with firstMissAt and ends the watch after 3 days and at least 3 misses", async () => {
		const report = await confirmedDestination();
		const unreachable = checkFinds({ kind: "unreachable", reason: "queryA ENOTFOUND openanonymity.chat", urls: [] });
		const { analyzeWebsite, visits } = browser({ status: "failed" });
		const firstMissAt = new Date(CHECKED_AT.getTime() - 2 * DAY).toISOString();
		const second = await watchJob(report.reportId, { checks: 4, misses: 1, firstMissAt });
		await watch({ job: second }, { checkRedirector: unreachable, analyzeWebsite, now: () => CHECKED_AT });
		const third = (await successor(second))!;
		expect(third.payload).toMatchObject({ misses: 2, checks: 5, firstMissAt });

		await AbuseRepository.claimNextJob("test", 60_000, { jobTypes: ["watch_redirector"] });
		await watch({ job: third }, { checkRedirector: unreachable, analyzeWebsite, now: () => new Date(CHECKED_AT.getTime() + DAY) });
		expect(visits).toHaveLength(2);
		// The third check reached 3 days since firstMissAt and 3 consecutive misses -> queued no fourth.
		expect((await watchJobs()).map(({ id }) => id).sort()).toEqual([second.id, third.id].sort());
		expect(await lastEvent(report.reportId)).toMatchObject({
			check: { kind: "unreachable" },
			visit: { status: "failed" },
			ended: "nothing reached the redirector for 3 days (3 checks in a row)",
		});
	});

	test("does not count a day on which only the browser reached the redirector", async () => {
		// A cloaker that refuses the server's own address answers the browser's routes.
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId, { misses: 2 });
		const { analyzeWebsite } = browser({ status: "invalid" });
		await watch({ job }, { checkRedirector: checkFinds({ kind: "unreachable", reason: "HTTP 403", urls: [] }), analyzeWebsite, now: () => CHECKED_AT });
		expect(await successor(job)).toMatchObject({ payload: { misses: 0, sites: ["x-com.email"] } });
	});

	test("counts a day on which the browser only got the redirector's bare not-found page", async () => {
		const unreachable = checkFinds({ kind: "unreachable", reason: "HTTP 404", urls: [] });
		const dead = await confirmedDestination();
		const deadJob = await watchJob(dead.reportId, { misses: 1 });
		const nginx = "<html><head><title>404 Not Found</title></head><body><center><h1>404 Not Found</h1></center><hr><center>nginx</center></body></html>";
		await watch({ job: deadJob }, { checkRedirector: unreachable, ...browser({ stays: { status: 404, body: nginx } }), now: () => CHECKED_AT });
		expect(await successor(deadJob)).toMatchObject({ payload: { misses: 2 } });
		expect(await lastEvent(dead.reportId)).toMatchObject({ visit: { bareError: "not_found" } });
	});

	test("does not count a day on which the browser got the redirector's own page, under any status", async () => {
		const unreachable = checkFinds({ kind: "unreachable", reason: "HTTP 404", urls: [] });
		const alive = await confirmedDestination();
		const aliveJob = await watchJob(alive.reportId, { misses: 1 });
		const cloaker = "<html><head><title>Loading</title></head><body><script>eval(atob('bG9jYXRpb24uaHJlZj0nLyc='))</script>Loading…</body></html>";
		await watch({ job: aliveJob }, { checkRedirector: unreachable, ...browser({ stays: { status: 404, body: cloaker } }), now: () => CHECKED_AT });
		expect(await successor(aliveJob)).toMatchObject({ payload: { misses: 0 } });
	});

	test("ends a watch whose redirector led nowhere new for thirty days", async () => {
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId, { checks: 29, lastNewAt: new Date(CHECKED_AT.getTime() - 30 * DAY).toISOString() });
		const { analyzeWebsite } = browser({});
		await watch({ job }, { checkRedirector: checkFinds({ kind: "destination", url: "https://x-com.email/", urls: [] }), analyzeWebsite, now: () => CHECKED_AT });
		expect(await successor(job)).toBeUndefined();
		expect(await lastEvent(report.reportId)).toMatchObject({ ended: "the redirector led nowhere new in 30 days" });
	});

	test("a retried check reads the case its first attempt opened instead of visiting again", async () => {
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId);
		const { analyzeWebsite, visits } = browser({ reaches: "https://assistdeparments-x.com/" });
		const check = checkFinds({ kind: "destination", url: "https://assistdeparments-x.com/", urls: [] });
		await watch({ job }, { checkRedirector: check, analyzeWebsite, now: () => CHECKED_AT });
		await (await getDb()).delete(jobs).where(and(eq(jobs.jobType, "watch_redirector"), eq(jobs.status, "queued"), ne(jobs.id, job.id))).run();
		await watch({ job: { ...job, status: "running" } }, { checkRedirector: check, analyzeWebsite, now: () => CHECKED_AT });
		expect(visits).toHaveLength(1);
		expect(await lastEvent(report.reportId)).toMatchObject({ visit: { status: "reported", destination: "https://assistdeparments-x.com/" } });
		const visitCases = (await getDb()).select().from(submissions).where(eq(submissions.dedupeKey, "website-openanonymity.chat#rotation-assistdeparments-x.com")).all();
		expect(visitCases).toHaveLength(1);
	});

	test("a new host that sends the plain client on to a decoy the watch already knows is still a rotation, named by the new host", async () => {
		// Production 2026-12-17: cleaner.s.gy/pro → cleanmymacos.net, which sends plain clients on to the real nektony.com download.
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId, { sites: ["x-com.email", "download.nektony.com"] });
		const { analyzeWebsite, visits } = browser({ reaches: "https://cleanmymacos.net/" });
		const chain = [ROTATOR, "https://cleanmymacos.net/", "https://nektony.com/mac-cleaner-pro", "https://download.nektony.com/mac-cleaner-pro.dmg"];
		await watch({ job }, { checkRedirector: checkFinds({ kind: "destination", url: chain.at(-1)!, urls: chain }), analyzeWebsite, now: () => CHECKED_AT });
		expect(visits).toHaveLength(1);
		expect(await SubmissionsEntity.get(visits[0]!.submissionId)).toMatchObject({ dedupeKey: "website-openanonymity.chat#rotation-cleanmymacos.net", status: "reported" });
		expect(await successor(job)).toMatchObject({ payload: { sites: ["x-com.email", "download.nektony.com", "cleanmymacos.net", "nektony.com"] } });
		// The next check through the same chain knows every site of it and stays cheap.
		const next = (await successor(job))!;
		await watch({ job: next }, { checkRedirector: checkFinds({ kind: "destination", url: chain.at(-1)!, urls: chain }), analyzeWebsite, now: () => new Date(CHECKED_AT.getTime() + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS) });
		expect(visits).toHaveLength(1);
	});

	test("a new host a reporter's submission of the redirector already opened a case for is read, not visited again, and kept whatever it found", async () => {
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId);
		const reporterCase = await SubmissionsEntity.create({
			kind: "website",
			data: { kind: "website", website: { url: ROTATOR } },
			dedupeKey: "website-openanonymity.chat#rotation-assistdeparments-x.com",
			status: "invalid",
			source: ROTATOR,
		});
		const { analyzeWebsite, visits } = browser({ reaches: "https://assistdeparments-x.com/" });
		await watch({ job }, { checkRedirector: checkFinds({ kind: "destination", url: "https://assistdeparments-x.com/", urls: [] }), analyzeWebsite, now: () => CHECKED_AT });
		expect(visits).toEqual([]);
		expect(await lastEvent(report.reportId)).toMatchObject({ visit: { submissionId: reporterCase.toString(), status: "invalid" }, newSites: ["assistdeparments-x.com"] });
		expect((await SubmissionsEntity.get(reporterCase))?.status).toBe("invalid");
		expect(await cleanupUnproductiveWatchSubmissions()).toBe(0);
		expect(await SubmissionsEntity.get(reporterCase)).toBeDefined();
	});

	test("a report for a host the watch found adds no second watch", async () => {
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId);
		await AbuseRepository.claimNextJob("test", 60_000, { jobTypes: ["watch_redirector"] });
		// The destination reported while the watch runs, then once its next check is queued.
		await enqueueRedirectorWatch(report.reportId, CASE_ID, DESTINATION);
		const { analyzeWebsite } = browser({ reaches: "https://assistdeparments-x.com/" });
		await watch({ job }, { checkRedirector: checkFinds({ kind: "destination", url: "https://assistdeparments-x.com/", urls: [] }), analyzeWebsite, now: () => CHECKED_AT });
		await enqueueRedirectorWatch(report.reportId, CASE_ID, DESTINATION);
		expect((await watchJobs()).map(({ status }) => status).sort()).toEqual(["queued", "running"]);
	});

	test("refuses a job without a valid state", async () => {
		const report = await confirmedDestination();
		const job = await AbuseRepository.enqueueJob({ jobType: "watch_redirector", reportId: report.reportId, payload: { url: ROTATOR, sites: [] } });
		await expect(watchRedirector({ job }, { checkRedirector: async () => { throw new Error("must not check"); } })).rejects.toThrow("invalid state");
	});

	test("parses window.open(_self) and variable-assigned location redirects, and extracts redirect mechanisms", () => {
		expect(documentRedirect(`<script>window.open("https://macstorehub.download/?m=182&tok=1", "_self");</script>`, "https://getmacapps.org/"))
			.toBe("https://macstorehub.download/?m=182&tok=1");
		expect(documentRedirect(`<script>window.open("https://popup.example/", "_blank");</script>`, "https://doorway.example/"))
			.toBeUndefined();
		expect(documentRedirect(`<script>const finalRedirectURL = 'https://macos-app.org/'; window.location.href = finalRedirectURL;</script>`, "https://macstorehub.download/"))
			.toBe("https://macos-app.org/");

		const doorwayHtml = `<html><head><script>/* wp-emoji */</script></head><body><script>var _a = "aHR0cHM6Ly9nZXRtYWNhcHBzLm9yZy8/"; function goNow(){ window.open('', '_blank').location.href = atob(_a); }</script></body></html>`;
		expect(extractRedirectMechanism(doorwayHtml, "https://getmacapps.org/")).toContain("function goNow()");
	});

	test("upstreamFeederHops walks multi-hop redirector and doorway chains backwards from destination", () => {
		const hops = [
			navigationHop(0, "https://macfilemegaz.com/", { redirectTo: "https://getmacapps.org/?z=182", visitorStep: { submitted: [] } }),
			navigationHop(1, "https://getmacapps.org/?z=182", { redirectTo: "https://macstorehub.download/?m=182" }),
			navigationHop(2, "https://macstorehub.download/?m=182", { redirectTo: "https://macorax.com/" }),
			navigationHop(3, "https://macorax.com/", { contentCaptured: true }),
		];
		expect(upstreamFeederHops(hops, "https://macorax.com/").map(({ hop, role }) => [hop.url, role])).toEqual([
			["https://macstorehub.download/?m=182", "redirector"],
			["https://getmacapps.org/?z=182", "redirector"],
			["https://macfilemegaz.com/", "doorway"],
		]);
	});

	test("doorway watch skips unchanged HTML on normal ticks, visits on HTML change or takedown wake, and schedules one +6h follow-up", async () => {
		const report = await confirmedDestination();
		const doorwayUrl = "https://macfilemegaz.com/";
		const htmlV1 = "<html><body>FileHub v1</body></html>";
		const htmlV2 = "<html><body>FileHub v2 (new link)</body></html>";
		await enqueueFeederWatch({
			reportId: report.reportId,
			url: doorwayUrl,
			destinationUrl: DESTINATION,
			doorway: true,
			pageSha256: sha256Hex(htmlV1),
			now: new Date(CHECKED_AT.getTime() - REDIRECTOR_WATCH_INTERVAL_MS),
		});

		// Day 1: doorway HTML unchanged -> skips expensive browser visit.
		const [job1] = await watchJobs();
		const { analyzeWebsite, visits } = browser({ reaches: DESTINATION });
		await watch({ job: job1! }, { checkRedirector: checkFinds({ kind: "stays", urls: [doorwayUrl], page: { url: doorwayUrl, status: 200, html: htmlV1 } }), analyzeWebsite, now: () => CHECKED_AT });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, job1!.id)).run();
		expect(visits).toHaveLength(0);

		// Destination taken down -> wakeRedirectorWatchesForReport adds forceBrowser + takedownRecheck without delaying an active watch already due sooner than +1h.
		const takedownAt = new Date(CHECKED_AT.getTime() + 60_000);
		expect(await wakeRedirectorWatchesForReport(report.reportId, takedownAt)).toBe(1);
		const woken = (await successor(job1!))!;
		expect(woken.nextAttemptAt).toEqual(new Date(CHECKED_AT.getTime() + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS));
		expect(woken.payload).toMatchObject({ forceBrowser: true, takedownRecheck: true });

		// Woken tick runs browser visit even though HTML is still htmlV1; sees no new site yet -> schedules +6h follow-up.
		const nextQueued = async (afterId: bigint) => (await watchJobs()).filter((j) => j.status === "queued" && j.id !== afterId);
		const wokenAt = woken.nextAttemptAt;
		await watch({ job: woken }, { checkRedirector: checkFinds({ kind: "stays", urls: [doorwayUrl], page: { url: doorwayUrl, status: 200, html: htmlV1 } }), analyzeWebsite, now: () => wokenAt });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, woken.id)).run();
		expect(visits).toHaveLength(1);
		const [followUp] = await nextQueued(woken.id);
		expect(followUp).toBeDefined();
		expect(followUp!.nextAttemptAt).toEqual(new Date(wokenAt.getTime() + REDIRECTOR_WATCH_TAKEDOWN_RECHECK_MS));
		expect(followUp!.payload).toMatchObject({ forceBrowser: true });
		expect((followUp!.payload as RedirectorWatchState).takedownRecheck).toBeUndefined();

		// The woken tick only reached the already-known destination and owned no report -> discarded.
		expect(await SubmissionsEntity.get(visits[0]!.submissionId)).toBeUndefined();

		// Follow-up tick sees changed HTML (htmlV2) and rotated host -> records new host and resumes 30-min active cadence.
		const rotatedBrowser = browser({ reaches: "https://macos-app.org/" });
		const followUpAt = followUp!.nextAttemptAt;
		await watch({ job: followUp! }, { checkRedirector: checkFinds({ kind: "stays", urls: [doorwayUrl], page: { url: doorwayUrl, status: 200, html: htmlV2 } }), analyzeWebsite: rotatedBrowser.analyzeWebsite, now: () => followUpAt });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, followUp!.id)).run();
		expect(rotatedBrowser.visits).toHaveLength(1);
		// Confirmed rotation to a new site is kept as a public follow-up submission.
		expect(await SubmissionsEntity.get(rotatedBrowser.visits[0]!.submissionId)).toMatchObject({ status: "reported" });
		const [nextActive] = await nextQueued(followUp!.id);
		expect(nextActive).toBeDefined();
		expect(nextActive!.nextAttemptAt).toEqual(new Date(followUpAt.getTime() + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS));
		expect(nextActive!.payload).toMatchObject({ sites: ["x-com.email", "macos-app.org"], lastPageSha256: sha256Hex(htmlV2) });
	});

	test("discards failed, invalid, and same-destination watch probe submissions while keeping owned reports and rotations", async () => {
		const report = await confirmedDestination();
		const unreachable = checkFinds({ kind: "unreachable", reason: "ERR_TUNNEL_CONNECTION_FAILED", urls: [] });

		// Failed probe: deleted after recording the check event.
		const failedJob = await watchJob(report.reportId);
		const failedBrowser = browser({ status: "failed" });
		await watch({ job: failedJob }, { checkRedirector: unreachable, analyzeWebsite: failedBrowser.analyzeWebsite, now: () => CHECKED_AT });
		expect(await SubmissionsEntity.get(failedBrowser.visits[0]!.submissionId)).toBeUndefined();
		expect(await lastEvent(report.reportId)).toMatchObject({ visit: { submissionId: failedBrowser.visits[0]!.submissionId.toString(), status: "failed" } });

		// Same-destination probe that joined the existing report without owning a report: deleted with its queued follow-up jobs.
		const sameJob = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			reportId: report.reportId,
			payload: {
				url: ROTATOR,
				sites: ["x-com.email"],
				checks: 6,
				misses: 0,
				lastNewAt: "2026-11-11T12:00:00.000Z",
				lastBrowserCheckAt: new Date(CHECKED_AT.getTime() - REDIRECTOR_WATCH_BROWSER_INTERVAL_MS).toISOString(),
			},
		});
		const sameVisits: AnalyzeWebsiteOptions[] = [];
		await watch(
			{ job: sameJob },
			{
				checkRedirector: checkFinds({ kind: "destination", url: DESTINATION, urls: [] }),
				analyzeWebsite: async (options) => {
					sameVisits.push(options);
					const navigationHops = [navigationHop(0, options.url, { redirectTo: DESTINATION }), navigationHop(1, DESTINATION, { contentCaptured: true })];
					await SubmissionsEntity.update(options.submissionId, { status: "reported", data: { kind: "website", website: { url: options.url, archiveUrl: DESTINATION, routes: [{ hops: navigationHops, analyzedHopIndex: 1 }] } } });
					(await getDb()).insert(abuseReportCases).values({ id: 901n, reportId: report.reportId, submissionId: options.submissionId }).run();
					await AbuseRepository.enqueueJob({ jobType: "link_campaign", reportId: report.reportId, payload: { submissionId: options.submissionId.toString() } });
					return options.submissionId;
				},
				now: () => CHECKED_AT,
			},
		);
		const sameId = sameVisits[0]!.submissionId;
		expect(await SubmissionsEntity.get(sameId)).toBeUndefined();
		expect((await getDb()).select().from(abuseReportCases).where(eq(abuseReportCases.submissionId, sameId)).all()).toEqual([]);
		expect((await getDb()).select().from(jobs).where(eq(jobs.jobType, "link_campaign")).all()).toEqual([]);

		// Probe that owns an abuse report of its own is NEVER deleted even if it did not rotate to a new destination.
		const ownedJob = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			reportId: report.reportId,
			payload: { url: ROTATOR, sites: ["x-com.email"], checks: 6, misses: 0, lastNewAt: "2026-11-11T12:00:00.000Z" },
		});
		const ownedVisits: AnalyzeWebsiteOptions[] = [];
		await watch(
			{ job: ownedJob },
			{
				checkRedirector: checkFinds({ kind: "stays", urls: [ROTATOR] }),
				analyzeWebsite: async (options) => {
					ownedVisits.push(options);
					await SubmissionsEntity.update(options.submissionId, { status: "reported" });
					const req = await validateAbuseReportRequest({
						targets: ["openanonymity.chat"],
						allegationCategory: "phishing",
						description: "Redirector own report.",
						observedUrls: [{ target: "openanonymity.chat", urls: [ROTATOR] }],
					});
					await AbuseRepository.createReport({ request: req, reporter: { reporterCountry: "CH" }, submissionId: options.submissionId, subject: websiteReportSubject(ROTATOR) });
					return options.submissionId;
				},
				now: () => CHECKED_AT,
			},
		);
		expect(await SubmissionsEntity.get(ownedVisits[0]!.submissionId)).toMatchObject({ status: "reported" });
	});

	test("waits when a failed watch visit still has an automatic retry scheduled", async () => {
		const report = await confirmedDestination();
		const job = await watchJob(report.reportId);
		const retrying = browser({ status: "failed" });
		await expect(
			watchRedirector({ job }, { checkRedirector: checkFinds({ kind: "unreachable", reason: "down", urls: [] }), now: () => CHECKED_AT }),
		).rejects.toBeInstanceOf(WebsiteVisitPendingError);
		await runQueuedVisits(async (options) => {
			await retrying.analyzeWebsite(options);
			await SubmissionsEntity.update(options.submissionId, {
				status: "failed",
				data: { kind: "website", website: { url: options.url, autoRetry: { attempts: 1, nextAttemptAt: "2026-11-12T12:10:00.000Z", reason: "browser outage" } } },
			});
		});
		// Still waiting on autoRetry: does not fail the watch or delete the submission yet.
		await expect(
			watchRedirector({ job }, { checkRedirector: checkFinds({ kind: "unreachable", reason: "down", urls: [] }), now: () => CHECKED_AT }),
		).rejects.toBeInstanceOf(WebsiteVisitPendingError);
		expect(await SubmissionsEntity.get(retrying.visits[0]!.submissionId)).toBeDefined();
	});

	test("cleanupUnproductiveWatchSubmissions removes historical failed, invalid, and same-site watch rows safely", async () => {
		const report = await confirmedDestination();
		const source = `redirector-watch:${report.reportId.toString()}`;
		const activeJob = await watchJob(report.reportId);
		const completedJob = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			reportId: report.reportId,
			payload: { url: ROTATOR, sites: ["x-com.email"], checks: 1, misses: 0, lastNewAt: "2026-11-11T12:00:00.000Z" },
		});
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, completedJob.id)).run();

		const mkWatch = async (id: bigint, status: "queued" | "running" | "failed" | "invalid" | "reported" | "retracted", opts: { jobId?: bigint; dest?: string; autoRetry?: boolean; sourceOverride?: string } = {}) => {
			const hops = opts.dest
				? [navigationHop(0, ROTATOR, { redirectTo: opts.dest }), navigationHop(1, opts.dest, { contentCaptured: true })]
				: undefined;
			await SubmissionsEntity.create({
				id,
				kind: "website",
				source: opts.sourceOverride ?? source,
				dedupeKey: `website-openanonymity.chat#watch-${(opts.jobId ?? completedJob.id).toString()}-${id.toString()}`,
				status,
				data: {
					kind: "website",
					website: {
						url: ROTATOR,
						...(hops ? { archiveUrl: opts.dest, routes: [{ hops, analyzedHopIndex: 1 }] } : {}),
						...(opts.autoRetry ? { autoRetry: { attempts: 1, nextAttemptAt: "2026-11-12T12:10:00.000Z", reason: "outage" } } : {}),
					},
				},
			});
			// Use exact `#watch-<jobId>` suffix for the active-job guard check.
			if (opts.jobId !== undefined) {
				await SubmissionsEntity.update(id, { dedupeKey: `website-openanonymity.chat#watch-${opts.jobId.toString()}` });
			}
		};

		// Should be REMOVED:
		await mkWatch(501n, "failed");
		await mkWatch(502n, "invalid");
		await mkWatch(503n, "reported", { dest: DESTINATION }); // same known destination, joined only (no owned report)

		// Should be KEPT:
		await mkWatch(601n, "queued");
		await mkWatch(602n, "running");
		await mkWatch(603n, "failed", { autoRetry: true });
		await mkWatch(604n, "failed", { jobId: activeJob.id }); // watch job still active
		await mkWatch(605n, "retracted");
		await mkWatch(606n, "reported", { dest: "https://rotated-kit.example/" }); // confirmed rotation to new site
		await mkWatch(607n, "failed", { sourceOverride: ROTATOR }); // normal non-watch submission
		await mkWatch(608n, "reported", { dest: DESTINATION }); // owns an abuse_reports row
		const ownReq = await validateAbuseReportRequest({
			targets: ["other-owned.com"],
			allegationCategory: "phishing",
			description: "Owned report.",
			observedUrls: [{ target: "other-owned.com", urls: ["https://other-owned.com/"] }],
		});
		await AbuseRepository.createReport({ request: ownReq, reporter: { reporterCountry: "CH" }, submissionId: 608n, subject: websiteReportSubject("https://other-owned.com/") });

		expect(await cleanupUnproductiveWatchSubmissions()).toBe(3);
		expect(await cleanupUnproductiveWatchSubmissions()).toBe(0);

		for (const gone of [501n, 502n, 503n]) expect(await SubmissionsEntity.get(gone)).toBeUndefined();
		for (const kept of [601n, 602n, 603n, 604n, 605n, 606n, 607n, 608n]) expect(await SubmissionsEntity.get(kept)).toBeDefined();
	});

	test("manual standalone watches run without a reportId, persist metadata, and never auto-expire", async () => {
		const added = await addManualRedirectorWatch({
			url: "https://notchy.s.gy/dev",
			note: "twitter ad rotator",
			intervalHours: 12,
			now: new Date("2026-11-11T12:00:00.000Z"),
		});
		expect(added.created).toBe(true);
		const listed = await listRedirectorWatches();
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({
			url: "https://notchy.s.gy/dev",
			manual: true,
			reportId: null,
			note: "twitter ad rotator",
			intervalHours: 12,
			intervalMinutes: 720,
			sites: [],
		});

		const job = (await getDb()).select().from(jobs).where(eq(jobs.id, BigInt(added.id))).get()!;
		// Run after 40 days of quiet + 3 misses: manual watch must stay alive and re-queue with 12h interval.
		const farFuture = new Date("2026-12-25T12:00:00.000Z");
		await watch(
			{ job: { ...job, payload: { ...(job.payload as Record<string, unknown>), misses: 3 } } },
			{
				checkRedirector: checkFinds({ kind: "unreachable", reason: "timeout", urls: [] }),
				analyzeWebsite: browser({ status: "failed" }).analyzeWebsite,
				now: () => farFuture,
			},
		);
		// Worker marks the finished job completed after watchRedirector succeeds.
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, job.id)).run();
		const after = await listRedirectorWatches();
		expect(after).toHaveLength(1);
		expect(after[0]).toMatchObject({
			status: "queued",
			manual: true,
			checks: 1,
			misses: 4,
			intervalHours: 12,
			lastCheckedAt: farFuture.toISOString(),
		});
		expect(after[0]!.nextAttemptAt).toBe(new Date(farFuture.getTime() + 12 * 60 * 60_000).toISOString());

		// Trigger now + remove
		const triggered = await triggerRedirectorWatchNow(BigInt(after[0]!.id), farFuture);
		expect(triggered.id).toBe(after[0]!.id);
		expect(await removeRedirectorWatch(BigInt(after[0]!.id))).toBe(true);
		expect(await listRedirectorWatches()).toHaveLength(0);
	});

	test("ensureRedirectorWatches recovers watches that failed on a 24h visit-wait timeout", async () => {
		const report = await confirmedDestination();
		const failedJob = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			reportId: report.reportId,
			payload: { url: ROTATOR, sites: ["x-com.email"], checks: 2, misses: 0, lastNewAt: "2026-11-11T12:00:00.000Z" },
			dedupeKey: `watch-redirector:${ROTATOR}`,
		});
		(await getDb())
			.update(jobs)
			.set({ status: "failed", lastError: "The visit of case 123 has not finished yet. The website visit it needs was still not done after 24 h." })
			.where(eq(jobs.id, failedJob.id))
			.run();

		expect(await ensureRedirectorWatches(new Date("2026-11-12T12:00:00.000Z"))).toBe(1);
		// Second pass is idempotent because an active watch now exists.
		expect(await ensureRedirectorWatches(new Date("2026-11-12T12:05:00.000Z"))).toBe(0);
		const watches = await listRedirectorWatches();
		expect(watches).toHaveLength(1);
		expect(watches[0]).toMatchObject({ status: "queued", url: ROTATOR, checks: 2 });
	});

	test("steps back to 24h once quiet for 14 days without campaign activity, and uses 30m when campaign has a recent confirmed member", async () => {
		const report = await confirmedDestination();
		const quietSince = new Date(CHECKED_AT.getTime() - REDIRECTOR_WATCH_ACTIVE_FOR_MS).toISOString();
		const knownCheck = checkFinds({ kind: "destination", url: DESTINATION, urls: [ROTATOR, DESTINATION] });

		// 1) Quiet redirector (14 days since lastNewAt) with no campaign -> 24h cadence.
		const quietJob = await watchJob(report.reportId, { lastNewAt: quietSince, lastBrowserCheckAt: CHECKED_AT.toISOString() });
		await watch({ job: quietJob }, { checkRedirector: knownCheck, analyzeWebsite: browser({}).analyzeWebsite, now: () => CHECKED_AT });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, quietJob.id)).run();
		const afterQuiet = (await successor(quietJob))!;
		expect(afterQuiet.nextAttemptAt).toEqual(new Date(CHECKED_AT.getTime() + REDIRECTOR_WATCH_INTERVAL_MS));
		expect(await listRedirectorWatches(CHECKED_AT)).toMatchObject([{ id: afterQuiet.id.toString(), intervalHours: 24, intervalMinutes: 1440 }]);

		// 2) Join a campaign whose other confirmed member joined 2 days ago -> 30-min active cadence.
		const db = await getDb();
		const campaignId = 700001n;
		const siblingCaseId = 430000000000000009n;
		await SubmissionsEntity.create({
			id: siblingCaseId,
			kind: "website",
			data: { kind: "website", website: { url: "https://notchy.fit/" } },
			dedupeKey: "website-notchy-fit",
			status: "reported",
		});
		const siblingReq = await validateAbuseReportRequest({
			targets: ["notchy.fit"],
			allegationCategory: "phishing",
			description: "Sibling phishing site.",
			observedUrls: [{ target: "notchy.fit", urls: ["https://notchy.fit/"] }],
		});
		const siblingReport = await AbuseRepository.createReport({
			request: siblingReq,
			reporter: { reporterCountry: "CH" },
			submissionId: siblingCaseId,
			subject: websiteReportSubject("https://notchy.fit/"),
		});
		db.insert(campaigns).values({ id: campaignId, createdAt: new Date(quietSince), updatedAt: CHECKED_AT }).run();
		db.insert(campaignMembers).values([
			{ submissionId: CASE_ID, reportId: report.reportId, campaignId, joinedAt: new Date(quietSince) },
			{ submissionId: siblingCaseId, reportId: siblingReport.reportId, campaignId, joinedAt: new Date(CHECKED_AT.getTime() - 2 * DAY) },
		]).run();

		expect(await listRedirectorWatches(CHECKED_AT)).toMatchObject([{ id: afterQuiet.id.toString(), intervalHours: 0.5, intervalMinutes: 30 }]);
		await watch({ job: afterQuiet }, { checkRedirector: knownCheck, analyzeWebsite: browser({}).analyzeWebsite, now: () => CHECKED_AT });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, afterQuiet.id)).run();
		const afterActiveCampaign = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(afterActiveCampaign.nextAttemptAt).toEqual(new Date(CHECKED_AT.getTime() + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS));

		// 3) If the recent sibling report is canceled (not confirmed), cadence steps back to 24h.
		db.update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, siblingReport.reportId)).run();
		expect(await listRedirectorWatches(CHECKED_AT)).toMatchObject([{ id: afterActiveCampaign.id.toString(), intervalHours: 24, intervalMinutes: 1440 }]);
		await watch({ job: afterActiveCampaign }, { checkRedirector: knownCheck, analyzeWebsite: browser({}).analyzeWebsite, now: () => CHECKED_AT });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, afterActiveCampaign.id)).run();
		const afterCanceled = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(afterCanceled.nextAttemptAt).toEqual(new Date(CHECKED_AT.getTime() + REDIRECTOR_WATCH_INTERVAL_MS));
	});

	test("protects 30-min polling from premature miss expiry before 3 days and resets firstMissAt on answer", async () => {
		const report = await confirmedDestination();
		const unreachable = checkFinds({ kind: "unreachable", reason: "ENOTFOUND", urls: [] });
		const known = checkFinds({ kind: "destination", url: DESTINATION, urls: [ROTATOR, DESTINATION] });
		const t0 = CHECKED_AT.getTime();

		let current = await watchJob(report.reportId, { lastNewAt: CHECKED_AT.toISOString(), lastBrowserCheckAt: CHECKED_AT.toISOString() });
		// 4 consecutive misses across 90 minutes (0m, 30m, 60m, 90m) must NOT kill the watch.
		for (let i = 0; i < 4; i++) {
			const at = new Date(t0 + i * REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS);
			await watch({ job: current }, { checkRedirector: unreachable, analyzeWebsite: browser({ status: "failed" }).analyzeWebsite, now: () => at });
			(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
			const next = (await watchJobs()).find((j) => j.status === "queued");
			expect(next).toBeDefined();
			expect(next!.payload).toMatchObject({ misses: i + 1, firstMissAt: new Date(t0).toISOString() });
			current = next!;
		}

		// Just shy of 3 days: still alive.
		const almostThreeDays = new Date(t0 + REDIRECTOR_WATCH_MISS_EXPIRY_MS - 60_000);
		await watch({ job: current }, { checkRedirector: unreachable, analyzeWebsite: browser({ status: "failed" }).analyzeWebsite, now: () => almostThreeDays });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		const stillAlive = (await watchJobs()).find((j) => j.status === "queued");
		expect(stillAlive).toBeDefined();
		expect(stillAlive!.payload).toMatchObject({ misses: 5, firstMissAt: new Date(t0).toISOString() });

		// An answered check resets misses to 0 and clears firstMissAt.
		await watch({ job: stillAlive! }, { checkRedirector: known, analyzeWebsite: browser({}).analyzeWebsite, now: () => new Date(t0 + REDIRECTOR_WATCH_MISS_EXPIRY_MS) });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, stillAlive!.id)).run();
		const recovered = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(recovered.payload).toMatchObject({ misses: 0 });
		expect((recovered.payload as RedirectorWatchState).firstMissAt).toBeUndefined();

		// Now miss again and reach 3 days with >= 3 misses -> watch ends.
		const t1 = t0 + 4 * DAY;
		let failing = recovered;
		for (const offsetMs of [0, REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS, REDIRECTOR_WATCH_MISS_EXPIRY_MS]) {
			await watch({ job: failing }, { checkRedirector: unreachable, analyzeWebsite: browser({ status: "failed" }).analyzeWebsite, now: () => new Date(t1 + offsetMs) });
			(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, failing.id)).run();
			const next = (await watchJobs()).find((j) => j.status === "queued");
			if (offsetMs < REDIRECTOR_WATCH_MISS_EXPIRY_MS) {
				expect(next).toBeDefined();
				failing = next!;
			} else {
				expect(next).toBeUndefined();
			}
		}
		expect(await lastEvent(report.reportId)).toMatchObject({
			ended: "nothing reached the redirector for 3 days (3 checks in a row)",
		});
	});

	test("throttles periodic browser checks to 7 days under 30-min polling and defaults gracefully for legacy payloads", async () => {
		const report = await confirmedDestination();
		const known = checkFinds({ kind: "destination", url: DESTINATION, urls: [ROTATOR, DESTINATION] });
		const { analyzeWebsite, visits } = browser({ reaches: DESTINATION });
		const t0 = CHECKED_AT.getTime();

		// Legacy payload without lastBrowserCheckAt falls back to lastNewAt (CHECKED_AT):
		// 8 checks over 4 hours (past the old checks % 7 === 0 threshold) must trigger 0 browser visits.
		let current = await watchJob(report.reportId, { lastNewAt: new Date(t0).toISOString() });
		for (let i = 1; i <= 8; i++) {
			const at = new Date(t0 + i * REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS);
			await watch({ job: current }, { checkRedirector: known, analyzeWebsite, now: () => at });
			(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
			current = (await watchJobs()).find((j) => j.status === "queued")!;
		}
		expect(visits).toHaveLength(0);

		// At +7 days since lastNewAt: periodic browser check runs and records lastBrowserCheckAt.
		const day7 = new Date(t0 + REDIRECTOR_WATCH_BROWSER_INTERVAL_MS);
		await watch({ job: current }, { checkRedirector: known, analyzeWebsite, now: () => day7 });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(1);
		const afterWeekly = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(afterWeekly.payload).toMatchObject({ lastBrowserCheckAt: day7.toISOString() });

		// 30 minutes after the weekly browser check: browser is skipped again.
		await watch({ job: afterWeekly }, { checkRedirector: known, analyzeWebsite, now: () => new Date(day7.getTime() + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS) });
		expect(visits).toHaveLength(1);
	});

	test("manual watch keeps its explicit intervalHours even when lastNewAt is recent", async () => {
		const addedAt = CHECKED_AT;
		const added = await addManualRedirectorWatch({
			url: "https://notchy.s.gy/manual",
			intervalHours: 6,
			now: addedAt,
		});
		const job = (await getDb()).select().from(jobs).where(eq(jobs.id, BigInt(added.id))).get()!;
		const runAt = new Date(addedAt.getTime() + 60_000);
		await watch(
			{ job },
			{
				checkRedirector: checkFinds({ kind: "destination", url: DESTINATION, urls: ["https://notchy.s.gy/manual", DESTINATION] }),
				analyzeWebsite: browser({ reaches: DESTINATION }).analyzeWebsite,
				now: () => runAt,
			},
		);
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, job.id)).run();
		const listed = await listRedirectorWatches(runAt);
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({
			manual: true,
			intervalHours: 6,
			intervalMinutes: 360,
			nextAttemptAt: new Date(runAt.getTime() + 6 * 60 * 60_000).toISOString(),
		});
	});

	test("skips unchanged HTML on non-doorway stays checks and backs off unproductive browser visits (6h -> 24h -> 7d)", async () => {
		const report = await confirmedDestination();
		const { analyzeWebsite, visits } = browser({ status: "invalid" });
		const t0 = CHECKED_AT.getTime();
		const hour = 60 * 60_000;

		// 1) First stays check runs browser immediately and increments unproductiveBrowserChecks to 1.
		let current = await watchJob(report.reportId, { lastNewAt: new Date(t0).toISOString() });
		await watch(
			{ job: current },
			{ checkRedirector: checkFinds({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 200, html: "<html>v1</html>" } }), analyzeWebsite, now: () => new Date(t0) },
		);
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(1);
		current = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(current.payload).toMatchObject({ unproductiveBrowserChecks: 1, lastBrowserCheckAt: new Date(t0).toISOString() });

		// 2) 30 min later with dynamic HTML (different hash): still in 6h cooldown -> skips browser.
		await watch(
			{ job: current },
			{ checkRedirector: checkFinds({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 200, html: "<html>v2-nonce</html>" } }), analyzeWebsite, now: () => new Date(t0 + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS) },
		);
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(1);
		current = (await watchJobs()).find((j) => j.status === "queued")!;

		// 3) At +6h with unchanged HTML (matches v2-nonce): pageUnchanged skips browser even after cooldown!
		await watch(
			{ job: current },
			{ checkRedirector: checkFinds({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 200, html: "<html>v2-nonce</html>" } }), analyzeWebsite, now: () => new Date(t0 + REDIRECTOR_WATCH_BROWSER_BACKOFF_MS[0]) },
		);
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(1);
		current = (await watchJobs()).find((j) => j.status === "queued")!;

		// 4) At +6h with changed HTML: cooldown elapsed -> runs 2nd browser check, increments to 2 (24h cooldown).
		await watch(
			{ job: current },
			{ checkRedirector: checkFinds({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 200, html: "<html>v3-nonce</html>" } }), analyzeWebsite, now: () => new Date(t0 + 6 * hour + 1000) },
		);
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(2);
		current = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(current.payload).toMatchObject({ unproductiveBrowserChecks: 2 });

		// 5) 12h later (inside 24h cooldown) with changed HTML -> skips browser.
		await watch(
			{ job: current },
			{ checkRedirector: checkFinds({ kind: "stays", urls: [ROTATOR], page: { url: ROTATOR, status: 200, html: "<html>v4-nonce</html>" } }), analyzeWebsite, now: () => new Date(t0 + 18 * hour) },
		);
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(2);
		current = (await watchJobs()).find((j) => j.status === "queued")!;

		// 6) Plain HTTP sees a NEW destination while in cooldown -> always runs browser and resets unproductiveBrowserChecks!
		const rotated = browser({ reaches: "https://fresh-kit.example/" });
		await watch(
			{ job: current },
			{ checkRedirector: checkFinds({ kind: "destination", url: "https://fresh-kit.example/", urls: [ROTATOR, "https://fresh-kit.example/"] }), analyzeWebsite: rotated.analyzeWebsite, now: () => new Date(t0 + 19 * hour) },
		);
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(rotated.visits).toHaveLength(1);
		const afterRotation = (await watchJobs()).find((j) => j.status === "queued")!;
		expect((afterRotation.payload as RedirectorWatchState).unproductiveBrowserChecks).toBeUndefined();
	});

	test("backs off unreachable browser probes (6h -> 24h) and queues watch visits under the shared watch fairKey", async () => {
		const report = await confirmedDestination();
		const unreachable = checkFinds({ kind: "unreachable", reason: "HTTP 522", urls: [] });
		const { analyzeWebsite, visits } = browser({ status: "failed" });
		const t0 = CHECKED_AT.getTime();
		const hour = 60 * 60_000;

		let current = await watchJob(report.reportId, { lastNewAt: new Date(t0).toISOString() });
		await watch({ job: current }, { checkRedirector: unreachable, analyzeWebsite, now: () => new Date(t0) });
		// Verify the visit_website job used the dedicated shared watch fairKey.
		const visitJobs = (await getDb()).select().from(jobs).where(eq(jobs.jobType, "visit_website")).all();
		expect(visitJobs.at(-1)?.fairKey).toBe(REDIRECTOR_WATCH_FAIR_KEY);
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(1);
		current = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(current.payload).toMatchObject({ misses: 1, unproductiveBrowserChecks: 1 });

		// 30 min later: still unreachable, but browser is in 6h cooldown -> skips browser while still counting miss.
		await watch({ job: current }, { checkRedirector: unreachable, analyzeWebsite, now: () => new Date(t0 + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS) });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(1);
		current = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(current.payload).toMatchObject({ misses: 2, unproductiveBrowserChecks: 1 });

		// 6h later: cooldown elapsed -> runs 2nd browser check (now caps unreachable backoff at 24h).
		await watch({ job: current }, { checkRedirector: unreachable, analyzeWebsite, now: () => new Date(t0 + 6 * hour) });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, current.id)).run();
		expect(visits).toHaveLength(2);
		current = (await watchJobs()).find((j) => j.status === "queued")!;
		expect(current.payload).toMatchObject({ misses: 3, unproductiveBrowserChecks: 2 });

		// 12h later (inside 24h cooldown): skips browser.
		await watch({ job: current }, { checkRedirector: unreachable, analyzeWebsite, now: () => new Date(t0 + 18 * hour) });
		expect(visits).toHaveLength(2);
	});

	test("treats rotating subdomains of an already-known destination domain as the same site group and keeps platform tenants distinct", async () => {
		const report = await confirmedDestination();
		const rotator = "https://rbxmulti.pro/";
		const t0 = CHECKED_AT.getTime();
		const { analyzeWebsite, visits } = browser({ reaches: "https://s2.rbxmulti.pw/" });

		// Watch already knows s1.rbxmulti.pw: plain HTTP rotating to s2.rbxmulti.pw and s3.rbxmulti.pw
		// must NOT launch browser visits or reset lastNewAt.
		const job = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			reportId: report.reportId,
			payload: {
				url: rotator,
				sites: ["s1.rbxmulti.pw"],
				checks: 1,
				misses: 0,
				lastNewAt: "2026-11-11T12:00:00.000Z",
				lastBrowserCheckAt: new Date(t0).toISOString(),
			},
			dedupeKey: `watch-redirector:${rotator}`,
		});
		await watch(
			{ job },
			{ checkRedirector: checkFinds({ kind: "destination", url: "https://s2.rbxmulti.pw/", urls: [rotator, "https://s2.rbxmulti.pw/"] }), analyzeWebsite, now: () => new Date(t0 + REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS) },
		);
		expect(visits).toHaveLength(0);
		const next = (await successor(job))!;
		expect(next.payload).toMatchObject({ sites: ["s1.rbxmulti.pw"], lastNewAt: "2026-11-11T12:00:00.000Z" });
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, job.id)).run();

		// Even on a cloaked `stays` visit that lands on s3.rbxmulti.pw, unproductiveBrowserChecks increments instead of resetting to 0.
		const staysBrowser = browser({ reaches: "https://s3.rbxmulti.pw/" });
		await watch(
			{ job: next },
			{ checkRedirector: checkFinds({ kind: "stays", urls: [rotator], page: { url: rotator, status: 200, html: "<html>nonce-1</html>" } }), analyzeWebsite: staysBrowser.analyzeWebsite, now: () => new Date(t0 + 2 * REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS) },
		);
		expect(staysBrowser.visits).toHaveLength(1);
		const afterStays = (await watchJobs()).find((j) => j.status === "queued" && j.id !== next.id)!;
		expect(afterStays.payload).toMatchObject({ sites: ["s1.rbxmulti.pw"], unproductiveBrowserChecks: 1 });
		// Unproductive same-group probe submission is discarded cleanly.
		expect(await SubmissionsEntity.get(staysBrowser.visits[0]!.submissionId)).toBeUndefined();
		(await getDb()).update(jobs).set({ status: "completed" }).where(eq(jobs.id, next.id)).run();

		// Platform tenants on pages.dev remain distinct destinations and DO trigger a rotation visit.
		const tenantJob = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			reportId: report.reportId,
			payload: {
				url: "https://tenant-rotator.example/",
				sites: ["kit-one.pages.dev"],
				checks: 1,
				misses: 0,
				lastNewAt: "2026-11-11T12:00:00.000Z",
				lastBrowserCheckAt: new Date(t0).toISOString(),
			},
			dedupeKey: "watch-redirector:https://tenant-rotator.example/",
		});
		const tenantBrowser = browser({ reaches: "https://kit-two.pages.dev/" });
		await watch(
			{ job: tenantJob },
			{
				checkRedirector: checkFinds({ kind: "destination", url: "https://kit-two.pages.dev/", urls: ["https://tenant-rotator.example/", "https://kit-two.pages.dev/"] }),
				analyzeWebsite: tenantBrowser.analyzeWebsite,
				now: () => new Date(t0 + 3 * REDIRECTOR_WATCH_ACTIVE_INTERVAL_MS),
			},
		);
		expect(tenantBrowser.visits).toHaveLength(1);
	});

	test("prevents redirector-watch probes from filing duplicate non-canceled reports for the same destination within 24h (needs_human / takenDown)", async () => {
		const db = await getDb();
		const parent = await confirmedDestination();
		const watchSource = `redirector-watch:${parent.reportId.toString()}`;

		// First watch submission reports rbxmulti.pw -> report enters `needs_human`.
		await SubmissionsEntity.create({
			id: 7001n,
			kind: "website",
			source: watchSource,
			siteGroup: "rbxmulti.pro",
			dedupeKey: "website-rbxmulti.pro#rotation-rbxmulti.pw",
			status: "reported",
			data: { kind: "website", website: { url: "https://rbxmulti.pro/" } },
		});
		const mkReq = (host: string) => validateAbuseReportRequest({
			targets: [host],
			allegationCategory: "phishing",
			description: "Roblox phishing site.",
			observedUrls: [{ target: host, urls: [`https://${host}/login`] }],
		});
		const first = await AbuseRepository.createReport({
			request: await mkReq("rbxmulti.pw"),
			reporter: {},
			submissionId: 7001n,
			subject: websiteReportSubject("https://rbxmulti.pw/login"),
		});
		expect(first.created).toBe(true);
		db.update(abuseReports).set({ status: "needs_human" }).where(eq(abuseReports.id, first.reportId)).run();

		// Subsequent watch probe submission hitting rbxmulti.pw (or a subdomain) MUST join instead of creating a 2nd report.
		await SubmissionsEntity.create({
			id: 7002n,
			kind: "website",
			source: watchSource,
			siteGroup: "rbxmulti.pro",
			dedupeKey: "website-rbxmulti.pro#watch-2",
			status: "reported",
			data: { kind: "website", website: { url: "https://rbxmulti.pro/" } },
		});
		const second = await AbuseRepository.createReport({
			request: await mkReq("a2.rbxmulti.pw"),
			reporter: {},
			submissionId: 7002n,
			subject: websiteReportSubject("https://a2.rbxmulti.pw/login"),
		});
		expect(second).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 7001n } });

		// Even if a transient liveness check marks the report `takenDown` within 24h, a watch probe still joins within the 24h cooldown.
		const [target] = await AbuseRepository.listTargets(first.reportId);
		db.insert(siteChecks).values({ id: 99001n, reportId: first.reportId, targetId: target!.id, url: "https://rbxmulti.pw/login", state: "host_suspended", checkedAt: new Date() }).run();
		await SubmissionsEntity.create({
			id: 7003n,
			kind: "website",
			source: watchSource,
			siteGroup: "rbxmulti.pro",
			dedupeKey: "website-rbxmulti.pro#watch-3",
			status: "reported",
			data: { kind: "website", website: { url: "https://rbxmulti.pro/" } },
		});
		const third = await AbuseRepository.createReport({
			request: await mkReq("rbxmulti.pw"),
			reporter: {},
			submissionId: 7003n,
			subject: websiteReportSubject("https://rbxmulti.pw/login"),
		});
		expect(third).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 7001n } });
	});

	test("keeps confirmed joined cases on distinct same-group hosts and never deletes queued investigate_joined_case jobs", async () => {
		const db = await getDb();
		const report = await confirmedDestination();
		const rotator = "https://rotator-join.example.com/";
		const t0 = CHECKED_AT.getTime();
		const job = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			reportId: report.reportId,
			payload: {
				url: rotator,
				sites: ["s1.example.com"],
				checks: 1,
				misses: 0,
				lastNewAt: "2026-11-11T12:00:00.000Z",
				lastBrowserCheckAt: new Date(t0 - REDIRECTOR_WATCH_BROWSER_INTERVAL_MS).toISOString(),
			},
			dedupeKey: `watch-redirector:${rotator}`,
		});

		// Browser visit confirms phishing on s2.example.com (same site group as s1.example.com),
		// joins s1's report, and queues investigate_joined_case with fresh exfil evidence.
		let joinedSubmissionId: bigint | undefined;
		await watch(
			{ job },
			{
				checkRedirector: checkFinds({ kind: "stays", urls: [rotator], page: { url: rotator, status: 200, html: "<html>cloak</html>" } }),
				analyzeWebsite: async (options) => {
					joinedSubmissionId = options.submissionId;
					const dest = "https://s2.example.com/login";
					const hops = [navigationHop(0, options.url, { redirectTo: dest }), navigationHop(1, dest, { contentCaptured: true })];
					await SubmissionsEntity.update(options.submissionId, {
						status: "reported",
						data: { kind: "website", website: { url: options.url, archiveUrl: dest, routes: [{ hops, analyzedHopIndex: 1 }] } },
					});
					db.insert(abuseReportCases).values({ id: 920n, reportId: report.reportId, submissionId: options.submissionId }).run();
					await AbuseRepository.enqueueJob({
						jobType: "investigate_joined_case",
						reportId: report.reportId,
						payload: { submissionId: options.submissionId.toString() },
						dedupeKey: `investigate-joined:${report.reportId.toString()}:${options.submissionId.toString()}`,
					});
					return options.submissionId;
				},
				now: () => CHECKED_AT,
			},
		);
		expect(joinedSubmissionId).toBeDefined();
		// Both the confirmed joined submission and its queued investigate_joined_case job MUST survive watchRedirector.
		expect(await SubmissionsEntity.get(joinedSubmissionId!)).toMatchObject({ status: "reported" });
		const pendingInvestigations = db.select().from(jobs).where(eq(jobs.jobType, "investigate_joined_case")).all();
		expect(pendingInvestigations).toHaveLength(1);
		expect(pendingInvestigations[0]!.payload).toMatchObject({ submissionId: joinedSubmissionId!.toString() });

		// Completing the watch job and running periodic cleanup MUST also preserve the confirmed joined submission & its job.
		db.update(jobs).set({ status: "completed" }).where(eq(jobs.id, job.id)).run();
		expect(await cleanupUnproductiveWatchSubmissions()).toBe(0);
		expect(await SubmissionsEntity.get(joinedSubmissionId!)).toMatchObject({ status: "reported" });
		expect(db.select().from(jobs).where(eq(jobs.jobType, "investigate_joined_case")).all()).toHaveLength(1);

		// Even a same-host visit (x-com.email) with an active queued investigate_joined_case job is preserved until investigation runs.
		const sameHostJob = await AbuseRepository.enqueueJob({
			jobType: "watch_redirector",
			reportId: report.reportId,
			payload: {
				url: ROTATOR,
				sites: ["x-com.email"],
				checks: 2,
				misses: 0,
				lastNewAt: "2026-11-11T12:00:00.000Z",
				lastBrowserCheckAt: new Date(t0 - REDIRECTOR_WATCH_BROWSER_INTERVAL_MS).toISOString(),
			},
			dedupeKey: `watch-redirector:${ROTATOR}:same-host-inv`,
		});
		let sameHostSubId: bigint | undefined;
		await watch(
			{ job: sameHostJob },
			{
				checkRedirector: checkFinds({ kind: "destination", url: DESTINATION, urls: [] }),
				analyzeWebsite: async (options) => {
					sameHostSubId = options.submissionId;
					const hops = [navigationHop(0, options.url, { redirectTo: DESTINATION }), navigationHop(1, DESTINATION, { contentCaptured: true })];
					await SubmissionsEntity.update(options.submissionId, {
						status: "reported",
						data: { kind: "website", website: { url: options.url, archiveUrl: DESTINATION, routes: [{ hops, analyzedHopIndex: 1 }] } },
					});
					db.insert(abuseReportCases).values({ id: 921n, reportId: report.reportId, submissionId: options.submissionId }).run();
					await AbuseRepository.enqueueJob({
						jobType: "investigate_joined_case",
						reportId: report.reportId,
						payload: { submissionId: options.submissionId.toString() },
						dedupeKey: `investigate-joined:${report.reportId.toString()}:${options.submissionId.toString()}`,
					});
					return options.submissionId;
				},
				now: () => CHECKED_AT,
			},
		);
		expect(await SubmissionsEntity.get(sameHostSubId!)).toMatchObject({ status: "reported" });
		expect(db.select().from(jobs).where(eq(jobs.jobType, "investigate_joined_case")).all()).toHaveLength(2);
	});
});

