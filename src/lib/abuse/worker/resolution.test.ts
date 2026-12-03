import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { linkJobKey } from "../../campaign/queue";
import { confirmedCase } from "../../campaign/test_sites";
import { getDb } from "../../db";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";
import { jobs } from "../schema";
import { AbuseWorker } from "./";
import { IncompleteResolutionError, RESOLUTION_LOOKUP_RETRIES, resolveReport } from "./resolution";

useTemporaryDatabase();

const reportPayload = {
	targets: ["example.com"],
	allegationCategory: "phishing" as const,
	reporterName: "Test Reporter",
	reporterContactEmail: "reporter@example.org",
	description: "A credential-harvesting page impersonates the protected brand.",
	observedUrls: [{ target: "example.com", urls: ["https://login.example.com/collect"] }],
};

async function createReport(target = "example.com") {
	const request = await validateAbuseReportRequest({
		...reportPayload,
		targets: [target],
		observedUrls: [{ target, urls: [`https://login.${target}/collect`] }],
	});
	return AbuseRepository.createReport({ request, reporter: { reporterIp: "8.8.8.8" } });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("Timed out waiting for the worker state.");
}

describe("direct provider resolution and dispatch", () => {
	test("queues a verified provider-submission route with its own durable job", async () => {
		const created = await createReport();

		await resolveReport(created.reportId, async () => ({
			status: "resolved",
			resolverSnapshot: { source: "direct_provider_resolution_test" },
			routes: [{
				routeKey: "provider_submission:test-provider:contact",
				providerRegistryKey: "test-provider",
				providerDisplayName: "Test Provider",
				routeType: "provider_submission",
				providerDefinitionVersion: "test-v1",
				providerDefinitionHash: "a".repeat(64),
				resolverProvenance: { source: "direct_provider_resolution_test" },
				resolutionSnapshot: { source: "direct_provider_resolution_test" },
				status: "verified",
			}],
		}));

		const [route] = await AbuseRepository.listRoutes(created.reportId);
		expect(route).toMatchObject({ routeType: "provider_submission", status: "verified" });
		const db = await getDb();
		const queuedJobs = db.select().from(jobs).where(eq(jobs.routeId, route!.id)).all();
		expect(queuedJobs).toHaveLength(1);
		expect(queuedJobs[0]).toMatchObject({
			jobType: "submit_provider",
			reportId: created.reportId,
			routeId: route!.id,
			dedupeKey: `provider-submit:${route!.id.toString()}`,
		});
	});

	test("moves an unregistered direct provider route to needs_human instead of falling back to email", async () => {
		const created = await createReport();
		const [target] = await AbuseRepository.listTargets(created.reportId);
		if (!target) throw new Error("Test report has no target.");
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:removed-provider:contact",
			providerRegistryKey: "removed-provider",
			providerDisplayName: "Removed Provider",
			routeType: "provider_submission",
			providerDefinitionVersion: "removed-v1",
			providerDefinitionHash: "b".repeat(64),
			resolverProvenance: { source: "direct_provider_dispatch_test" },
			resolutionSnapshot: { source: "direct_provider_dispatch_test" },
			status: "verified",
		});
		// This fixture supplies the resolved route directly. Retire the report's
		// automatically-created resolver job so this worker invocation exercises
		// the direct-provider job rather than performing a real resolver lookup.
		const db = await getDb();
		db.update(jobs).set({ status: "completed" }).where(eq(jobs.reportId, created.reportId)).run();
		await AbuseRepository.enqueueJob({
			jobType: "submit_provider",
			reportId: created.reportId,
			routeId: route.id,
			payload: {},
			dedupeKey: `provider-submit:${route.id.toString()}`,
		});

		const worker = new AbuseWorker({ owner: "direct-provider-resolution-test" });
		expect(await worker.processOne()).toBeTrue();
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "needs_human" });

		const [job] = db.select().from(jobs).where(eq(jobs.routeId, route.id)).all();
		expect(job).toMatchObject({ jobType: "submit_provider", status: "completed" });
	});

	test("does not let a slow provider operation block unrelated durable jobs", async () => {
		const slow = await createReport("slow-provider.example.com");
		const fast = await createReport("fast-provider.example.com");
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
		let slowStarted = false;

		const worker = new AbuseWorker({
			owner: "concurrent-worker-test",
			controlConcurrency: 2,
			externalConcurrency: 1,
			pollMs: 5,
			resolveTarget: async (target) => {
				if (target.normalizedTarget === "slow-provider.example.com") {
					slowStarted = true;
					await slowGate;
				}
				return {
					status: "no_route",
					disposition: "no_verified_abuse_contact",
					resolverSnapshot: { source: "concurrent-worker-test" },
					routes: [{
						routeKey: "manual_unroutable",
						providerRegistryKey: "manual_unroutable",
						providerDisplayName: "No verified abuse route",
						routeType: "manual_unroutable",
						resolverProvenance: { reason: "test_no_route" },
						resolutionSnapshot: { source: "concurrent-worker-test" },
						status: "no_route",
					}],
				};
			},
		});

		await worker.start();
		try {
			await waitFor(async () => slowStarted);
			await waitFor(async () => (await AbuseRepository.getReport(fast.reportId))?.status === "no_route");
			expect((await AbuseRepository.getReport(slow.reportId))?.status).not.toBe("no_route");
		} finally {
			releaseSlow();
			await worker.stop();
		}
		expect((await AbuseRepository.getReport(slow.reportId))?.status).toBe("no_route");
	});

	test("reserves a control lane and fences an external run that exceeds its deadline", async () => {
		const external = await createReport("external-timeout.example.com");
		const control = await createReport("control-lane.example.com");
		const db = await getDb();
		// These fixtures install their routes directly; retire the automatic
		// resolver jobs except for the one used to prove the control lane works.
		db.update(jobs).set({ status: "completed" }).where(eq(jobs.reportId, external.reportId)).run();
		const [externalTarget] = await AbuseRepository.listTargets(external.reportId);
		if (!externalTarget) throw new Error("External timeout fixture has no target.");
		const route = await AbuseRepository.upsertResolvedRoute(externalTarget.id, {
			routeKey: "provider_submission:timeout-provider:contact",
			providerRegistryKey: "timeout-provider",
			providerDisplayName: "Timeout Provider",
			routeType: "provider_submission",
			providerDefinitionVersion: "test-v1",
			providerDefinitionHash: "c".repeat(64),
			resolverProvenance: { source: "worker-timeout-test" },
			resolutionSnapshot: { source: "worker-timeout-test" },
			status: "verified",
		});
		const execution = await AbuseRepository.beginProviderExecution({
			routeId: route.id,
			providerPayload: { adapter: "timeout-test" },
			correlationKey: `timeout-test:${route.id.toString()}`,
			expectedStatus: "verified",
		});
		if (!execution) throw new Error("Timeout fixture could not create a provider run.");
		expect(await AbuseRepository.prepareProviderSubmission(execution.run.id)).toBeTrue();
		const externalJob = await AbuseRepository.enqueueJob({
			jobType: "submit_provider",
			reportId: external.reportId,
			routeId: route.id,
			payload: {},
			dedupeKey: `timeout-submit:${route.id.toString()}`,
		});

		let controlStarted = false;
		const worker = new AbuseWorker({
			owner: "worker-timeout-test",
			controlConcurrency: 1,
			externalConcurrency: 1,
			controlJobTimeoutMs: 1_000,
			externalJobTimeoutMs: 1_000,
			pollMs: 5,
			processJob: async (job, signal) => {
				if (job.id === externalJob.id) {
					await new Promise<void>((_resolve, reject) => {
						signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					});
					return;
				}
				if (job.reportId === control.reportId) controlStarted = true;
			},
		});

		await worker.start();
		try {
			await waitFor(async () => controlStarted);
			await waitFor(async () => (await AbuseRepository.getRoute(route.id))?.status === "unknown_external_state", 3_000);
		} finally {
			await worker.stop();
		}

		expect(db.select().from(jobs).where(eq(jobs.id, externalJob.id)).get()).toMatchObject({
			status: "unknown_external_state",
			unknownExternalState: true,
		});
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "unknown_external_state" });
		expect(await AbuseRepository.getProviderRun(execution.run.id)).toMatchObject({ executionStatus: "unknown_external_state" });
	});

	test("retries an external timeout before any durable provider run exists", async () => {
		const created = await createReport("preflight-timeout.example.com");
		const db = await getDb();
		db.update(jobs).set({ status: "completed" }).where(eq(jobs.reportId, created.reportId)).run();
		const [target] = await AbuseRepository.listTargets(created.reportId);
		if (!target) throw new Error("Preflight timeout fixture has no target.");
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:preflight-timeout:contact",
			providerRegistryKey: "preflight-timeout",
			providerDisplayName: "Preflight Timeout Provider",
			routeType: "provider_submission",
			providerDefinitionVersion: "test-v1",
			providerDefinitionHash: "d".repeat(64),
			resolverProvenance: { source: "worker-preflight-timeout-test" },
			resolutionSnapshot: { source: "worker-preflight-timeout-test" },
			status: "verified",
		});
		const job = await AbuseRepository.enqueueJob({
			jobType: "submit_provider",
			reportId: created.reportId,
			routeId: route.id,
			payload: {},
			dedupeKey: `preflight-timeout:${route.id.toString()}`,
		});
		const worker = new AbuseWorker({
			owner: "worker-preflight-timeout-test",
			controlConcurrency: 1,
			externalConcurrency: 1,
			externalJobTimeoutMs: 1_000,
			pollMs: 5,
			processJob: async (claimed, signal) => {
				if (claimed.id !== job.id) return;
				await new Promise<void>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			},
		});

		await worker.start();
		try {
			await waitFor(async () => {
				const current = db.select().from(jobs).where(eq(jobs.id, job.id)).get();
				return current?.status === "queued" && current.retryCount === 1;
			}, 3_000);
		} finally {
			await worker.stop();
		}

		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "verified" });
		expect(await AbuseRepository.listProviderRunsForReport(created.reportId)).toEqual([]);
	});

	test("settles a retry-exhausted direct-provider preflight with its retained error", async () => {
		const created = await createReport("cloudflare-preflight.example.com");
		const db = await getDb();
		db.update(jobs).set({ status: "completed" }).where(eq(jobs.reportId, created.reportId)).run();
		const [target] = await AbuseRepository.listTargets(created.reportId);
		if (!target) throw new Error("Retry-exhaustion fixture has no target.");
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:cloudflare-preflight:contact",
			providerRegistryKey: "cloudflare-preflight",
			providerDisplayName: "Cloudflare Preflight",
			routeType: "provider_submission",
			providerDefinitionVersion: "test-v1",
			providerDefinitionHash: "e".repeat(64),
			resolverProvenance: { source: "worker-preflight-retry-exhaustion-test" },
			resolutionSnapshot: { source: "worker-preflight-retry-exhaustion-test" },
			status: "verified",
		});
		const execution = await AbuseRepository.beginProviderExecution({
			routeId: route.id,
			providerPayload: { adapter: "cloudflare-preflight-test" },
			correlationKey: `cloudflare-preflight-test:${route.id.toString()}`,
			expectedStatus: "verified",
		});
		if (!execution) throw new Error("Retry-exhaustion fixture could not create a provider run.");
		const job = await AbuseRepository.enqueueJob({
			jobType: "submit_provider",
			reportId: created.reportId,
			routeId: route.id,
			payload: {},
			dedupeKey: `cloudflare-preflight-retry-exhaustion:${route.id.toString()}`,
		});
		db.update(jobs).set({ retryCount: 8 }).where(eq(jobs.id, job.id)).run();
		const failure = "goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://abuse.cloudflare.com/phishing";
		const worker = new AbuseWorker({
			owner: "worker-preflight-retry-exhaustion-test",
			processJob: async (claimed) => {
				if (claimed.id === job.id) throw new Error(failure);
			},
		});

		expect(await worker.processOne({ jobTypes: ["submit_provider"] })).toBeTrue();
		expect(db.select().from(jobs).where(eq(jobs.id, job.id)).get()).toMatchObject({
			status: "failed",
			retryCount: 8,
			lastError: failure,
		});
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "failed" });
		const settledRun = await AbuseRepository.getProviderRun(execution.run.id);
		expect(settledRun).toMatchObject({
			executionStatus: "failed",
			failureReason: failure,
		});
		const { safePublicError } = await import("../security/security");
		expect(safePublicError("failed", settledRun?.failureReason)).toBe("The provider route did not complete safely.");
	});
});

