import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../../../db";
import { useTemporaryDatabase } from "../../../db/test_helpers";
import { type FetchLike } from "../../../http/fetch";
import { siteTakedown } from "../../../campaign/public_view";
import { getReportsByIds } from "../../../submissions/abuse_details";
import { rankedRoutes } from "../../../submissions/report_view";
import { validateAbuseReportRequest } from "../../contracts";
import { AbuseRepository } from "../../repository";
import { jobs } from "../../schema";
import { pollProviderCorrespondence } from "../../worker/correspondence";
import { OperationCanceledError } from "../../worker/cancellation";
import { jsonResponse } from "../kit/testing";
import { verdictOfDecision } from "../message_decision";
import { ProviderSubmissionRetryLaterError } from "../submission_contracts";
import { resetSpamhausListCache, SPAMHAUS_LIST_CACHE_TTL_MS, spamhausListCacheStats } from "./api";
import { fetchSpamhausCorrespondence, spamhausDecision } from "./correspondence";

const KEY = "spamhaus-test-key";
const ENVIRONMENT = { SPAMHAUS_SUBMISSION_API_KEY: KEY };
const ID = "ab".repeat(32);
const UUID = "90139095-5517-46eb-9920-d272244ce5f8";

const entry = (id: string, fields: { listed?: string[] | null; last_check?: string | null } = {}) => ({
	threat_type: "phish",
	reason: "r",
	id,
	submission_type: "domain",
	source: { object: "examplebank-verify.com" },
	attributes: { domain: "examplebank-verify.com", tld: "com" },
	listed: fields.listed ?? null,
	last_check: fields.last_check ?? null,
	submission_ts: "2026-12-01T10:00:00.000000Z",
});

/** `submissions/list`, faked: `pages[n]` is page n+1; every request is recorded. */
function listing(pages: unknown[][]) {
	const requests: Array<{ url: URL; authorization: string | null }> = [];
	const fetch: FetchLike = async (input, init) => {
		const url = new URL(String(input));
		requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
		return jsonResponse(pages[Number(url.searchParams.get("page")) - 1] ?? []);
	};
	return { fetch, requests };
}

const filler = (count: number) => Array.from({ length: count }, (_, index) => entry(index.toString(16).padStart(64, "0")));

