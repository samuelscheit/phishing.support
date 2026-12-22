import { describe, expect, test } from "bun:test";
import { and, eq, ne } from "drizzle-orm";

import { getDb } from "../../db";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { BrowserUnavailableError } from "../../browser/fabric";
import { validateAbuseReportRequest } from "../contracts";
import { BrowserFormError } from "../providers/kit/browser_form";
import { ProviderSubmissionRetryLaterError } from "../providers/submission_contracts";
import { LlmRateLimitedError } from "../../openai/rate_limit";
import type { ProductionErrorInput } from "../../monitoring";
import { ProviderLoginError, ProviderLoginUnavailableError } from "../providers/login_session/session";
import { AbuseRepository } from "../repository";
import { replaceQueuedJob } from "../persistence/jobs";
import { abuseEvents, jobs, type JobType } from "../schema";
import { WebsiteVisitPendingError } from "../../website/visit_queue/queue";
import { AbuseWorker } from "./index";
import { JOB_WAIT_LIMIT_MS, browserWaitDelayMs, MAX_RETRIES, waitedMsOf } from "./retry";

useTemporaryDatabase();

const HOUR = 3_600_000;
const relayFull = () => new BrowserUnavailableError(new Error("connectOverCDP: WebSocket error: 503 Service Unavailable"));
/** The wrappers the providers put around a missing browser, as they reach the worker. */
const WRAPPED: Record<string, () => Error> = {
	bare: relayFull,
	"browser form": () => new BrowserFormError("browser", "GoDaddy: no browser was available", { cause: relayFull() }),
	login: () => new ProviderLoginError("Cloudflare dashboard", "no browser was available", { cause: relayFull() }),
};

let sequence = 0;

/** A provider-submission route whose run is `starting` (claimed, before its marker), and a job of `jobType` for it. */
async function routeWithJob(jobType: JobType, routeStatus: "running" | "submitted" = "running") {
	sequence += 1;
	const target_ = `browser-wait-${sequence}.example.com`;
	const request = await validateAbuseReportRequest({
		targets: [target_],
		allegationCategory: "phishing",
		description: "A credential-harvesting page impersonates the protected brand.",
		observedUrls: [{ target: target_, urls: [`https://${target_}/login`] }],
	});
	const created = await AbuseRepository.createReport({ request, reporter: { reporterIp: "8.8.8.8" } });
	const [target] = await AbuseRepository.listTargets(created.reportId);
	const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: `provider:godaddy:${sequence}`,
		providerRegistryKey: "godaddy",
		providerDisplayName: "GoDaddy",
		routeType: "provider_submission",
		resolverProvenance: { source: "browser_unavailable_test" },
		resolutionSnapshot: { source: "test" },
		status: "queued",
	});
	const execution = await AbuseRepository.beginProviderExecution({
		routeId: route.id,
		correlationKey: `provider-submission:godaddy:${route.id.toString()}`,
		providerPayload: { draft: true },
		expectedStatus: "queued",
	});
	if (!execution) throw new Error("Test route could not be claimed.");
	if (routeStatus === "submitted") {
		await AbuseRepository.settleProviderRun({ runId: execution.run.id, executionStatus: "completed", routeStatus: "submitted", confirmationId: "C-1" });
	}
	const job = await AbuseRepository.enqueueJob({ jobType, reportId: created.reportId, routeId: route.id, payload: {} });
	return { reportId: created.reportId, route, run: execution.run, job };
}

