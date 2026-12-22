import { afterEach, beforeAll, describe, expect, test } from "bun:test";

import { computeErrorFingerprint } from "../../../monitoring/fingerprint";
import { SubmissionsEntity } from "../../../db/entities/submissions";
import { useTemporaryDatabase } from "../../../db/test_helpers";
import { type FetchLike } from "../../../http/fetch";
import { primePopularDomains } from "../../origin/popular_domains_testing";
import { AbuseRepository } from "../../repository";
import { resolveAbuseTarget } from "../../resolver";
import { reportConfirmedEmailPhishing } from "../../submission_reports";
import { findProviderReceipt } from "../../worker/receipt";
import { routeContext } from "../../worker/shared";
import { routeFixture, jsonResponse } from "../kit/testing";
import { defineProvider } from "../kit/provider";
import { makeNetcraftReason } from "../netcraft/payload";
import { ProviderSubmissionRetryLaterError } from "../submission_contracts";
import { executeProviderSubmission } from "../submission_execution";
import { getProviderSubmissionProvider, listSupplementalProviderSubmissionProvidersForTarget } from "../submission_registry_default";
import { SPAMHAUS_PROVIDER } from "./definition";
import { storedSpamhausSubmissionPayload } from "./payload";
import { findSpamhausSubmission, prepareSpamhausExternalSubmission, spamhausDraft, spamhausReportedObjects, submitSpamhausSubmission } from "./submission";
import type { WebsiteAccessStep } from "../../../website/types";

useTemporaryDatabase();

const KEY = "spamhaus-test-key";
const ENVIRONMENT = { SPAMHAUS_SUBMISSION_API_KEY: KEY };
const ID = (digit: string) => digit.repeat(64);
const UUID = "90139095-5517-46eb-9920-d272244ce5f8";
const POPULAR = "popular-brand.com";

beforeAll(async () => {
	await primePopularDomains([POPULAR]);
});

const savedKey = process.env.SPAMHAUS_SUBMISSION_API_KEY;
afterEach(() => {
	if (savedKey === undefined) delete process.env.SPAMHAUS_SUBMISSION_API_KEY;
	else process.env.SPAMHAUS_SUBMISSION_API_KEY = savedKey;
});

type Request = { url: string; method: string; authorization: string | null; body: { threat_type: string; reason: string; source: { object: string } } | undefined };

/** Spamhaus's API, faked: `answer` decides each request; every request is recorded. */
function spamhausApi(answer: (request: Request, index: number) => Response | Promise<Response>) {
	const requests: Request[] = [];
	const fetch: FetchLike = async (input, init) => {
		const headers = new Headers(init?.headers);
		const request: Request = { url: String(input), method: init?.method ?? "GET", authorization: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : undefined };
		requests.push(request);
		return answer(request, requests.length - 1);
	};
	return { fetch, requests, posts: () => requests.filter((request) => request.method === "POST") };
}

const echo = (id: string) => (request: Request) => jsonResponse({ ...request.body, id, submission_type: request.url.split("/").pop() });

/** The provider as the registry wires it, with Spamhaus's API and the environment replaced. */
const providerWith = (fetch: FetchLike, environment: Record<string, string | undefined> = ENVIRONMENT) => defineProvider({
	definition: SPAMHAUS_PROVIDER,
	draft: spamhausDraft,
	external: {
		prepare: (context, verified) => prepareSpamhausExternalSubmission(context, verified, { environment }),
		submit: (context, preflight) => submitSpamhausSubmission(context, preflight, { fetch }),
	},
	findSubmission: (context) => findSpamhausSubmission(context, { fetch, environment }),
	reportedUrls: spamhausReportedObjects,
});

const webRoute = (target: string, observedUrls: string[]) => routeFixture({ mailbox: { supplemental: SPAMHAUS_PROVIDER.key }, providerName: "Spamhaus", target, observedUrls });

async function settled(routeId: bigint) {
	const route = await AbuseRepository.getRoute(routeId);
	const run = await AbuseRepository.getLatestProviderRunForRoute(routeId);
	return { status: route?.status, confirmationId: run?.confirmationId ?? null, failureReason: run?.failureReason ?? null, payload: storedSpamhausSubmissionPayload(run?.providerPayload) };
}

