import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../../../db";
import { useTemporaryDatabase } from "../../../db/test_helpers";
import { validateAbuseReportRequest } from "../../contracts";
import { AbuseRepository } from "../../repository";
import { jobs, abuseProviderRuns } from "../../schema";
import { ensureCorrespondencePolls, pollProviderCorrespondence } from "../../worker/correspondence";
import { parseCloudflareOriginDisclosure } from "../../origin/disclosure";
import { nextCorrespondencePollDelayMs } from "../../worker/schedule";
import { unescapeHtml } from "../../../util/html";
import { cloudflareApiConfig } from "./api";
import { cloudflareLoginSessions } from "./session";
import { sqliteLoginSessionStore } from "../login_session/store";
import { fetchCloudflareCorrespondence } from "./submission";
import { jsonResponse } from "../kit/testing";
import { ProviderSubmissionRetryLaterError } from "../submission_contracts";

const ACCOUNT_ID = "b9077acfb4ef45e0f94b0f52c06c289a";
const environment = { ABUSE_CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID, ABUSE_CLOUDFLARE_LOGIN_EMAIL: "operator@example.com", ABUSE_CLOUDFLARE_LOGIN_PASSWORD: "test-password" };
const session = { id: "old-atok", atok: "old-atok", vses2: "cookie", expiresAt: Date.now() + 86_400_000 };
const fresh = { ...session, id: "fresh-atok", atok: "fresh-atok" };
const base = `https://dash.cloudflare.com/api/v4/accounts/${ACCOUNT_ID}/abuse-reports/submitted/ddfb9a8d1137a9e7`;

/** The two emails production's report ddfb9a8d1137a9e7 received, as the API returned them. */
const emailsPage = {
	result: {
		emails: [
			{ id: "60f11347-8c97-47b5-8df9-7a1a5215c8f4", subject: "[ddfb9a8d1137a9e7]: Response to your Phishing report", body: "We have restricted access to the reported URL(s).", recipient: "support@phishing.support", sent_at: "2026-10-23T15:20:31.438982Z" },
			{ id: "7587b571-c118-4ea4-ac4f-a8b76b4566c4", subject: "ddfb9a8d1137a9e7: Abuse Report Confirmation", body: "Cloudflare received your Phishing report.", recipient: "support@phishing.support", sent_at: "2026-10-23T15:13:08.245784Z" },
		],
	},
	success: true,
	result_info: { page: 1, per_page: 100, count: 2, total_count: 2, total_pages: 1 },
};
const detail = { result: { id: "ddfb9a8d1137a9e7", status: "accepted", denial_reason: null }, success: true };