describe("Spamhaus review state", () => {
	test("pages through the account's submissions to the receipt; a listing is the final state", async () => {
		const api = listing([filler(100), [entry(ID, { listed: ["DBL"], last_check: "2026-12-02T08:00:00Z" })]]);
		await expect(fetchSpamhausCorrespondence({ confirmationId: ID.toUpperCase() }, { fetch: api.fetch, environment: ENVIRONMENT }))
			.resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });
		expect(api.requests.map(({ url }) => [url.origin + url.pathname, url.searchParams.get("items"), url.searchParams.get("page")])).toEqual([
			["https://submit.spamhaus.org/portal/api/v1/submissions/list", "100", "1"],
			["https://submit.spamhaus.org/portal/api/v1/submissions/list", "100", "2"],
		]);
		expect(api.requests.every(({ authorization }) => authorization === `Bearer ${KEY}`)).toBe(true);
	});

	test("checked without a listing, not yet checked, and no longer held", async () => {
		const read = (pages: unknown[][]) => fetchSpamhausCorrespondence({ confirmationId: ID }, { fetch: listing(pages).fetch, environment: ENVIRONMENT });
		await expect(read([[entry(ID, { last_check: "2026-12-02T08:00:00Z" })]])).resolves.toEqual({ messages: [], status: { state: "not listed" } });
		await expect(read([[entry(ID, { listed: [], last_check: "2026-12-02T08:00:00Z" })]])).resolves.toEqual({ messages: [], status: { state: "not listed" } });
		await expect(read([[entry(ID)]])).resolves.toEqual({ messages: [], status: { state: "pending" } });
		await expect(read([[entry(ID, { listed: ["SBL", "XBL"] })]])).resolves.toEqual({ messages: [], status: { state: "listed: SBL, XBL" }, final: true });
		// Older than Spamhaus's 30 days, or a short last page without it: no state, and the worker's window ends the polling.
		await expect(read([filler(3)])).resolves.toEqual({ messages: [] });
		await expect(read([])).resolves.toEqual({ messages: [] });
	});

	test("matches a hyphenated UUID receipt case-insensitively in submissions/list", async () => {
		const api = listing([[entry(UUID.toUpperCase(), { listed: ["DBL"], last_check: "2026-12-07T12:00:00Z" })]]);
		await expect(fetchSpamhausCorrespondence({ confirmationId: UUID }, { fetch: api.fetch, environment: ENVIRONMENT }))
			.resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });
	});

	test("an entry it cannot read is skipped, never taken for the receipt", async () => {
		const api = listing([[{ ...entry(ID), id: 42 }, { ...entry(ID), source: null }, { ...entry(ID, { listed: ["DBL"] }), listed: "DBL" }]]);
		// `listed` as a string is no list of datasets: the entry reads as not listed.
		await expect(fetchSpamhausCorrespondence({ confirmationId: ID }, { fetch: api.fetch, environment: ENVIRONMENT })).resolves.toEqual({ messages: [], status: { state: "pending" } });
	});

	test("without a key, or with a revoked one, the read fails and the poll is retried", async () => {
		await expect(fetchSpamhausCorrespondence({ confirmationId: ID }, { fetch: listing([]).fetch, environment: {} })).rejects.toThrow("SPAMHAUS_SUBMISSION_API_KEY");
		const revoked: FetchLike = async () => jsonResponse({ status: 401, message: "user is not authorized" }, 401);
		await expect(fetchSpamhausCorrespondence({ confirmationId: ID }, { fetch: revoked, environment: ENVIRONMENT })).rejects.toThrow("HTTP 401");
	});

	test("HTTP 429 on submissions/list maps to ProviderSubmissionRetryLaterError without caching the error", async () => {
		let calls = 0;
		const rateLimited: FetchLike = async () => {
			calls += 1;
			if (calls === 1) return new Response(JSON.stringify({ status: 429, message: "too many requests" }), { status: 429, headers: { "retry-after": "180" } });
			if (calls === 2) return new Response(JSON.stringify({ status: 429, message: "too many requests" }), { status: 429 });
			return jsonResponse([entry(ID, { listed: ["DBL"] })]);
		};
		const withHeader = await fetchSpamhausCorrespondence({ confirmationId: ID }, { fetch: rateLimited, environment: ENVIRONMENT }).catch((error: unknown) => error);
		expect(withHeader).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((withHeader as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(180_000);

		const withoutHeader = await fetchSpamhausCorrespondence({ confirmationId: ID }, { fetch: rateLimited, environment: ENVIRONMENT }).catch((error: unknown) => error);
		expect(withoutHeader).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((withoutHeader as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(15 * 60_000);

		// A subsequent attempt after backoff actually fetches and succeeds.
		await expect(fetchSpamhausCorrespondence({ confirmationId: ID }, { fetch: rateLimited, environment: ENVIRONMENT }))
			.resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });
		expect(calls).toBe(3);
	});

	test("coalesces concurrent polls and caches submissions/list pages across nearby polls until TTL expires or reset", async () => {
		const idA = "aa".repeat(32);
		const idB = "bb".repeat(32);
		const idC = "cc".repeat(32);
		let clock = 1_000_000;
		let releasePage1!: () => void;
		const page1Gate = new Promise<void>((resolve) => { releasePage1 = resolve; });
		const requests: string[] = [];
		const fetch: FetchLike = async (input) => {
			const url = new URL(String(input));
			const page = url.searchParams.get("page") ?? "1";
			requests.push(page);
			if (page === "1" && requests.length === 1) await page1Gate;
			if (page === "1") return jsonResponse([entry(idA, { listed: ["DBL"] }), ...filler(99)]);
			return jsonResponse([entry(idB, { last_check: "2026-12-02T08:00:00Z" }), entry(idC)]);
		};

		// Two concurrent polls share one page-1 fetch; one aborts early without breaking the other.
		const abortController = new AbortController();
		const first = fetchSpamhausCorrespondence({ confirmationId: idA }, { fetch, environment: ENVIRONMENT, now: () => clock });
		const second = fetchSpamhausCorrespondence({ confirmationId: idB }, { fetch, environment: ENVIRONMENT, now: () => clock });
		const canceled = fetchSpamhausCorrespondence({ confirmationId: idC, signal: abortController.signal }, { fetch, environment: ENVIRONMENT, now: () => clock });
		abortController.abort();
		await expect(canceled).rejects.toBeInstanceOf(OperationCanceledError);
		releasePage1();

		await expect(first).resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });
		await expect(second).resolves.toEqual({ messages: [], status: { state: "not listed" } });
		expect(requests).toEqual(["1", "2"]);

		// Nearby poll for idC reads both cached pages with zero extra HTTP calls.
		clock += SPAMHAUS_LIST_CACHE_TTL_MS - 1_000;
		await expect(fetchSpamhausCorrespondence({ confirmationId: idC }, { fetch, environment: ENVIRONMENT, now: () => clock }))
			.resolves.toEqual({ messages: [], status: { state: "pending" } });
		expect(requests).toEqual(["1", "2"]);

		// Different API keys never share cache entries.
		await expect(fetchSpamhausCorrespondence({ confirmationId: idA }, { fetch, environment: { SPAMHAUS_SUBMISSION_API_KEY: "other-key" }, now: () => clock }))
			.resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });
		expect(requests).toEqual(["1", "2", "1"]);

		// Once TTL expires, pages are re-fetched cleanly.
		clock += 2_000;
		await expect(fetchSpamhausCorrespondence({ confirmationId: idA }, { fetch, environment: ENVIRONMENT, now: () => clock }))
			.resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });
		expect(requests).toEqual(["1", "2", "1", "1"]);

		// Explicit reset clears cached pages immediately.
		resetSpamhausListCache();
		await expect(fetchSpamhausCorrespondence({ confirmationId: idA }, { fetch, environment: ENVIRONMENT, now: () => clock }))
			.resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });
		expect(requests).toEqual(["1", "2", "1", "1", "1"]);
	});

	test("uses one shared expiry per snapshot generation (no page-1/page-2 skew), evicts expired/empty buckets, and drops raw email bodies in cache", async () => {
		const idShifted = "dd".repeat(32);
		const idEmail = "ee".repeat(32);
		const hugeEmailBody = "From: phish@example.com\r\nSubject: lure\r\n\r\n" + "A".repeat(140_000);
		let clock = 10_000_000;
		let snapshotVersion = 1;
		const calls: Array<{ version: number; page: string }> = [];
		const fetch: FetchLike = async (input) => {
			const page = new URL(String(input)).searchParams.get("page") ?? "1";
			calls.push({ version: snapshotVersion, page });
			if (snapshotVersion === 1) {
				// In snapshot v1: idShifted is at the end of page 1, and page 2 holds a 140 KB email submission.
				if (page === "1") return jsonResponse([...filler(99), entry(idShifted, { listed: ["DBL"] })]);
				return jsonResponse([{
					...entry(idEmail, { listed: ["SBL"] }),
					submission_type: "email",
					source: { object: hugeEmailBody },
				}]);
			}
			// In snapshot v2: a new submission pushed idShifted from page 1 onto page 2!
			if (page === "1") return jsonResponse(filler(100));
			return jsonResponse([entry(idShifted, { listed: ["DBL"] }), {
				...entry(idEmail, { listed: ["SBL"] }),
				submission_type: "email",
				source: { object: hugeEmailBody },
			}]);
		};

		// T = 0: fetch page 1 in generation 1 (expires at T + TTL).
		await expect(fetchSpamhausCorrespondence({ confirmationId: idShifted }, { fetch, environment: ENVIRONMENT, now: () => clock }))
			.resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });

		// T = 120s: fetch page 2 in the SAME generation 1 (still expires at T + TTL, NOT T + 120s + TTL).
		clock += 120_000;
		await expect(fetchSpamhausCorrespondence({ confirmationId: idEmail }, { fetch, environment: ENVIRONMENT, now: () => clock }))
			.resolves.toEqual({ messages: [], status: { state: "listed: SBL" }, final: true });

		// Cached entries must NOT retain the 140 KB raw email body!
		expect(spamhausListCacheStats(fetch).maxObjectLength).toBeLessThan(1_000);

		// Also populate a second API-key bucket that will expire before the next sweep.
		await fetchSpamhausCorrespondence({ confirmationId: idShifted }, { fetch, environment: { SPAMHAUS_SUBMISSION_API_KEY: "temp-key" }, now: () => clock });
		expect(spamhausListCacheStats(fetch).buckets).toBe(2);

		// T = 181s: generation 1 has expired while a new submission shifted idShifted from page 1 to page 2.
		// Because generation 1 expires as a whole, BOTH page 1 and page 2 are re-fetched from v2 (no skew!).
		snapshotVersion = 2;
		clock += SPAMHAUS_LIST_CACHE_TTL_MS - 120_000 + 1_000;
		await expect(fetchSpamhausCorrespondence({ confirmationId: idShifted }, { fetch, environment: ENVIRONMENT, now: () => clock }))
			.resolves.toEqual({ messages: [], status: { state: "listed: DBL" }, final: true });
		expect(calls.filter((call) => call.version === 2)).toEqual([
			{ version: 2, page: "1" },
			{ version: 2, page: "2" },
		]);

		// Advance past temp-key's expiry and verify expired bucket eviction on next access.
		clock += SPAMHAUS_LIST_CACHE_TTL_MS + 1_000;
		await fetchSpamhausCorrespondence({ confirmationId: idShifted }, { fetch, environment: ENVIRONMENT, now: () => clock });
		expect(spamhausListCacheStats(fetch).buckets).toBe(1);

		// A failed fetch on a fresh key leaves no empty bucket behind.
		const failingFetch: FetchLike = async () => new Response("rate limited", { status: 429, headers: { "retry-after": "60" } });
		await expect(fetchSpamhausCorrespondence({ confirmationId: idShifted }, { fetch: failingFetch, environment: ENVIRONMENT, now: () => clock }))
			.rejects.toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(spamhausListCacheStats(failingFetch)).toEqual({ buckets: 0, pages: 0, maxObjectLength: 0 });
	});

	test("a listing is the blocklist's action, a check without one found no threat, a pending one decides nothing", () => {
		expect(spamhausDecision({ state: "listed: DBL" })).toEqual({ outcome: "action_taken", label: "Listed by Spamhaus (DBL)" });
		expect(verdictOfDecision(spamhausDecision({ state: "listed: SBL, XBL" }))).toBe("action_taken");
		expect(spamhausDecision({ state: "not listed" })).toEqual({ outcome: "no_threat", label: "Not listed by Spamhaus" });
		expect(spamhausDecision({ state: "pending" })).toBeUndefined();
		expect(spamhausDecision({ text: "listed: DBL" })).toBeUndefined();
	});
});