describe("Spamhaus submissions", () => {
	test("an attacker-registered host is filed once as its domain with the pinned threat type, the key only in the header", async () => {
		const { route } = await webRoute("secure-login.examplebank-verify.com", ["https://secure-login.examplebank-verify.com/signin", "https://secure-login.examplebank-verify.com/otp"]);
		const api = spamhausApi(echo(ID("a")));
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) })).resolves.toMatchObject({ outcome: "submitted" });
		expect(api.requests).toHaveLength(1);
		const [request] = api.requests;
		expect(request).toMatchObject({ url: "https://submit.spamhaus.org/portal/api/v1/submissions/add/domain", method: "POST", authorization: `Bearer ${KEY}` });
		expect(request!.body).toEqual({ threat_type: "phish", reason: expect.any(String), source: { object: "examplebank-verify.com" } });
		expect(request!.body!.reason).toContain("secure-login.examplebank-verify.com");
		expect(request!.body!.reason).toContain("https://secure-login.examplebank-verify.com/otp");
		const result = await settled(route.id);
		expect(result).toMatchObject({ status: "submitted", confirmationId: ID("a") });
		expect(JSON.stringify(result.payload)).not.toContain(KEY);
	});

	test("a platform tenant, a popular site and an IP are filed as their first observed URL", async () => {
		for (const [target, urls, expected] of [
			["kit.onrender.com", ["https://kit.onrender.com/login", "https://kit.onrender.com/otp"], "https://kit.onrender.com/login"],
			["kit-abc.vercel.app", ["https://kit-abc.vercel.app/"], "https://kit-abc.vercel.app/"],
			[`forms.${POPULAR}`, [`https://forms.${POPULAR}/d/kit`], `https://forms.${POPULAR}/d/kit`],
			["45.33.32.156", ["http://45.33.32.156/wp/login.php"], "http://45.33.32.156/wp/login.php"],
		] as const) {
			const { route } = await webRoute(target, [...urls]);
			const api = spamhausApi(echo(ID("b")));
			await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) }), target).resolves.toMatchObject({ outcome: "submitted" });
			expect(api.requests.map((request) => [request.url.split("/").pop(), request.body?.source.object]), target).toEqual([["url", expected]]);
		}
	});

	test("a personalised lure and a canary collector reach Spamhaus without their query, so without the victim and our canaries", async () => {
		const victim = "svitek.pavel@gmail.com";
		const hint = Buffer.from(victim).toString("base64");
		const { route } = await webRoute("kit.onrender.com", [
			`https://kit.onrender.com/verify?email=svitek.pavel%40gmail.com&hint=${encodeURIComponent(hint)}`,
			"https://kit.onrender.com/login/check?login=probe.0123456789abcdef@probe-canary.invalid",
		]);
		const api = spamhausApi(echo(ID("7")));
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) })).resolves.toMatchObject({ outcome: "submitted" });
		expect(api.requests[0]!.body!.source.object).toBe("https://kit.onrender.com/verify");
		expect(api.requests[0]!.body!.reason).toContain("- https://kit.onrender.com/login/check");
		const sent = JSON.stringify(api.requests[0]!.body);
		for (const leak of [victim, "svitek", "gmail", hint.slice(0, 12), "probe-canary", "probe.0123456789abcdef"]) expect(sent).not.toContain(leak);
	});

	test("a domain draft whose site became popular before the marker is rebuilt as a URL submission, never listed whole", async () => {
		const { route } = await webRoute("login.rising-site.com", ["https://login.rising-site.com/a"]);
		const api = spamhausApi(echo(ID("8")));
		const provider = providerWith(api.fetch);
		const prepared = await provider.prepareSubmission({ routeId: route.id, payload: {} });
		expect(prepared.outcome === "ready" && storedSpamhausSubmissionPayload(prepared.payload)?.source).toEqual({ kind: "domain", object: "rising-site.com" });
		const execution = await AbuseRepository.beginProviderExecution({
			routeId: route.id,
			providerPayload: prepared.outcome === "ready" ? prepared.payload : {},
			correlationKey: `provider-submission:spamhaus:${route.id.toString()}`,
			expectedStatus: "verified",
		});
		expect(execution).toBeDefined();
		await primePopularDomains([POPULAR, "rising-site.com"]);
		try {
			await expect(provider.verifyDraft({ routeId: route.id, payload: execution!.run.providerPayload as Record<string, unknown> })).rejects.toThrow("no longer matches the report");
			await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "submitted" });
		} finally {
			await primePopularDomains([POPULAR]);
		}
		expect(api.requests.map((request) => [request.url.split("/").pop(), request.body?.source.object])).toEqual([["url", "https://login.rising-site.com/a"]]);
	});

	test("an answer of 'already reported' settles as submitted and adopts the receipt of our earlier run for the same domain", async () => {
		const first = await webRoute("a.examplebank-verify.com", ["https://a.examplebank-verify.com/"]);
		const api = spamhausApi((_request, index) => index === 0 ? echo(ID("c"))(_request) : new Response(JSON.stringify({ status: 208, message: "submission already reported" }), { status: 208 }));
		await executeProviderSubmission({ routeId: first.route.id, provider: providerWith(api.fetch) });
		const second = await webRoute("b.examplebank-verify.com", ["https://b.examplebank-verify.com/"]);
		await expect(executeProviderSubmission({ routeId: second.route.id, provider: providerWith(api.fetch) })).resolves.toMatchObject({ outcome: "submitted" });
		expect(await settled(second.route.id)).toMatchObject({ status: "submitted", confirmationId: ID("c") });
		expect(api.posts()).toHaveLength(2);
	});

	test("'already reported' as a 2xx body without an earlier run of ours settles as submitted without a receipt", async () => {
		const { route } = await webRoute("kit.workers.dev", ["https://kit.workers.dev/verify"]);
		const api = spamhausApi(() => jsonResponse({ status: 208, message: "submission already reported" }));
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) })).resolves.toMatchObject({ outcome: "submitted" });
		const result = await settled(route.id);
		expect(result).toMatchObject({ status: "submitted", confirmationId: null });
		const run = await AbuseRepository.getLatestProviderRunForRoute(route.id);
		expect(run?.confirmationText).toBe(`Spamhaus already had a submission of url https://kit.workers.dev/verify ("submission already reported").`);
	});

	test("a named refusal settles without retrying: an invalid object is rejected, a revoked key or a stale threat type goes to a person", async () => {
		for (const [status, body, expected, reason] of [
			[400, { status: 400, message: "invalid object provided" }, "provider_rejected", "invalid object provided"],
			[400, { status: 400, message: "threat_type invalid" }, "needs_human", 'pinned threat type "phish"'],
			[401, { status: 401, message: "user is not authorized" }, "needs_human", "Renew SPAMHAUS_SUBMISSION_API_KEY"],
			[403, { status: 403, message: "forbidden" }, "needs_human", "Renew SPAMHAUS_SUBMISSION_API_KEY"],
		] as const) {
			const { route } = await webRoute("refused-kit.com", ["https://refused-kit.com/"]);
			const api = spamhausApi(() => jsonResponse(body, status));
			await executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) }).catch(() => undefined);
			const result = await settled(route.id);
			expect(result.status, `${status} ${body.message}`).toBe(expected);
			expect(result.failureReason).toContain(reason);
			expect(api.posts()).toHaveLength(1);
		}
	});

	test("falls back to submissions/add/url when submissions/add/domain returns HTTP 400 invalid domain (#72)", async () => {
		// Subdomain whose apex has no DNS A/AAAA/MX records: domain fails with 400 invalid domain, URL succeeds.
		const { route } = await webRoute("pep.greenvitality.ru", ["https://pep.greenvitality.ru/login?email=victim%40example.com"]);
		const api = spamhausApi((request) => {
			if (request.url.endsWith("/submissions/add/domain")) {
				return jsonResponse({ status: 400, message: "invalid domain" }, 400);
			}
			return echo(UUID)(request);
		});
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) })).resolves.toMatchObject({ outcome: "submitted" });
		expect(api.posts().map((request) => [request.url.split("/").pop(), request.body?.source.object])).toEqual([
			["domain", "greenvitality.ru"],
			["url", "https://pep.greenvitality.ru/login"],
		]);
		const result = await settled(route.id);
		expect(result).toMatchObject({ status: "submitted", confirmationId: UUID });
		expect(result.payload?.source).toEqual({ kind: "url", object: "https://pep.greenvitality.ru/login" });
		expect(result.payload?.fallbackUrl).toBeUndefined();
		expect(spamhausReportedObjects(result.payload as unknown as Record<string, unknown>)).toEqual(["https://pep.greenvitality.ru/login"]);
		const run = await AbuseRepository.getLatestProviderRunForRoute(route.id);
		expect(run?.confirmationText).toBe('Spamhaus accepted the submission of url https://pep.greenvitality.ru/login as "phish".');

		// A later DOMAIN duplicate for greenvitality.ru must NOT adopt the earlier URL fallback receipt!
		const domainDup = await webRoute("other.greenvitality.ru", ["https://other.greenvitality.ru/"]);
		const domainDupApi = spamhausApi(() => new Response(JSON.stringify({ status: 208, message: "submission already reported" }), { status: 208 }));
		await expect(executeProviderSubmission({ routeId: domainDup.route.id, provider: providerWith(domainDupApi.fetch) }))
			.resolves.toMatchObject({ outcome: "submitted" });
		expect(await settled(domainDup.route.id)).toMatchObject({ status: "submitted", confirmationId: null });

		// Conversely, a completed DOMAIN submission must NOT be adopted for a later URL duplicate!
		const primaryDomain = await webRoute("a.domain-only-site.ru", ["https://a.domain-only-site.ru/login"]);
		const primaryApi = spamhausApi(echo(ID("5")));
		await expect(executeProviderSubmission({ routeId: primaryDomain.route.id, provider: providerWith(primaryApi.fetch) }))
			.resolves.toMatchObject({ outcome: "submitted" });
		expect(spamhausReportedObjects((await settled(primaryDomain.route.id)).payload as unknown as Record<string, unknown>)).toEqual(["domain-only-site.ru"]);
		const urlDupOfDomain = await webRoute("a.domain-only-site.ru", ["https://a.domain-only-site.ru/login"]);
		const urlDupApi = spamhausApi((request) => request.url.endsWith("/domain")
			? jsonResponse({ status: 400, message: "invalid domain" }, 400)
			: new Response(JSON.stringify({ status: 208, message: "submission already reported" }), { status: 208 }));
		await expect(executeProviderSubmission({ routeId: urlDupOfDomain.route.id, provider: providerWith(urlDupApi.fetch) }))
			.resolves.toMatchObject({ outcome: "submitted" });
		expect(await settled(urlDupOfDomain.route.id)).toMatchObject({ status: "submitted", confirmationId: null });

		// If the URL fallback is also refused with 400, the route settles as provider_rejected after 2 POSTs total.
		const bothRefused = await webRoute("pep.bad-both.ru", ["https://pep.bad-both.ru/login"]);
		const refusingApi = spamhausApi((request) => jsonResponse(
			{ status: 400, message: request.url.endsWith("/domain") ? "invalid domain address provided" : "invalid url provided" },
			400,
		));
		await expect(executeProviderSubmission({ routeId: bothRefused.route.id, provider: providerWith(refusingApi.fetch) }))
			.resolves.toMatchObject({ outcome: "provider_rejected" });
		expect(refusingApi.posts()).toHaveLength(2);
		expect((await settled(bothRefused.route.id)).failureReason).toContain("invalid url provided");

		// If the URL fallback returns 208 duplicate, it adopts our earlier receipt for that URL.
		const dup = await webRoute("pep.greenvitality.ru", ["https://pep.greenvitality.ru/login"]);
		const dupApi = spamhausApi((request) => request.url.endsWith("/domain")
			? jsonResponse({ status: 400, message: "Invalid domain" }, 400)
			: new Response(JSON.stringify({ status: 208, message: "submission already reported" }), { status: 208 }));
		await expect(executeProviderSubmission({ routeId: dup.route.id, provider: providerWith(dupApi.fetch) }))
			.resolves.toMatchObject({ outcome: "submitted" });
		expect(await settled(dup.route.id)).toMatchObject({ status: "submitted", confirmationId: UUID });

		// If the URL fallback hits HTTP 429, the pre-call marker is released and the job defers.
		const limited = await webRoute("pep.limited-apex.ru", ["https://pep.limited-apex.ru/login"]);
		const limitedApi = spamhausApi((request) => request.url.endsWith("/domain")
			? jsonResponse({ status: 400, message: "invalid domain" }, 400)
			: new Response(JSON.stringify({ status: 429, message: "too many requests" }), { status: 429, headers: { "retry-after": "90" } }));
		const caught = await executeProviderSubmission({ routeId: limited.route.id, provider: providerWith(limitedApi.fetch) }).catch((error: unknown) => error);
		expect(caught).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((caught as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(90_000);
		expect((await settled(limited.route.id)).status).toBe("running");

		// If the URL fallback answer is lost (502), the run already recorded source=url so findSpamhausSubmission recovers ONLY the URL submission.
		const lost = await webRoute("pep.lost-fallback.ru", ["https://pep.lost-fallback.ru/login"]);
		const now = new Date().toISOString();
		const lostApi = spamhausApi((request) => {
			if (request.method === "POST" && request.url.endsWith("/domain")) return jsonResponse({ status: 400, message: "invalid domain" }, 400);
			if (request.method === "POST" && request.url.endsWith("/url")) return new Response("bad gateway", { status: 502 });
			return jsonResponse([
				{ threat_type: "phish", reason: "r", id: ID("7"), submission_type: "domain", source: { object: "lost-fallback.ru" }, listed: null, last_check: null, submission_ts: now },
				{ threat_type: "phish", reason: "r", id: ID("6"), submission_type: "url", source: { object: "pep.lost-fallback.ru/login" }, listed: null, last_check: null, submission_ts: now },
			]);
		});
		const lostProvider = providerWith(lostApi.fetch);
		await expect(executeProviderSubmission({ routeId: lost.route.id, provider: lostProvider })).rejects.toThrow("HTTP 502");
		const lostRun = await AbuseRepository.getLatestProviderRunForRoute(lost.route.id);
		await findProviderReceipt({ runId: lostRun!.id, jobId: 9n, providerFor: () => lostProvider });
		expect(await settled(lost.route.id)).toMatchObject({ status: "submitted", confirmationId: ID("6") });

		// A domain run whose primary POST lost its response (never fell back to URL) must NEVER adopt an unrelated URL entry.
		const domainLostOnlyUrl = await webRoute("pep.domain-lost-only-url.ru", ["https://pep.domain-lost-only-url.ru/login"]);
		const domainLostOnlyUrlApi = spamhausApi((request) => {
			if (request.method === "POST") return new Response("bad gateway", { status: 502 });
			return jsonResponse([
				{ threat_type: "phish", reason: "r", id: ID("2"), submission_type: "url", source: { object: "pep.domain-lost-only-url.ru/login" }, listed: null, last_check: null, submission_ts: now },
			]);
		});
		const domainLostOnlyUrlProvider = providerWith(domainLostOnlyUrlApi.fetch);
		await expect(executeProviderSubmission({ routeId: domainLostOnlyUrl.route.id, provider: domainLostOnlyUrlProvider })).rejects.toThrow("HTTP 502");
		const domainLostOnlyUrlRun = await AbuseRepository.getLatestProviderRunForRoute(domainLostOnlyUrl.route.id);
		expect(await findSpamhausSubmission(
			{ routeId: domainLostOnlyUrl.route.id, runId: domainLostOnlyUrlRun!.id, payload: domainLostOnlyUrlRun!.providerPayload as Record<string, unknown>, sentAt: domainLostOnlyUrlRun!.createdAt },
			{ fetch: domainLostOnlyUrlApi.fetch, environment: ENVIRONMENT },
		)).toBeUndefined();

		// When multiple conflicting candidates match the same submitted identity in submissions/list,
		// leave the conflict unresolved instead of blindly picking the first match.
		const conflict = await webRoute("pep.conflict-apex.ru", ["https://pep.conflict-apex.ru/login"]);
		const conflictApi = spamhausApi((request) => {
			if (request.method === "POST") return new Response("bad gateway", { status: 502 });
			return jsonResponse([
				{ threat_type: "phish", reason: "r", id: ID("1"), submission_type: "domain", source: { object: "conflict-apex.ru" }, listed: null, last_check: null, submission_ts: now },
				{ threat_type: "phish", reason: "r", id: ID("3"), submission_type: "domain", source: { object: "conflict-apex.ru" }, listed: null, last_check: null, submission_ts: now },
			]);
		});
		const conflictProvider = providerWith(conflictApi.fetch);
		await expect(executeProviderSubmission({ routeId: conflict.route.id, provider: conflictProvider })).rejects.toThrow("HTTP 502");
		const conflictRun = await AbuseRepository.getLatestProviderRunForRoute(conflict.route.id);
		expect(await findSpamhausSubmission(
			{ routeId: conflict.route.id, runId: conflictRun!.id, payload: conflictRun!.providerPayload as Record<string, unknown>, sentAt: conflictRun!.createdAt },
			{ fetch: conflictApi.fetch, environment: ENVIRONMENT },
		)).toBeUndefined();

		// Exhaustive recovery guard: if pagination stops early on an undefined/404 page or hits the 50-page cap
		// while pages are still full (100 items), never adopt a single candidate from an unread listing.
		const fillerEntry = (idx: number) => ({
			threat_type: "phish",
			reason: "r",
			id: idx.toString(16).padStart(32, "0"),
			submission_type: "domain",
			source: { object: `other-${idx}.example` },
			listed: null,
			last_check: null,
			submission_ts: now,
		});
		const incomplete = await webRoute("pep.incomplete-scan.ru", ["https://pep.incomplete-scan.ru/login"]);
		const failPostApi = spamhausApi(() => new Response("bad gateway", { status: 502 }));
		await expect(executeProviderSubmission({ routeId: incomplete.route.id, provider: providerWith(failPostApi.fetch) })).rejects.toThrow("HTTP 502");
		const incompleteRun = await AbuseRepository.getLatestProviderRunForRoute(incomplete.route.id);
		const incompleteContext = {
			routeId: incomplete.route.id,
			runId: incompleteRun!.id,
			payload: incompleteRun!.providerPayload as Record<string, unknown>,
			sentAt: incompleteRun!.createdAt,
		};
		const matchingEntry = { threat_type: "phish", reason: "r", id: ID("9"), submission_type: "domain", source: { object: "incomplete-scan.ru" }, listed: null, last_check: null, submission_ts: now };

		// Case A: Page 1 has 100 items including 1 match, page 2 returns 404 (undefined page) -> must return undefined.
		const undefinedPageFetch: FetchLike = async (input) => {
			const page = Number(new URL(String(input)).searchParams.get("page"));
			if (page === 1) return jsonResponse([matchingEntry, ...Array.from({ length: 99 }, (_, i) => fillerEntry(i + 1))]);
			return new Response("not found", { status: 404 });
		};
		expect(await findSpamhausSubmission(incompleteContext, { fetch: undefinedPageFetch, environment: ENVIRONMENT })).toBeUndefined();

		// Case B: All 50 pages are full (100 items each) with 1 match on page 1 -> hits 50-page cap -> must return undefined.
		let pagesFetched = 0;
		const fiftyFullPagesFetch: FetchLike = async (input) => {
			const page = Number(new URL(String(input)).searchParams.get("page"));
			pagesFetched++;
			if (page === 1) return jsonResponse([matchingEntry, ...Array.from({ length: 99 }, (_, i) => fillerEntry(i + 1))]);
			return jsonResponse(Array.from({ length: 100 }, (_, i) => fillerEntry(page * 1000 + i)));
		};
		expect(await findSpamhausSubmission(incompleteContext, { fetch: fiftyFullPagesFetch, environment: ENVIRONMENT })).toBeUndefined();
		expect(pagesFetched).toBe(50);

		// Case C: Page 1 has 100 items including 1 match, page 2 is a short page (< 100 items) with no conflict -> exhaustive, adopts match!
		const exhaustiveFetch: FetchLike = async (input) => {
			const page = Number(new URL(String(input)).searchParams.get("page"));
			if (page === 1) return jsonResponse([matchingEntry, ...Array.from({ length: 99 }, (_, i) => fillerEntry(i + 1))]);
			return jsonResponse([fillerEntry(2001)]);
		};
		expect(await findSpamhausSubmission(incompleteContext, { fetch: exhaustiveFetch, environment: ENVIRONMENT }))
			.toMatchObject({ confirmationId: ID("9") });
	});

	test("HTTP 429 still defers with ProviderSubmissionRetryLaterError when reading the 429 body stream fails", async () => {
		const { route } = await webRoute("broken-429-body.com", ["https://broken-429-body.com/"]);
		const broken429 = () => ({
			ok: false,
			status: 429,
			headers: new Headers({ "retry-after": "150" }),
			text: async () => { throw new TypeError("terminated"); },
		}) as unknown as Response;
		const caught = await executeProviderSubmission({ routeId: route.id, provider: providerWith(async () => broken429()) }).catch((error: unknown) => error);
		expect(caught).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((caught as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(150_000);
		expect((await settled(route.id)).status).toBe("running");
	});

	test("a rate limit files the same run later, after Spamhaus's Retry-After", async () => {
		const { route } = await webRoute("limited-kit.com", ["https://limited-kit.com/"]);
		const api = spamhausApi((request, index) => index === 0 ? new Response(JSON.stringify({ status: 429, message: "too many requests" }), { status: 429, headers: { "retry-after": "120" } }) : echo(ID("d"))(request));
		const error = await executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) }).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((error as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(120_000);
		expect((await settled(route.id)).status).not.toBe("submitted");
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) })).resolves.toMatchObject({ outcome: "submitted" });
		expect(await settled(route.id)).toMatchObject({ status: "submitted", confirmationId: ID("d") });
		expect(api.posts()).toHaveLength(2);
	});

	test("accepts hyphenated UUID and 32-hex submission IDs in both submission answers and list recovery", async () => {
		for (const [returnedId, expectedId] of [
			[UUID, UUID],
			[UUID.toUpperCase(), UUID],
			["90139095551746eb9920d272244ce5f8", "90139095551746eb9920d272244ce5f8"],
		] as const) {
			const { route } = await webRoute("uuid-kit.com", ["https://uuid-kit.com/login"]);
			const api = spamhausApi(echo(returnedId));
			await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) }), returnedId).resolves.toMatchObject({ outcome: "submitted" });
			expect(await settled(route.id), returnedId).toMatchObject({ status: "submitted", confirmationId: expectedId });
		}

		// Recovery through `submissions/list` also accepts UUID receipts.
		const { route } = await webRoute("uuid-lost-kit.com", ["https://uuid-lost-kit.com/login"]);
		const now = new Date().toISOString();
		const api = spamhausApi((request) => request.method === "POST"
			? new Response("bad gateway", { status: 502 })
			: jsonResponse([{ threat_type: "phish", reason: "r", id: UUID.toUpperCase(), submission_type: "domain", source: { object: "uuid-lost-kit.com" }, listed: null, last_check: null, submission_ts: now }]));
		const provider = providerWith(api.fetch);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).rejects.toThrow("HTTP 502");
		const run = await AbuseRepository.getLatestProviderRunForRoute(route.id);
		await findProviderReceipt({ runId: run!.id, jobId: 2n, providerFor: () => provider });
		expect(await settled(route.id)).toMatchObject({ status: "submitted", confirmationId: UUID });
	});

	test("an invalid or missing submission id reports the id detail without echoing the reason, keeping one error fingerprint", async () => {
		const errors: string[] = [];
		for (const [target, badResponse] of [
			["first-bad-id.com", (request: Request) => jsonResponse({ ...request.body, id: "sub-10001", submission_type: "domain" })],
			["second-bad-id.org", (request: Request) => jsonResponse({ ...request.body, id: "sub-99999", submission_type: "domain" })],
		] as const) {
			const { route } = await webRoute(target, [`https://${target}/login`]);
			const api = spamhausApi(badResponse);
			const caught = await executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) }).catch((error: unknown) => error);
			expect(caught).toBeInstanceOf(Error);
			const message = (caught as Error).message;
			expect(message).toContain('unexpected id "sub-');
			expect(message).not.toContain(target);
			expect(message).not.toContain("Reported URLs");
			errors.push(message);
		}
		const fp = (message: string) => computeErrorFingerprint({ source: "provider", category: "unknown_external_state", providerKey: "spamhaus", message });
		expect(fp(errors[0]!)).toBe(fp(errors[1]!));

		// Missing id, non-string id, and non-JSON 200 each produce a concise diagnostic without reason text.
		for (const [response, expected] of [
			[jsonResponse({ threat_type: "phish", reason: "x".repeat(800), source: { object: "a.com" } }), "missing id (keys: reason, source, threat_type)"],
			[jsonResponse({ threat_type: "phish", reason: "x".repeat(800), id: null }), "unexpected id type null"],
			[jsonResponse({ threat_type: "phish", reason: "x".repeat(800), id: 42 }), "unexpected id type number"],
			[new Response("<html>ok</html>", { status: 200 }), "non-JSON body (<html>ok</html>)"],
		] as const) {
			const { route } = await webRoute("malformed-id-kit.com", ["https://malformed-id-kit.com/"]);
			const api = spamhausApi(() => response);
			await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) })).rejects.toThrow(expected);
		}
	});

	test("a lost answer is found in the submission list by its object since the run began, and never filed twice", async () => {
		const { route } = await webRoute("lost-answer-kit.com", ["https://lost-answer-kit.com/login"]);
		const entry = (id: string, kind: string, object: string, at: string) => ({ threat_type: "phish", reason: "r", id, submission_type: kind, source: { object }, listed: null, last_check: null, submission_ts: at });
		const now = new Date().toISOString();
		const api = spamhausApi((request) => {
			if (request.method === "POST") return new Response("bad gateway", { status: 502 });
			const page = new URL(request.url).searchParams.get("page");
			if (page === "1") {
				return jsonResponse([
					// Unrelated, an older submission of the same domain (before this run), and the same name as another kind.
					...Array.from({ length: 97 }, (_, index) => entry(index.toString(16).padStart(64, "0"), "url", `https://other-${index}.com/`, now)),
					entry(ID("e"), "domain", "lost-answer-kit.com", "2020-01-01T00:00:00Z"),
					entry(ID("f"), "url", "lost-answer-kit.com", now),
					{ id: "not-a-receipt", submission_type: "domain", source: { object: "lost-answer-kit.com" }, submission_ts: now },
				]);
			}
			return jsonResponse(page === "2" ? [entry(ID("9"), "domain", "LOST-ANSWER-KIT.com", now)] : []);
		});
		const provider = providerWith(api.fetch);
		await expect(executeProviderSubmission({ routeId: route.id, provider })).rejects.toThrow("HTTP 502");
		expect((await settled(route.id)).status).toBe("unknown_external_state");
		const run = await AbuseRepository.getLatestProviderRunForRoute(route.id);
		await findProviderReceipt({ runId: run!.id, jobId: 1n, providerFor: () => provider });
		expect(await settled(route.id)).toMatchObject({ status: "submitted", confirmationId: ID("9") });
		expect(api.posts()).toHaveLength(1);
		expect(api.requests.filter((request) => request.method === "GET").every((request) => request.authorization === `Bearer ${KEY}`)).toBe(true);
	});

	test("a route pinned while the key was set goes to a person once it is gone, with nothing sent", async () => {
		const { route } = await webRoute("keyless-kit.com", ["https://keyless-kit.com/"]);
		const api = spamhausApi(echo(ID("1")));
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch, {}) })).resolves.toMatchObject({ outcome: "needs_human" });
		expect((await settled(route.id)).failureReason).toContain("SPAMHAUS_SUBMISSION_API_KEY");
		expect(api.requests).toHaveLength(0);
	});

	test("a report Spamhaus has no threat type for (malware) is not submitted", async () => {
		const malware = await routeFixture({ mailbox: { supplemental: SPAMHAUS_PROVIDER.key }, providerName: "Spamhaus", target: "payload-host.com", observedUrls: ["https://payload-host.com/a.exe"], allegationCategory: "malware" });
		const api = spamhausApi(echo(ID("5")));
		await expect(executeProviderSubmission({ routeId: malware.route.id, provider: providerWith(api.fetch) })).resolves.toEqual({ outcome: "insufficient_evidence", reason: "spamhaus_has_no_threat_type_for_malware" });
		expect(api.requests).toHaveLength(0);
	});

	test("routes go to Spamhaus only while the deployment has a key", () => {
		const web = { targetType: "domain" as const, observedUrls: ["https://kit.onrender.com/"] };
		const keys = () => listSupplementalProviderSubmissionProvidersForTarget(web).map((provider) => provider.definition.key);
		delete process.env.SPAMHAUS_SUBMISSION_API_KEY;
		expect(keys()).not.toContain("spamhaus");
		expect(getProviderSubmissionProvider("spamhaus")?.available?.()).toBe(false);
		process.env.SPAMHAUS_SUBMISSION_API_KEY = KEY;
		expect(keys()).toContain("spamhaus");
		expect(listSupplementalProviderSubmissionProvidersForTarget({ targetType: "ip", observedUrls: ["http://45.33.32.156/"] }).map((provider) => provider.definition.key)).toContain("spamhaus");
		// A web target nobody saw serve a page is no submission.
		expect(listSupplementalProviderSubmissionProvidersForTarget({ targetType: "domain", observedUrls: [] }).map((provider) => provider.definition.key)).not.toContain("spamhaus");
		// Malware and other unsupported allegations are skipped at resolution instead of creating dead insufficient_evidence routes.
		expect(getProviderSubmissionProvider("spamhaus")?.allegationCategories).toEqual(["phishing", "impersonation", "fraud"]);
		expect(listSupplementalProviderSubmissionProvidersForTarget({ targetType: "domain", observedUrls: ["https://macmole.fit/"], allegationCategory: "malware" }).map((provider) => provider.definition.key)).not.toContain("spamhaus");
		expect(listSupplementalProviderSubmissionProvidersForTarget({ targetType: "domain", observedUrls: ["https://kit.onrender.com/"], allegationCategory: "phishing" }).map((provider) => provider.definition.key)).toContain("spamhaus");
		expect(listSupplementalProviderSubmissionProvidersForTarget({ targetType: "email", observedUrls: [], allegationCategory: "fraud" }).map((provider) => provider.definition.key)).not.toContain("spamhaus");
	});
});