async function jobRow(id: bigint) {
	const db = await getDb();
	return db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

async function setJob(id: bigint, values: Partial<typeof jobs.$inferInsert>) {
	const db = await getDb();
	db.update(jobs).set(values).where(eq(jobs.id, id)).run();
}

/** Run exactly this job once, its handler failing with `error`. */
async function failOnce(jobId: bigint, error: () => unknown, reported?: ProductionErrorInput[]) {
	const db = await getDb();
	// Only this job is due: every other queued one waits.
	db.update(jobs).set({ nextAttemptAt: new Date(Date.now() + 365 * 24 * HOUR) }).where(and(eq(jobs.status, "queued"), ne(jobs.id, jobId))).run();
	await setJob(jobId, { nextAttemptAt: new Date(0) });
	const worker = new AbuseWorker({
		owner: `browser-wait-${jobId.toString()}`,
		...(reported ? { reportError: async (input) => { reported.push(input); } } : {}),
		processJob: async (job) => {
			if (job.id !== jobId) throw new Error(`unexpected job ${job.id.toString()}`);
			throw error();
		},
	});
	expect(await worker.processOne()).toBeTrue();
}

describe("a job that finds no browser", () => {
	for (const [kind, error] of Object.entries(WRAPPED)) {
		test(`is deferred without spending an attempt (${kind})`, async () => {
			const { job, route, run } = await routeWithJob("submit_provider");
			await setJob(job.id, { retryCount: 3 });
			const before = Date.now();
			await failOnce(job.id, error);
			const after = await jobRow(job.id);
			expect(after).toMatchObject({ status: "queued", retryCount: 3, leaseOwner: null });
			expect(after.lastError).toContain("no browser was available");
			// A fresh job waits the minimum of one minute.
			expect(after.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + 60_000);
			expect(after.nextAttemptAt.getTime()).toBeLessThan(Date.now() + 61_000);
			expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "running" });
			expect(await AbuseRepository.getProviderRun(run.id)).toMatchObject({ executionStatus: "starting" });
			const db = await getDb();
			const events = db.select().from(abuseEvents).where(eq(abuseEvents.jobId, job.id)).all().map((event) => event.eventType);
			expect(events).toContain("job.deferred");
			expect(events).not.toContain("job.retried");
		});
	}

	test("keeps being deferred past MAX_RETRIES deferrals, with an attempt budget left untouched", async () => {
		const { job, route } = await routeWithJob("submit_provider");
		for (let deferral = 0; deferral < MAX_RETRIES + 3; deferral++) await failOnce(job.id, WRAPPED.login!);
		expect(await jobRow(job.id)).toMatchObject({ status: "queued", retryCount: 0 });
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "running" });
	});

	test("is deferred even when its attempts are already spent by other failures", async () => {
		const { job, route } = await routeWithJob("submit_provider");
		await setJob(job.id, { retryCount: MAX_RETRIES });
		await failOnce(job.id, relayFull);
		expect(await jobRow(job.id)).toMatchObject({ status: "queued", retryCount: MAX_RETRIES });
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "running" });
	});

	test("waits longer the longer it has waited, at most 15 minutes", async () => {
		const { job } = await routeWithJob("submit_provider");
		await setJob(job.id, { waitingSince: new Date(Date.now() - 2 * HOUR) });
		const before = Date.now();
		await failOnce(job.id, relayFull);
		const delay = (await jobRow(job.id)).nextAttemptAt.getTime() - before;
		expect(delay).toBeGreaterThanOrEqual(15 * 60_000 - 1_000);
		expect(delay).toBeLessThanOrEqual(15 * 60_000 + 1_000);
		expect(browserWaitDelayMs(0)).toBe(60_000);
		expect(browserWaitDelayMs(8 * 60_000)).toBe(120_000);
		expect(browserWaitDelayMs(20 * HOUR)).toBe(15 * 60_000);
	});

	test("goes to a person after the wait limit: a submission's route is needs_human, never failed, and its run settles failed", async () => {
		const { job, route, run, reportId } = await routeWithJob("submit_provider");
		await setJob(job.id, { waitingSince: new Date(Date.now() - JOB_WAIT_LIMIT_MS - 1_000) });
		await failOnce(job.id, WRAPPED["browser form"]!);
		const failed = await jobRow(job.id);
		expect(failed).toMatchObject({ status: "failed", retryCount: 0 });
		expect(failed.lastError).toContain("No browser for 24 h; a person must decide.");
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "needs_human" });
		expect(await AbuseRepository.getProviderRun(run.id)).toMatchObject({ executionStatus: "failed" });
		const db = await getDb();
		const change = db.select().from(abuseEvents).where(eq(abuseEvents.routeId, route.id)).all()
			.find((event) => event.eventType === "route.status_changed" && (event.data as { to?: string }).to === "needs_human");
		expect(change?.data).toMatchObject({ from: "running", to: "needs_human", reason: "browser_unavailable" });
		expect((await AbuseRepository.getReport(reportId))?.status).not.toBe("failed");
	});

	test("a correspondence poll of a submitted report fails alone after the limit: the submitted route stays submitted", async () => {
		const { job, route } = await routeWithJob("poll_provider_correspondence", "submitted");
		await failOnce(job.id, WRAPPED.login!);
		expect(await jobRow(job.id)).toMatchObject({ status: "queued", retryCount: 0 });
		await setJob(job.id, { waitingSince: new Date(Date.now() - JOB_WAIT_LIMIT_MS) });
		await failOnce(job.id, WRAPPED.login!);
		expect(await jobRow(job.id)).toMatchObject({ status: "failed" });
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "submitted" });
	});

	test("a provider's limit is waited out the same way, as long as the provider asks, at most an hour per wait", async () => {
		const { job, route, run } = await routeWithJob("submit_provider");
		const limit = (retryAfterMs: number) => () => new ProviderSubmissionRetryLaterError("AWS refused the report at its limit (HTTP 429), to be filed later", retryAfterMs);
		for (const [asked, expected] of [[30 * 60_000, 30 * 60_000], [5 * HOUR, HOUR], [0, 60_000]] as const) {
			const before = Date.now();
			await failOnce(job.id, limit(asked));
			const after = await jobRow(job.id);
			expect(after).toMatchObject({ status: "queued", retryCount: 0 });
			expect(after.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(expected - 1_000);
			expect(after.nextAttemptAt.getTime() - before).toBeLessThanOrEqual(expected + 1_000);
		}
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "running" });
		expect(await AbuseRepository.getProviderRun(run.id)).toMatchObject({ executionStatus: "starting" });

		await setJob(job.id, { waitingSince: new Date(Date.now() - JOB_WAIT_LIMIT_MS - 1_000) });
		await failOnce(job.id, limit(60_000));
		expect((await jobRow(job.id)).lastError).toContain("The provider kept refusing the report at its limit for 24 h; a person must decide.");
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "needs_human" });
	});

	test("an LLM gateway 429 cooldown defers the job without spending retries and hands off after the wait limit", async () => {
		const { job, route, run } = await routeWithJob("run_portal");
		const cooldown = () => new LlmRateLimitedError('failed: Error: HTTP 429: {"detail":"all adapters are in cooldown; retry in 120s"}', 120_000);
		const before = Date.now();
		await failOnce(job.id, cooldown);
		const after = await jobRow(job.id);
		expect(after).toMatchObject({ status: "queued", retryCount: 0 });
		expect(after.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(119_000);
		expect(after.nextAttemptAt.getTime() - before).toBeLessThanOrEqual(121_000);
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "running" });
		expect(await AbuseRepository.getProviderRun(run.id)).toMatchObject({ executionStatus: "starting" });

		const reported: ProductionErrorInput[] = [];
		await setJob(job.id, { waitingSince: new Date(Date.now() - JOB_WAIT_LIMIT_MS - 1_000) });
		await failOnce(job.id, cooldown, reported);
		expect((await jobRow(job.id)).lastError).toContain("The AI service stayed rate-limited for 24 h; a person must decide.");
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "needs_human" });
		expect(reported).toHaveLength(1);
		expect(reported[0]).toMatchObject({
			source: "worker",
			category: "llm_rate_limited",
			jobType: "run_portal",
			fingerprintKey: "run_portal:llm_rate_limited",
		});
	});

	test("a provider login backoff defers both correspondence polls and submissions without spending retries (#81, #83)", async () => {
		const loginUnavailable = (retryAfterMs: number) => () => new ProviderLoginUnavailableError("Cloudflare dashboard login failed: turnstile timeout.", retryAfterMs);

		// Correspondence polls survive well past MAX_RETRIES deferrals without dying, and leave submitted routes intact after 24 h.
		const poll = await routeWithJob("poll_provider_correspondence", "submitted");
		for (let deferral = 0; deferral < MAX_RETRIES + 2; deferral++) {
			await failOnce(poll.job.id, loginUnavailable(10 * 60_000));
		}
		expect(await jobRow(poll.job.id)).toMatchObject({ status: "queued", retryCount: 0 });
		await setJob(poll.job.id, { waitingSince: new Date(Date.now() - JOB_WAIT_LIMIT_MS - 1_000) });
		await failOnce(poll.job.id, loginUnavailable(10 * 60_000));
		expect(await jobRow(poll.job.id)).toMatchObject({ status: "failed", retryCount: 0 });
		expect((await jobRow(poll.job.id)).lastError).toContain("Provider login stayed unavailable for 24 h; a person must decide.");
		expect(await AbuseRepository.getRoute(poll.route.id)).toMatchObject({ status: "submitted" });

		// Submissions respect retryAfterMs bounded by browserWaitDelayMs(waitedMs) and MAX_RETRY_AFTER_MS, then hand off to needs_human.
		const submit = await routeWithJob("submit_provider");
		for (const [asked, expected] of [[10 * 60_000, 10 * 60_000], [5 * HOUR, HOUR], [0, 60_000], [Number.NaN, 60_000]] as const) {
			const before = Date.now();
			await failOnce(submit.job.id, loginUnavailable(asked));
			const after = await jobRow(submit.job.id);
			expect(after).toMatchObject({ status: "queued", retryCount: 0 });
			expect(after.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(expected - 1_000);
			expect(after.nextAttemptAt.getTime() - before).toBeLessThanOrEqual(expected + 1_000);
		}
		await setJob(submit.job.id, { waitingSince: new Date(Date.now() - JOB_WAIT_LIMIT_MS - 1_000) });
		await failOnce(submit.job.id, loginUnavailable(60_000));
		expect(await AbuseRepository.getRoute(submit.route.id)).toMatchObject({ status: "needs_human" });
		const db = await getDb();
		const change = db.select().from(abuseEvents).where(eq(abuseEvents.routeId, submit.route.id)).all()
			.find((event) => event.eventType === "route.status_changed" && (event.data as { to?: string }).to === "needs_human");
		expect(change?.data).toMatchObject({ from: "running", to: "needs_human", reason: "provider_login_unavailable" });
	});

	test("any other error still spends attempts and fails the route once they are spent", async () => {
		const { job, route } = await routeWithJob("submit_provider");
		await failOnce(job.id, () => new Error("no browser was available (but untyped)"));
		expect(await jobRow(job.id)).toMatchObject({ status: "queued", retryCount: 1 });
		await setJob(job.id, { retryCount: MAX_RETRIES });
		await failOnce(job.id, () => new Error("provider down"));
		expect(await jobRow(job.id)).toMatchObject({ status: "failed" });
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "failed" });
	});
});

