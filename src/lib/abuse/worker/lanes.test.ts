import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../../db";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { BrowserUnavailableError } from "../../browser/fabric";
import { LlmRateLimitedError } from "../../openai/rate_limit";
import { ProviderSubmissionRetryLaterError } from "../providers/submission_contracts";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";
import { jobs, type Job } from "../schema";
import { AbuseWorker } from "./";
import { isExternalJob } from "./jobs";

useTemporaryDatabase();

describe("the worker's lanes", () => {
	test("a site just reported is linked into its campaign while a kit search and sibling analyses hold the discovery slot", async () => {
		// Production: a site reported at 14:13 stayed a campaign of one for hours, its link job queued behind 170 browser analyses of kit siblings.
		const request = await validateAbuseReportRequest({ targets: ["impresspaper.com"], allegationCategory: "phishing", description: "Confirmed credential phishing.", observedUrls: [{ target: "impresspaper.com", urls: ["https://impresspaper.com/invite.html"] }] });
		await SubmissionsEntity.create({ id: 1n, kind: "website", data: { kind: "website", website: { url: "https://impresspaper.com/invite.html" } }, dedupeKey: "lanes-site" });
		const { reportId } = await AbuseRepository.createReport({ request, reporter: {}, submissionId: 1n });
		const past = new Date(Date.now() - 60_000);
		for (const [index, jobType] of (["search_campaign_kits", "analyze_kit_sibling", "analyze_kit_sibling"] as const).entries()) {
			await AbuseRepository.enqueueJob({ jobType, reportId, payload: {}, dedupeKey: `discovery-${index}`, nextAttemptAt: past });
		}
		await AbuseRepository.enqueueJob({ jobType: "link_campaign", reportId, payload: { submissionId: "1" }, dedupeKey: "campaign-link:1" });

		const started: string[] = [];
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => { release = resolve; });
		let linked!: () => void;
		const linkedSite = new Promise<void>((resolve) => { linked = resolve; });
		const worker = new AbuseWorker({
			pollMs: 5,
			processJob: async (job: Job) => {
				started.push(job.jobType);
				if (job.jobType === "link_campaign") linked();
				else if (job.jobType === "search_campaign_kits" || job.jobType === "analyze_kit_sibling") await blocked;
			},
		});
		await worker.start();
		try {
			await Promise.race([linkedSite, new Promise((_, reject) => setTimeout(() => reject(new Error("the link job waited behind discovery")), 2_000))]);
			// Discovery runs one job at a time; the others still wait for its slot.
			expect(started.filter((type) => type !== "link_campaign" && ["search_campaign_kits", "analyze_kit_sibling"].includes(type))).toEqual(["search_campaign_kits"]);
		} finally {
			release();
			await worker.stop();
		}
	});

	test("a site check runs on time while provider work and discovery hold every other slot", async () => {
		const request = await validateAbuseReportRequest({ targets: ["impresspaper.com"], allegationCategory: "phishing", description: "Confirmed credential phishing.", observedUrls: [{ target: "impresspaper.com", urls: ["https://impresspaper.com/invite.html"] }] });
		await SubmissionsEntity.create({ id: 1n, kind: "website", data: { kind: "website", website: { url: "https://impresspaper.com/invite.html" } }, dedupeKey: "lanes-site" });
		const { reportId } = await AbuseRepository.createReport({ request, reporter: {}, submissionId: 1n });
		const past = new Date(Date.now() - 60_000);
		for (const [index, jobType] of (["submit_provider", "submit_provider", "search_campaign_kits", "report_origin_host", "link_campaign"] as const).entries()) {
			await AbuseRepository.enqueueJob({ jobType, reportId, payload: {}, dedupeKey: `busy-${index}`, nextAttemptAt: past });
		}
		await AbuseRepository.enqueueJob({ jobType: "check_site_liveness", reportId, payload: { targetId: "1" }, dedupeKey: "liveness:1", nextAttemptAt: past });

		let release!: () => void;
		const blocked = new Promise<void>((resolve) => { release = resolve; });
		let checked!: () => void;
		const checkedSite = new Promise<void>((resolve) => { checked = resolve; });
		const worker = new AbuseWorker({
			pollMs: 5,
			externalConcurrency: 2,
			processJob: async (job: Job) => {
				if (job.jobType === "check_site_liveness") checked();
				else await blocked;
			},
		});
		await worker.start();
		try {
			await Promise.race([checkedSite, new Promise((_, reject) => setTimeout(() => reject(new Error("the site check waited behind other work")), 2_000))]);
		} finally {
			release();
			await worker.stop();
		}
	});

	test("a confirmed site's investigation and provider submission run while provider follow-ups and escalations hold the followup slot", async () => {
		// Production case 389010354589405196 (macmole.fit): investigate_report sat queued for 25+ minutes behind two 60-minute follow_up_provider_decision jobs and an escalate_target job.
		const request = await validateAbuseReportRequest({ targets: ["macmole.fit"], allegationCategory: "malware", description: "Confirmed malware distribution.", observedUrls: [{ target: "macmole.fit", urls: ["https://macmole.fit/"] }] });
		await SubmissionsEntity.create({ id: 2n, kind: "website", data: { kind: "website", website: { url: "https://macmole.fit/" } }, dedupeKey: "lanes-malware" });
		const { reportId } = await AbuseRepository.createReport({ request, reporter: {}, submissionId: 2n });
		const past = new Date(Date.now() - 60_000);
		const followUp = await AbuseRepository.enqueueJob({ jobType: "follow_up_provider_decision", reportId, payload: {}, dedupeKey: "followup-1", nextAttemptAt: past });
		const escalate = await AbuseRepository.enqueueJob({ jobType: "escalate_target", reportId, payload: {}, dedupeKey: "escalate-1", nextAttemptAt: past });
		await AbuseRepository.enqueueJob({ jobType: "investigate_report", reportId, payload: {}, dedupeKey: "investigate:2" });
		await AbuseRepository.enqueueJob({ jobType: "submit_provider", reportId, payload: {}, dedupeKey: "submit:2" });
		// Follow-up jobs still cross an external boundary so timeout/shutdown fencing keeps applying to them.
		expect(isExternalJob(followUp)).toBe(true);
		expect(isExternalJob(escalate)).toBe(true);

		const started: string[] = [];
		const finishedExternal = new Set<string>();
		let releaseFollowup!: () => void;
		const blockedFollowup = new Promise<void>((resolve) => { releaseFollowup = resolve; });
		let externalDone!: () => void;
		const bothExternalDone = new Promise<void>((resolve) => { externalDone = resolve; });
		const worker = new AbuseWorker({
			pollMs: 5,
			externalConcurrency: 2,
			processJob: async (job: Job) => {
				started.push(job.jobType);
				if (job.jobType === "follow_up_provider_decision" || job.jobType === "escalate_target") {
					await blockedFollowup;
					return;
				}
				if (job.jobType === "investigate_report" || job.jobType === "submit_provider") {
					finishedExternal.add(job.jobType);
					if (finishedExternal.size === 2) externalDone();
				}
			},
		});
		await worker.start();
		try {
			await Promise.race([bothExternalDone, new Promise((_, reject) => setTimeout(() => reject(new Error("initial reporting waited behind follow-up/escalation jobs")), 2_000))]);
			// Follow-ups run one at a time in their own slot without blocking initial reporting.
			expect(started.filter((type) => type === "follow_up_provider_decision" || type === "escalate_target")).toEqual(["follow_up_provider_decision"]);
		} finally {
			releaseFollowup();
			await worker.stop();
		}
	});

	test("a visit that finds no browser pauses every visit slot but no other lane, and a visit that succeeds starts the backoff over", async () => {
		const noBrowser = () => new BrowserUnavailableError(new Error("Expected 101 status code"));
		const first = await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: {}, dedupeKey: "visit-0" });
		const visits: number[] = [];
		let livenessAt = 0;
		let failedAt = 0;
		let done!: () => void;
		const fourthVisit = new Promise<void>((resolve) => { done = resolve; });
		const worker = new AbuseWorker({
			pollMs: 5,
			visitConcurrency: 2,
			// Without the reset, the outage after the success would pause 20 s.
			visitOutageBackoffMs: [300, 20_000],
			processJob: async (job: Job) => {
				if (job.jobType === "check_site_liveness") {
					livenessAt = Date.now();
					return;
				}
				visits.push(Date.now());
				if (visits.length === 1) {
					// More visits come due while the pause runs, and a site check too.
					const soon = new Date(Date.now() + 100);
					for (const index of [1, 2]) await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: {}, dedupeKey: `visit-${index}`, nextAttemptAt: soon });
					await AbuseRepository.enqueueJob({ jobType: "check_site_liveness", payload: { targetId: "1" }, dedupeKey: "liveness:1" });
					failedAt = Date.now();
					throw noBrowser();
				}
				if (visits.length === 2) return;
				if (visits.length === 3) {
					// The last visit comes due after this outage, whichever slot is free then.
					await Bun.sleep(50);
					await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: {}, dedupeKey: "visit-3", nextAttemptAt: new Date(Date.now() + 100) });
					failedAt = Date.now();
					throw noBrowser();
				}
				done();
			},
		});
		await worker.start();
		try {
			await Promise.race([fourthVisit, new Promise((_, reject) => setTimeout(() => reject(new Error("the visit lane stayed paused")), 5_000))]);
		} finally {
			await worker.stop();
		}
		const [, second, third, fourth] = visits as [number, number, number, number];
		// No visit slot claimed anything during the first pause; the site check did not wait for it.
		expect(livenessAt).toBeGreaterThan(0);
		expect(livenessAt - visits[0]!).toBeLessThan(250);
		expect(Math.min(second, third) - visits[0]!).toBeGreaterThanOrEqual(280);
		// The success reset the backoff: the next outage paused its first step again.
		expect(fourth - failedAt).toBeGreaterThanOrEqual(280);
		expect(fourth - failedAt).toBeLessThan(3_000);
		// The job without a browser was deferred, spending none of its attempts.
		const db = await getDb();
		expect(db.select().from(jobs).where(eq(jobs.id, first.id)).get()).toMatchObject({ status: "queued", retryCount: 0 });
	}, 15_000);

	test("an LLM 429 cooldown pauses LLM jobs across lanes while non-LLM jobs on the same and other lanes keep running", async () => {
		const rateLimited = () => new LlmRateLimitedError('HTTP 429: {"detail":"all adapters are in cooldown; retry in 60s"}', 60_000);
		const visit0 = await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: {}, dedupeKey: "llm-visit-0" });
		const visitTimes: number[] = [];
		let portalAt = 0;
		let sendEmailAt = 0;
		let failedAt = 0;
		let allDone!: () => void;
		const finished = new Promise<void>((resolve) => { allDone = resolve; });
		const maybeDone = () => {
			if (visitTimes.length >= 2 && portalAt > 0 && sendEmailAt > 0) allDone();
		};
		const worker = new AbuseWorker({
			pollMs: 5,
			visitConcurrency: 2,
			externalConcurrency: 2,
			llmCooldownCapMs: 280,
			processJob: async (job: Job) => {
				const now = Date.now();
				if (job.jobType === "visit_website") {
					visitTimes.push(now);
					if (visitTimes.length === 1) {
						// Queue another visit, a portal job (LLM, external lane), and a send_email job (non-LLM, external lane).
						await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: {}, dedupeKey: "llm-visit-1" });
						await AbuseRepository.enqueueJob({ jobType: "run_portal", payload: {}, dedupeKey: "llm-portal-1" });
						await AbuseRepository.enqueueJob({ jobType: "send_email", payload: {}, dedupeKey: "non-llm-email-1" });
						failedAt = Date.now();
						throw rateLimited();
					}
					maybeDone();
					return;
				}
				if (job.jobType === "run_portal") {
					portalAt = now;
					maybeDone();
					return;
				}
				if (job.jobType === "send_email") {
					sendEmailAt = now;
					maybeDone();
				}
			},
		});
		await worker.start();
		try {
			await Promise.race([finished, new Promise((_, reject) => setTimeout(() => reject(new Error("LLM cooldown test timed out")), 5_000))]);
		} finally {
			await worker.stop();
		}
		// Non-LLM send_email on the shared external lane ran immediately without waiting for the LLM cooldown.
		expect(sendEmailAt - failedAt).toBeLessThan(200);
		// Both the queued visit_website and run_portal waited for the shared LLM cooldown before claiming.
		expect(visitTimes[1]! - failedAt).toBeGreaterThanOrEqual(250);
		expect(portalAt - failedAt).toBeGreaterThanOrEqual(250);
		// The rate-limited visit was deferred cleanly without spending retries.
		const db = await getDb();
		expect(db.select().from(jobs).where(eq(jobs.id, visit0.id)).get()).toMatchObject({ status: "queued", retryCount: 0 });
	}, 15_000);

	test("completing an already in-flight LLM job does not cancel an active LLM cooldown", async () => {
		await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: { role: "inflight-ok" }, dedupeKey: "cooldown-inflight-ok" });
		await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: { role: "inflight-429" }, dedupeKey: "cooldown-inflight-429" });
		let releaseOk!: () => void;
		const okCanFinish = new Promise<void>((resolve) => { releaseOk = resolve; });
		let bothStarted!: () => void;
		const startedBoth = new Promise<void>((resolve) => { bothStarted = resolve; });
		let startedInflight = 0;
		let failedAt = 0;
		let queuedAfterAt = 0;
		let done!: () => void;
		const finished = new Promise<void>((resolve) => { done = resolve; });

		const worker = new AbuseWorker({
			pollMs: 5,
			visitConcurrency: 2,
			llmCooldownCapMs: 320,
			processJob: async (job: Job) => {
				const role = (job.payload as { role?: string })?.role;
				if (role === "inflight-ok") {
					if (++startedInflight === 2) bothStarted();
					await okCanFinish;
					return;
				}
				if (role === "inflight-429") {
					if (++startedInflight === 2) bothStarted();
					await startedBoth;
					await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: { role: "after-cooldown" }, dedupeKey: "cooldown-after" });
					failedAt = Date.now();
					// Let settleFailedJob arm llmCooldownUntil before the concurrent in-flight job completes.
					setTimeout(() => releaseOk(), 25);
					throw new LlmRateLimitedError('HTTP 429: {"detail":"all adapters are in cooldown; retry in 60s"}', 60_000);
				}
				if (role === "after-cooldown") {
					queuedAfterAt = Date.now();
					done();
				}
			},
		});
		await worker.start();
		try {
			await Promise.race([finished, new Promise((_, reject) => setTimeout(() => reject(new Error("In-flight completion test timed out")), 5_000))]);
		} finally {
			releaseOk();
			await worker.stop();
		}
		expect(queuedAfterAt - failedAt).toBeGreaterThanOrEqual(280);
	}, 15_000);

	test("a provider HTTP 429 retry-later error does not pause unrelated LLM jobs", async () => {
		const providerJob = await AbuseRepository.enqueueJob({ jobType: "submit_provider", payload: {}, dedupeKey: "provider-429-only" });
		let failedAt = 0;
		let visitAt = 0;
		let portalAt = 0;
		let done!: () => void;
		const finished = new Promise<void>((resolve) => { done = resolve; });
		const maybeDone = () => {
			if (visitAt > 0 && portalAt > 0) done();
		};
		const worker = new AbuseWorker({
			pollMs: 5,
			visitConcurrency: 1,
			externalConcurrency: 2,
			llmCooldownCapMs: 2_000,
			processJob: async (job: Job) => {
				if (job.jobType === "submit_provider") {
					await AbuseRepository.enqueueJob({ jobType: "visit_website", payload: {}, dedupeKey: "unaffected-visit" });
					await AbuseRepository.enqueueJob({ jobType: "run_portal", payload: {}, dedupeKey: "unaffected-portal" });
					failedAt = Date.now();
					throw new ProviderSubmissionRetryLaterError("Spamhaus API HTTP 429: too many requests; retry in 60s", 60_000);
				}
				if (job.jobType === "visit_website") {
					visitAt = Date.now();
					maybeDone();
					return;
				}
				if (job.jobType === "run_portal") {
					portalAt = Date.now();
					maybeDone();
				}
			},
		});
		await worker.start();
		try {
			await Promise.race([finished, new Promise((_, reject) => setTimeout(() => reject(new Error("Provider 429 isolation test timed out")), 5_000))]);
		} finally {
			await worker.stop();
		}
		// Unrelated LLM jobs ran immediately rather than waiting for llmCooldownCapMs (2000ms).
		expect(visitAt - failedAt).toBeLessThan(400);
		expect(portalAt - failedAt).toBeLessThan(400);
		const db = await getDb();
		expect(db.select().from(jobs).where(eq(jobs.id, providerJob.id)).get()).toMatchObject({ status: "queued", retryCount: 0 });
	}, 15_000);
});