describe("Spamhaus email submissions", () => {
	async function emailRoute(eml: string, submissionId: bigint) {
		process.env.SPAMHAUS_SUBMISSION_API_KEY = KEY;
		await SubmissionsEntity.create({ id: submissionId, kind: "email", data: { kind: "email" }, dedupeKey: `spamhaus-mail-${submissionId.toString()}` });
		const report = await reportConfirmedEmailPhishing({ submissionId, analysisText: "A phishing email impersonating a bank.", redactedEml: eml, reporter: {} });
		const [target] = await AbuseRepository.listTargets(report.reportId);
		const resolved = await resolveAbuseTarget(target!);
		expect(resolved.routes.map((route) => route.providerRegistryKey).sort()).toEqual(["netcraft_mail", "spamhaus"]);
		return AbuseRepository.upsertResolvedRoute(target!.id, resolved.routes.find((route) => route.providerRegistryKey === "spamhaus")!);
	}

	test("the recipient-redacted message is filed as it is stored", async () => {
		const eml = "From: Bank <notice@examplebank-verify.com>\r\nTo: [redacted]\r\nSubject: Verify your account\r\n\r\nhttps://secure-login.examplebank-verify.com/\r\n";
		const route = await emailRoute(eml, 371157972019056901n);
		const api = spamhausApi(echo(ID("2")));
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) })).resolves.toMatchObject({ outcome: "submitted" });
		expect(api.requests).toHaveLength(1);
		expect(api.requests[0]!.url).toBe("https://submit.spamhaus.org/portal/api/v1/submissions/add/email");
		expect(api.requests[0]!.body).toMatchObject({ threat_type: "phish", source: { object: eml } });
		expect(api.requests[0]!.body!.reason).toContain("email is being submitted");
		const result = await settled(route.id);
		expect(result).toMatchObject({ status: "submitted", confirmationId: ID("2") });
		// The draft pins the message; its bytes stay in the evidence artifact.
		expect(JSON.stringify(result.payload)).not.toContain("Verify your account");
	});

	test("'already reported' for a message adopts the receipt of our earlier submission of the same message", async () => {
		const eml = "From: Bank <notice@examplebank-verify.com>\r\nTo: [redacted]\r\nSubject: Same lure\r\n\r\nbody\r\n";
		const first = await emailRoute(eml, 371157972019056903n);
		const api = spamhausApi((request, index) => index === 0 ? echo(ID("4"))(request) : new Response(JSON.stringify({ status: 208, message: "submission already reported" }), { status: 208 }));
		await executeProviderSubmission({ routeId: first.id, provider: providerWith(api.fetch) });
		const second = await emailRoute(eml, 371157972019056904n);
		await expect(executeProviderSubmission({ routeId: second.id, provider: providerWith(api.fetch) })).resolves.toMatchObject({ outcome: "submitted" });
		expect(await settled(second.id)).toMatchObject({ status: "submitted", confirmationId: ID("4") });
		expect(api.posts()).toHaveLength(2);
	});

	test("a message above Spamhaus's 150 KB is not submitted", async () => {
		const eml = `From: a@examplebank-verify.com\r\nSubject: x\r\n\r\n${"x".repeat(150_001)}`;
		const route = await emailRoute(eml, 371157972019056902n);
		const api = spamhausApi(echo(ID("3")));
		await expect(executeProviderSubmission({ routeId: route.id, provider: providerWith(api.fetch) })).resolves.toEqual({ outcome: "insufficient_evidence", reason: "spamhaus_message_exceeds_150_kb" });
		expect(api.requests).toHaveLength(0);
	});
});