describe("a job's wait is counted from its first deferral, not its creation", () => {
	/** A daily redirector watch: queued now, due a day later, as `enqueueFeederWatch` does. */
	async function scheduledWatch() {
		const { reportId } = await routeWithJob("submit_provider");
		const job = await AbuseRepository.enqueueJob({ jobType: "watch_redirector", reportId, payload: {}, dedupeKey: `watch-redirector:https://r${++sequence}.example/` });
		// It was created a day (and more) before its first run.
		await setJob(job.id, { createdAt: new Date(Date.now() - JOB_WAIT_LIMIT_MS - HOUR) });
		return job;
	}
	const visitPending = () => new WebsiteVisitPendingError(123n);

	test("a watch created a day before it was due waits for the visit it just opened instead of giving up", async () => {
		const job = await scheduledWatch();
		const before = Date.now();
		await failOnce(job.id, visitPending);
		const after = await jobRow(job.id);
		expect(after).toMatchObject({ status: "queued", retryCount: 0 });
		expect(after.lastError).toBe("The visit of case 123 has not finished yet.");
		expect(after.waitingSince!.getTime()).toBeGreaterThanOrEqual(before - 1_000);
		expect(after.waitingSince!.getTime()).toBeLessThanOrEqual(Date.now());
		// A fresh wait checks again in a minute.
		expect(after.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(60_000 - 1_000);
		expect(after.nextAttemptAt.getTime() - before).toBeLessThanOrEqual(61_000);
	});

	test("later deferrals keep the first wait's start, and back off from it", async () => {
		const job = await scheduledWatch();
		await failOnce(job.id, visitPending);
		const started = new Date(Date.now() - 2 * HOUR);
		await setJob(job.id, { waitingSince: started });
		const before = Date.now();
		await failOnce(job.id, visitPending);
		const after = await jobRow(job.id);
		expect(after).toMatchObject({ status: "queued", retryCount: 0 });
		expect(after.waitingSince!.getTime()).toBe(started.getTime());
		// Two hours waited: a quarter of it, at most 15 minutes.
		expect(after.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(15 * 60_000 - 1_000);
		expect(after.nextAttemptAt.getTime() - before).toBeLessThanOrEqual(15 * 60_000 + 1_000);
	});

	test("a visit still not done a full day after the watch began waiting gives up, reported as visit_pending", async () => {
		const job = await scheduledWatch();
		await failOnce(job.id, visitPending);
		await setJob(job.id, { waitingSince: new Date(Date.now() - JOB_WAIT_LIMIT_MS - 1_000) });
		await failOnce(job.id, visitPending);
		const failed = await jobRow(job.id);
		expect(failed).toMatchObject({ status: "failed", retryCount: 0 });
		expect(failed.lastError).toBe("The visit of case 123 has not finished yet. The website visit it needs was still not done after 24 h.");
	});

	test("a scheduled job without a browser on its first run is deferred too", async () => {
		const { reportId } = await routeWithJob("submit_provider");
		const job = await AbuseRepository.enqueueJob({ jobType: "escalate_target", reportId, payload: {} });
		await setJob(job.id, { createdAt: new Date(Date.now() - 3 * JOB_WAIT_LIMIT_MS) });
		await failOnce(job.id, relayFull);
		expect(await jobRow(job.id)).toMatchObject({ status: "queued", retryCount: 0 });
	});

	test("a failure that spends an attempt neither starts nor ends a wait", async () => {
		const { job } = await routeWithJob("submit_provider");
		await failOnce(job.id, () => new Error("provider down"));
		expect(await jobRow(job.id)).toMatchObject({ status: "queued", retryCount: 1, waitingSince: null });
		await failOnce(job.id, relayFull);
		const waiting = (await jobRow(job.id)).waitingSince;
		expect(waiting).toBeInstanceOf(Date);
		await failOnce(job.id, () => new Error("provider down again"));
		expect(await jobRow(job.id)).toMatchObject({ status: "queued", retryCount: 2, waitingSince: waiting });
	});

	test("a queued job replaced by a new request for the same work starts without a wait", async () => {
		const { reportId } = await routeWithJob("submit_provider");
		const dedupeKey = `replace-wait-${++sequence}`;
		const job = await replaceQueuedJob({ jobType: "watch_redirector", reportId, payload: { first: true }, dedupeKey });
		await setJob(job.id, { waitingSince: new Date(Date.now() - 20 * HOUR), retryCount: 2 });
		const replaced = await replaceQueuedJob({ jobType: "watch_redirector", reportId, payload: { second: true }, dedupeKey });
		expect(replaced.id).toBe(job.id);
		expect(await jobRow(job.id)).toMatchObject({ retryCount: 0, waitingSince: null, payload: { second: true } });
	});

	test("waitedMsOf: none before the first wait, never negative", () => {
		const at = 1_000_000;
		expect(waitedMsOf({ waitingSince: null }, at)).toBe(0);
		expect(waitedMsOf({ waitingSince: new Date(at - 5_000) }, at)).toBe(5_000);
		expect(waitedMsOf({ waitingSince: new Date(at + 5_000) }, at)).toBe(0);
	});
});