describe("a resolution whose lookups failed", () => {
	const netcraftRoute = {
		routeKey: "provider_submission:netcraft:contact",
		providerRegistryKey: "netcraft",
		providerDisplayName: "Netcraft",
		routeType: "provider_submission" as const,
		providerDefinitionVersion: "test-v1",
		providerDefinitionHash: "a".repeat(64),
		resolverProvenance: { source: "test" },
		resolutionSnapshot: { source: "test" },
		status: "verified" as const,
	};
	const hostingRoute = {
		...netcraftRoute,
		routeKey: "email:abuse@render.com",
		providerRegistryKey: "email",
		providerDisplayName: "Render Abuse Contact",
		routeType: "email" as const,
		verifiedEmail: "abuse@render.com",
	};
	const rateLimited = async () => ({
		status: "resolved" as const,
		resolverSnapshot: { source: "test" },
		routes: [netcraftRoute],
		lookupFailures: ["IP RDAP for 216.24.57.16: Resolver request to rdap.test failed with HTTP 429."],
	});

	test("is repeated before anything is saved, so the hosting route found next time is reported too", async () => {
		const created = await createReport("policy-transparency-advisory.onrender.com");

		const failure = await resolveReport(created.reportId, rateLimited, 0).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(IncompleteResolutionError);
		expect((failure as IncompleteResolutionError).retryAfterMs).toBe(60_000);
		expect(String((failure as Error).message)).toContain("HTTP 429");
		expect(await AbuseRepository.listRoutes(created.reportId)).toEqual([]);
		expect((await AbuseRepository.getReport(created.reportId))?.status).toBe("resolving");

		await resolveReport(created.reportId, async () => ({ status: "resolved", resolverSnapshot: { source: "test" }, routes: [netcraftRoute, hostingRoute] }), 1);
		const routes = await AbuseRepository.listRoutes(created.reportId);
		expect(routes.map((route) => route.providerDisplayName).sort()).toEqual(["Netcraft", "Render Abuse Contact"]);
		const db = await getDb();
		expect(db.select().from(jobs).where(eq(jobs.reportId, created.reportId)).all().map((job) => job.jobType).filter((type) => type !== "resolve_report").sort()).toEqual(["check_site_liveness", "send_email", "submit_provider"]);
	});

	test("keeps what it found once the retries are spent, so the report still goes out", async () => {
		const created = await createReport("policy-transparency-advisory.onrender.com");
		await resolveReport(created.reportId, rateLimited, RESOLUTION_LOOKUP_RETRIES);
		const routes = await AbuseRepository.listRoutes(created.reportId);
		expect(routes.map((route) => route.providerDisplayName)).toEqual(["Netcraft"]);
	});

	test("holds a BGP-connected primary route in awaiting_approval instead of queueing automatic delivery", async () => {
		const created = await createReport("bgp-only.example.com");
		await resolveReport(created.reportId, async () => ({
			status: "resolved",
			resolverSnapshot: { source: "bgp_resolution_test" },
			routes: [{
				routeKey: "email:abuse@he.net",
				providerRegistryKey: "email:he.net",
				providerDisplayName: "Hurricane Electric LLC",
				routeType: "email",
				verifiedEmail: "abuse@he.net",
				resolverProvenance: {
					email: "abuse@he.net",
					source: "upstream_asn_rdap",
					organization: "Hurricane Electric LLC",
					transit: { upstreamAsn: 6939, customerAsn: 15169, customerOrganization: "Google LLC", customerPrefix: "2a00:1450:4001::/48" },
				},
				resolutionSnapshot: { source: "bgp_resolution_test" },
				status: "verified",
			}],
		}));

		const [route] = await AbuseRepository.listRoutes(created.reportId);
		expect(route).toMatchObject({ status: "awaiting_approval", verifiedEmail: "abuse@he.net" });
		const db = await getDb();
		expect(db.select().from(jobs).where(eq(jobs.routeId, route!.id)).all()).toEqual([]);
	});
});