describe("Cloudflare submitted-report correspondence", () => {
	test("reads the report status and every delivered email with GET requests only", async () => {
		const requests: Array<{ url: string; method?: string; atok?: string }> = [];
		const result = await fetchCloudflareCorrespondence({ confirmationId: "ddfb9a8d1137a9e7" }, {
			environment,
			getSession: async () => session,
			fetch: async (url, init) => {
				requests.push({ url: String(url), method: init?.method, atok: (init?.headers as Record<string, string>)["x-atok"] });
				return jsonResponse(String(url).includes("/emails") ? emailsPage : detail);
			},
		});
		expect(requests).toEqual([
			{ url: base, method: "GET", atok: "old-atok" },
			{ url: `${base}/emails?page=1&per_page=100`, method: "GET", atok: "old-atok" },
		]);
		expect(result.status).toEqual({ state: "accepted" });
		expect(result.messages.map(({ id, sentAt }) => ({ id, sentAt: sentAt.toISOString() }))).toEqual([
			{ id: "60f11347-8c97-47b5-8df9-7a1a5215c8f4", sentAt: "2026-10-23T15:20:31.438Z" },
			{ id: "7587b571-c118-4ea4-ac4f-a8b76b4566c4", sentAt: "2026-10-23T15:13:08.245Z" },
		]);
	});

	test("logs in once more only after an explicit expired-session response", async () => {
		let logins = 0;
		const result = await fetchCloudflareCorrespondence({ confirmationId: "ddfb9a8d1137a9e7" }, {
			environment,
			getSession: async (_config, options) => { logins++; return options?.expiredSession ? fresh : session; },
			fetch: async (url, init) => (init?.headers as Record<string, string>)["x-atok"] === "old-atok"
				? jsonResponse({ result: "error", err_code: 9300 }, 403)
				: jsonResponse(String(url).includes("/emails") ? emailsPage : { ...detail, result: { ...detail.result, status: "denied", denial_reason: "Not phishing" } }),
		});
		expect(logins).toBe(2);
		expect(result.status).toEqual({ state: "denied", detail: "Not phishing" });
	});

	test("a report Cloudflare no longer has is final and removed, without reading its emails", async () => {
		const requests: string[] = [];
		const result = await fetchCloudflareCorrespondence({ confirmationId: "ddfb9a8d1137a9e7" }, {
			environment,
			getSession: async () => session,
			fetch: async (url) => {
				requests.push(String(url));
				return jsonResponse({ result: null, success: false, errors: [{ code: 10000, message: "failed to get submitted abuse report" }] }, 404);
			},
		});
		expect(requests).toEqual([base]);
		expect(result).toEqual({ messages: [], status: { state: "removed", detail: "Cloudflare no longer lists this report (HTTP 404: failed to get submitted abuse report)." }, final: true });
	});

	test("other failed reads stay retryable errors, and HTTP 429 defers via ProviderSubmissionRetryLaterError", async () => {
		await expect(fetchCloudflareCorrespondence({ confirmationId: "ddfb9a8d1137a9e7" }, {
			environment,
			getSession: async () => session,
			fetch: async () => jsonResponse({ success: false, errors: [{ message: "internal" }] }, 500),
		})).rejects.toThrow("HTTP 500: internal");

		const limited = await fetchCloudflareCorrespondence({ confirmationId: "ddfb9a8d1137a9e7" }, {
			environment,
			getSession: async () => session,
			fetch: async () => new Response(JSON.stringify({ success: false, errors: [{ message: "rate limited" }] }), { status: 429, headers: { "retry-after": "300" } }),
		}).catch((error: unknown) => error);
		expect(limited).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((limited as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(300_000);

		const brokenLimited = await fetchCloudflareCorrespondence({ confirmationId: "ddfb9a8d1137a9e7" }, {
			environment,
			getSession: async () => session,
			fetch: async () => ({
				status: 429,
				headers: new Headers({ "retry-after": "120" }),
				text: async () => { throw new TypeError("stream aborted"); },
			}) as unknown as Response,
		}).catch((error: unknown) => error);
		expect(brokenLimited).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((brokenLimited as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(120_000);
	});

	test("rejects a receipt that is not a submitted-report ID before any request", async () => {
		await expect(fetchCloudflareCorrespondence({ confirmationId: "../../user" }, {
			environment,
			getSession: async () => session,
			fetch: async () => { throw new Error("must not request"); },
		})).rejects.toThrow("not a submitted-report ID");
	});
});

describe("Cloudflare correspondence polling", () => {
	useTemporaryDatabase();
	const originalEnvironment = { ...process.env };
	afterEach(() => {
		for (const key of Object.keys(environment)) {
			if (originalEnvironment[key] === undefined) delete process.env[key];
			else process.env[key] = originalEnvironment[key];
		}
		globalThis.fetch = originalFetch;
	});
	const originalFetch = globalThis.fetch;

	async function submittedCloudflareRoute(submittedDaysAgo = 0) {
		const request = await validateAbuseReportRequest({ targets: ["satin-alerts-kennedy-scenic.trycloudflare.com"], allegationCategory: "phishing", description: "Payment kit." });
		const report = await AbuseRepository.createReport({ request, reporter: {} });
		const [target] = await AbuseRepository.listTargets(report.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "provider:cloudflare", providerRegistryKey: "cloudflare", providerDisplayName: "Cloudflare Abuse",
			routeType: "provider_submission", resolverProvenance: { source: "test" }, resolutionSnapshot: { source: "test" }, status: "verified",
		});
		const run = await AbuseRepository.createProviderRun({ routeId: route.id, providerPayload: {}, correlationKey: `cf:${route.id.toString()}` });
		await AbuseRepository.settleProviderRun({ runId: run.id, executionStatus: "completed", routeStatus: "submitted", confirmationId: "ddfb9a8d1137a9e7", submittedTargets: ["satin-alerts-kennedy-scenic.trycloudflare.com"] });
		if (submittedDaysAgo) {
			(await getDb()).update(abuseProviderRuns).set({ createdAt: new Date(Date.now() - submittedDaysAgo * 86_400_000) }).where(eq(abuseProviderRuns.id, run.id)).run();
		}
		return { reportId: report.reportId, route };
	}

	async function pollJobs(routeId: bigint) {
		return (await getDb()).select().from(jobs).where(eq(jobs.routeId, routeId)).all().filter((job) => job.jobType === "poll_provider_correspondence");
	}

	test("a denied review queues exactly one decision follow-up, however often it is polled", async () => {
		Object.assign(process.env, environment);
		await sqliteLoginSessionStore.writeSession(cloudflareLoginSessions.key(cloudflareApiConfig(environment)), session, session.expiresAt);
		const denied = { ...detail, result: { ...detail.result, status: "denied", denial_reason: "no_abuse_found" } };
		globalThis.fetch = (async (url: string) => jsonResponse(String(url).includes("/emails") ? emailsPage : denied)) as typeof fetch;
		const { route } = await submittedCloudflareRoute();
		await pollProviderCorrespondence({ routeId: route.id, jobId: 1n });
		await pollProviderCorrespondence({ routeId: route.id, jobId: 2n });
		const followUps = (await getDb()).select().from(jobs).where(eq(jobs.routeId, route.id)).all().filter((job) => job.jobType === "follow_up_provider_decision");
		expect(followUps).toHaveLength(1);
		expect(followUps[0]).toMatchObject({ payload: { state: "denied", detail: "no_abuse_found" }, dedupeKey: `decision-follow-up:${route.id.toString()}:denied` });
		// The denial is recorded as the provider's rejection; each email as the decision its text states, its receipt as none.
		const mail = (await AbuseRepository.listMailForReport(route.reportId)).filter((message) => message.routeId === route.id);
		expect(mail.map(({ subject, classification }) => ({ subject, classification }))).toEqual(expect.arrayContaining([
			{ subject: "ddfb9a8d1137a9e7: Abuse Report Confirmation", classification: null },
			{ subject: "[ddfb9a8d1137a9e7]: Response to your Phishing report", classification: "action_taken" },
			{ subject: "Report status: denied", classification: "rejected" },
		]));
		expect(mail).toHaveLength(3);
	});

	test("records Cloudflare's emails and status once, then schedules the next hourly read", async () => {
		Object.assign(process.env, environment);
		await sqliteLoginSessionStore.writeSession(cloudflareLoginSessions.key(cloudflareApiConfig(environment)), session, session.expiresAt);
		globalThis.fetch = (async (url: string) => jsonResponse(String(url).includes("/emails") ? emailsPage : detail)) as typeof fetch;
		const { reportId, route } = await submittedCloudflareRoute();
		await ensureCorrespondencePolls();
		const [first] = await pollJobs(route.id);
		expect(first).toMatchObject({ status: "queued" });

		await pollProviderCorrespondence({ routeId: route.id, jobId: first!.id });
		await pollProviderCorrespondence({ routeId: route.id, jobId: first!.id });
		const mail = (await AbuseRepository.listMailForReport(reportId)).filter((message) => message.routeId === route.id);
		expect(mail.map(({ kind, subject, classification }) => ({ kind, subject, classification }))).toEqual([
			{ kind: "provider_api", subject: "ddfb9a8d1137a9e7: Abuse Report Confirmation", classification: null },
			{ kind: "provider_api", subject: "[ddfb9a8d1137a9e7]: Response to your Phishing report", classification: "action_taken" },
			{ kind: "provider_api", subject: "Report status: accepted", classification: "acknowledged" },
		]);
		const queued = (await pollJobs(route.id)).filter((job) => job.id !== first!.id);
		expect(queued).toHaveLength(1);
		// Read again a minute after submitting: Cloudflare's emails arrive within seconds.
		expect(queued[0]!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
		expect(queued[0]!.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
	});

	test("every route keeps its own status record when several reach the same state", async () => {
		// Production 2026-11-16: status records were keyed by state alone, so of 36 submitted
		// Cloudflare routes only the first to be accepted, denied or submitted got one, and
		// Eranet's "process completed" for keychainagent.pro was dropped the same way.
		Object.assign(process.env, environment);
		await sqliteLoginSessionStore.writeSession(cloudflareLoginSessions.key(cloudflareApiConfig(environment)), session, session.expiresAt);
		globalThis.fetch = (async (url: string) => jsonResponse(String(url).includes("/emails") ? emailsPage : detail)) as typeof fetch;
		const first = await submittedCloudflareRoute();
		const second = await submittedCloudflareRoute();
		await pollProviderCorrespondence({ routeId: first.route.id, jobId: 1n });
		await pollProviderCorrespondence({ routeId: second.route.id, jobId: 2n });
		await pollProviderCorrespondence({ routeId: second.route.id, jobId: 3n });
		for (const { reportId, route } of [first, second]) {
			const statuses = (await AbuseRepository.listMailForReport(reportId)).filter((message) => message.routeId === route.id && message.subject === "Report status: accepted");
			expect(statuses.map(({ correlationKey }) => correlationKey)).toEqual([`provider-api:cloudflare:status:${route.id.toString()}:accepted`]);
		}
	});

	test("every change of review state is recorded, a return to an earlier one too, and the latest is the verdict", async () => {
		Object.assign(process.env, environment);
		await sqliteLoginSessionStore.writeSession(cloudflareLoginSessions.key(cloudflareApiConfig(environment)), session, session.expiresAt);
		let state = "accepted";
		globalThis.fetch = (async (url: string) => jsonResponse(String(url).includes("/emails") ? { result: { emails: [] }, success: true } : { ...detail, result: { ...detail.result, status: state } })) as typeof fetch;
		const { reportId, route } = await submittedCloudflareRoute();
		for (const next of ["accepted", "accepted", "denied", "denied", "accepted"]) {
			state = next;
			await pollProviderCorrespondence({ routeId: route.id, jobId: 1n });
		}
		const statuses = (await AbuseRepository.listMailForReport(reportId)).filter((message) => message.routeId === route.id).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
		expect(statuses.map(({ subject, classification }) => [subject, classification])).toEqual([
			["Report status: accepted", "acknowledged"],
			["Report status: denied", "rejected"],
			["Report status: accepted", "acknowledged"],
		]);
		expect(statuses[0]!.correlationKey).toBe(`provider-api:cloudflare:status:${route.id.toString()}:accepted`);
		expect(statuses[2]!.correlationKey).toMatch(new RegExp(`^provider-api:cloudflare:status:${route.id.toString()}:accepted:\\d+$`));
	});

	test("reads soon after submitting, then steps back from 2h to 48h", () => {
		const minute = 60_000;
		expect(nextCorrespondencePollDelayMs(0)).toBe(minute);
		expect(nextCorrespondencePollDelayMs(2_000)).toBe(minute - 2_000);
		expect(nextCorrespondencePollDelayMs(minute)).toBe(4 * minute);
		expect(nextCorrespondencePollDelayMs(5 * minute + 1)).toBe(10 * minute - 1);
		expect(nextCorrespondencePollDelayMs(15 * minute)).toBe(2 * 60 * minute);
		expect(nextCorrespondencePollDelayMs(23 * 60 * minute)).toBe(6 * 60 * minute);
		expect(nextCorrespondencePollDelayMs(3 * 24 * 60 * minute)).toBe(12 * 60 * minute);
		expect(nextCorrespondencePollDelayMs(10 * 24 * 60 * minute)).toBe(48 * 60 * minute);
		// A clock that runs behind the run's creation time never schedules in the past or too late.
		expect(nextCorrespondencePollDelayMs(-5_000)).toBe(minute);
	});

	test("stops polling a report submitted more than 30 days ago", async () => {
		const { route } = await submittedCloudflareRoute(31);
		await ensureCorrespondencePolls();
		expect(await pollJobs(route.id)).toEqual([]);
	});

	test("names the disclosed host as Cloudflare wrote it, without its HTML escapes", async () => {
		// Production report c666c757e287432d (assistdeparments-x.com), 2026-11-11, as the API returned it.
		const disclosure = "Cloudflare received your Phishing report regarding: assistdeparments-x[.]com.\n\nThe host for the reported domain is:\nSKN-NETWORK-1 - SKN Subnet &amp; Telecom Ltd, KN\nabuse@skntelecom.com\n\nYou may use this information to follow up directly with the hosting provider.\n\nPage text that shows it: &#34;Email or username&#34;. &lt;b&gt; &#x27;x&#x27; &unknown; &#0; &#xD800;";
		const page = { ...emailsPage, result: { emails: [{ ...emailsPage.result.emails[0], subject: "Response &amp; review", body: disclosure }] } };
		const result = await fetchCloudflareCorrespondence({ confirmationId: "ddfb9a8d1137a9e7" }, {
			environment,
			getSession: async () => session,
			fetch: async (url) => jsonResponse(String(url).includes("/emails") ? page : detail),
		});
		const [message] = result.messages;
		expect(message!.subject).toBe("Response & review");
		expect(message!.body).toContain("SKN-NETWORK-1 - SKN Subnet & Telecom Ltd, KN");
		// Unknown names, NUL and lone surrogates stay as written.
		expect(message!.body).toEndWith(`Page text that shows it: "Email or username". <b> 'x' &unknown; &#0; &#xD800;`);
		expect(parseCloudflareOriginDisclosure(message!.body)).toEqual({ recipient: "abuse@skntelecom.com", providerLabel: "SKN-NETWORK-1 - SKN Subnet & Telecom Ltd, KN" });
		// Unescaped once: an escaped escape stays an escape.
		expect(unescapeHtml("&amp;amp; &amp;#34;")).toBe("&amp; &#34;");
	});

	test("immediately queues one origin-host follow-up for a newly recorded disclosure", async () => {
		Object.assign(process.env, environment);
		await sqliteLoginSessionStore.writeSession(cloudflareLoginSessions.key(cloudflareApiConfig(environment)), session, session.expiresAt);
		const hostPage = {
			...emailsPage,
			result: {
				emails: [{
					...emailsPage.result.emails[0],
					body: "The host for the reported domain is:\nabuse@hosting.example\nYou may use this information to follow up directly with the hosting provider.",
				}],
			},
		};
		globalThis.fetch = (async (url: string) => jsonResponse(String(url).includes("/emails") ? hostPage : detail)) as typeof fetch;
		const { reportId, route } = await submittedCloudflareRoute();
		await ensureCorrespondencePolls();
		const [first] = await pollJobs(route.id);
		await pollProviderCorrespondence({ routeId: route.id, jobId: first!.id });
		await pollProviderCorrespondence({ routeId: route.id, jobId: first!.id });
		const queuedJobs = (await getDb()).select().from(jobs).where(eq(jobs.reportId, reportId)).all();
		expect(queuedJobs.filter(({ jobType }) => jobType === "report_origin_host")).toHaveLength(1);
	});
});