describe("canary values", () => {
	const CANARY_EMAIL = "lena.hofmann.k7q2@example-canary.org";
	const CANARY_PASSWORD = "Zq8!vRm2#pLx";
	const CANARY_CARD = "4539 1488 0343 6467";
	const steps: WebsiteAccessStep[] = [
		{ actor: "agent", pageUrl: "https://kit.onrender.com/login", action: "type", field: "Email", value: CANARY_EMAIL, synthetic: "email", at: "2026-12-01T10:00:00Z" },
		{ actor: "agent", pageUrl: "https://kit.onrender.com/login", action: "type", field: "Password", value: CANARY_PASSWORD, synthetic: "password", at: "2026-12-01T10:00:01Z" },
		{ actor: "agent", pageUrl: "https://kit.onrender.com/card", action: "type", field: "Card number", value: CANARY_CARD, synthetic: "card", at: "2026-12-01T10:00:02Z" },
		{ actor: "agent", pageUrl: "https://kit.onrender.com/card", action: "click", field: "Continue", at: "2026-12-01T10:00:03Z" },
	];
	const withSteps = async (routeId: bigint) => ({ ...await routeContext(routeId), accessSteps: steps });

	test("the values our visit typed into the kit never reach Spamhaus, though a provider's desk gets them as reproduction steps", async () => {
		const { route } = await webRoute("kit.onrender.com", ["https://kit.onrender.com/login", "https://kit.onrender.com/card"]);
		const preparation = await spamhausDraft.prepare({ routeId: route.id, payload: {} }, { loadRouteContext: withSteps });
		expect(preparation.outcome).toBe("ready");
		const text = JSON.stringify(preparation);
		// A provider's desk does get them, as reproduction steps: the canaries are where a leak would come from.
		expect(makeNetcraftReason({ target: "kit.onrender.com", observedUrls: ["https://kit.onrender.com/login"], description: "A login page.", accessSteps: steps })).toContain(CANARY_EMAIL);
		const preview = getProviderSubmissionProvider("spamhaus")!.buildReportPreview!({ target: "kit.onrender.com", observedUrls: ["https://kit.onrender.com/login"], description: "A login page.", accessSteps: steps, caseUrl: "https://phishing.support/c/1" })!;
		for (const canary of [CANARY_EMAIL, CANARY_PASSWORD, CANARY_CARD, "lena.hofmann", "Zq8", "4539"]) {
			expect(text).not.toContain(canary);
			expect(preview).not.toContain(canary);
		}
	});
});