describe("a resolved case report", () => {
	const noRoutes = async () => ({ status: "resolved" as const, resolverSnapshot: { source: "campaign_link_test" }, routes: [] });
	const linkJobs = async () => (await getDb()).select().from(jobs).where(eq(jobs.jobType, "link_campaign")).all();

	test("links every site its case confirmed, each by its own report, and a case that joined it only through its own resolution", async () => {
		const sites = ["https://lure-resolve-test.com/", "https://kit-resolve-test.com/login"];
		const [lure, kit] = await confirmedCase(1n, { url: sites[0]! }, { sites });
		const [joiner] = await confirmedCase(2n, { url: "https://other-resolve-test.com/" }, { sites: [sites[1]!] });
		expect(joiner!.reportId).toBe(kit!.reportId);

		await resolveReport(lure!.reportId, noRoutes);
		expect((await linkJobs()).map((job) => [job.dedupeKey, job.reportId, job.payload])).toEqual([
			[linkJobKey(lure!), lure!.reportId, { submissionId: "1" }],
			[linkJobKey(kit!), kit!.reportId, { submissionId: "1" }],
		]);
		// The kit report's resolution queues nothing new while those links wait; the joined case is linked when it joins.
		await resolveReport(kit!.reportId, noRoutes);
		expect(await linkJobs()).toHaveLength(2);
	});

	test("a report no case filed (the public API's) links nothing", async () => {
		const created = await createReport();
		await resolveReport(created.reportId, noRoutes);
		expect(await linkJobs()).toEqual([]);
	});
});