describe("Spamhaus correspondence polling", () => {
	useTemporaryDatabase();
	const originalFetch = globalThis.fetch;
	const savedKey = process.env.SPAMHAUS_SUBMISSION_API_KEY;
	afterEach(() => {
		globalThis.fetch = originalFetch;
		if (savedKey === undefined) delete process.env.SPAMHAUS_SUBMISSION_API_KEY;
		else process.env.SPAMHAUS_SUBMISSION_API_KEY = savedKey;
	});

	async function submittedSpamhausRoute() {
		const request = await validateAbuseReportRequest({ targets: ["examplebank-verify.com"], allegationCategory: "phishing", description: "Kit." });
		const report = await AbuseRepository.createReport({ request, reporter: {} });
		const [target] = await AbuseRepository.listTargets(report.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "provider_submission:spamhaus:supplemental", providerRegistryKey: "spamhaus", providerDisplayName: "Spamhaus",
			routeType: "provider_submission", resolverProvenance: { source: "provider_supplemental_target_rule" }, resolutionSnapshot: { source: "test" }, status: "verified",
		});
		const run = await AbuseRepository.createProviderRun({ routeId: route.id, providerPayload: {}, correlationKey: `sh:${route.id.toString()}` });
		await AbuseRepository.settleProviderRun({ runId: run.id, executionStatus: "completed", routeStatus: "submitted", confirmationId: ID, submittedTargets: ["examplebank-verify.com"] });
		return { reportId: report.reportId, route };
	}

	const polls = async (routeId: bigint) => (await getDb()).select().from(jobs).where(eq(jobs.routeId, routeId)).all().filter((job) => job.jobType === "poll_provider_correspondence" && job.status === "queued");
	const answer = (body: unknown[]) => {
		globalThis.fetch = Object.assign(async () => jsonResponse(body), { preconnect: originalFetch.preconnect });
	};

	test("a listing makes the site blocklisted on the public page, through the blocklist role, and ends the polling", async () => {
		process.env.SPAMHAUS_SUBMISSION_API_KEY = KEY;
		const { reportId, route } = await submittedSpamhausRoute();
		const site = async () => {
			const entries = rankedRoutes(await getReportsByIds([reportId]));
			return { entries: entries.map(({ route: shown, standing }) => [shown.organisation, shown.role, standing.bucket, standing.label]), takedown: siteTakedown(entries.map(({ route: shown, standing }) => ({ role: shown.role, bucket: standing.bucket }))) };
		};

		answer([entry(ID, { last_check: "2026-12-02T08:00:00Z" })]);
		await pollProviderCorrespondence({ routeId: route.id, jobId: 1n });
		expect((await site()).takedown).toBe("reported");
		expect(await polls(route.id)).toHaveLength(1);

		answer([entry(ID, { listed: ["DBL"], last_check: "2026-12-03T08:00:00Z" })]);
		const [next] = await polls(route.id);
		await pollProviderCorrespondence({ routeId: route.id, jobId: next!.id });
		const mail = (await AbuseRepository.listMailForReport(reportId)).filter((message) => message.routeId === route.id);
		expect(mail.map(({ subject, classification }) => [subject, classification])).toEqual([["Report status: not listed", "rejected"], ["Report status: listed: DBL", "action_taken"]]);
		expect(await site()).toEqual({ entries: [["Spamhaus", "blocklist", "action_taken", "Listed by Spamhaus (DBL)"]], takedown: "blocklisted" });
		// Listed is final: no read is queued beyond the one that just ran.
		expect((await polls(route.id)).filter((job) => job.id !== next!.id)).toHaveLength(0);
	});
});
