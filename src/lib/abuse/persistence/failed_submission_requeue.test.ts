import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../../db";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { providerDefinitionMatchesPin } from "../providers/kit/pin";
import { PNG, routeFixture } from "../providers/kit/testing";
import { AbuseRepository } from "../repository";
import { abuseEvents, abuseProviderRoutes, abuseProviderRuns, abuseReports, jobs } from "../schema";
import { requeueBrandRefusedLinkedRoutes, requeueUnfiledSubmissions, type UnfiledSubmissionSelection, requeueNameComCleanDnsRoutes } from "./failed_submission_requeue";
import { GODADDY_PROVIDER } from "../providers/godaddy/definition";
import { NAME_COM_PROVIDER } from "../providers/name_com/definition";
import { nameComDraft } from "../providers/name_com/submission";

useTemporaryDatabase();

/** The text production stored on 2026-11-22 for the three GoDaddy routes. */
const RECAPTCHA_FAILURE =
	"GoDaddy: the page script failed (evaluate: Error: grecaptcha did not load at recaptchaTokenProbe (eval at evaluate (:337:30), <anonymous>:5:13) at async <anonymous>:361:30)";
/** The 2026-11-22 repair: the preflight read `grecaptcha` from the isolated world and gave up before its marker. */
const PAGE_WORLD_REPAIR: UnfiledSubmissionSelection = { provider: GODADDY_PROVIDER, routeStatus: "failed", failure: "grecaptcha did not load", proof: "before_marker", reason: "page_world_recaptcha" };
/** What GoDaddy's portal answered production's server-IP tokens from 2026-12-01 on. */
const CAPTCHA_REFUSAL = "GoDaddy's Legal Portal did not accept the reCAPTCHA token: Captcha verification failed. Please try again.";
const CAPTCHA_REPAIR: UnfiledSubmissionSelection = { provider: GODADDY_PROVIDER, routeStatus: "needs_human", failure: "Captcha verification failed", proof: "provider_refused", reason: "godaddy_residential_recaptcha" };
const PROVIDERS = {
	godaddy: { mailbox: "abuse@godaddy.com", providerName: "GoDaddy" },
	tucows: { mailbox: "domainabuse@tucows.com", providerName: "Tucows" },
	name_com: { mailbox: "abuse@name.com", providerName: "Name.com", screenshot: PNG },
} as const;

let sequence = 0;

/** A provider-submission route the worker gave up on before its marker, as its retry-exhausted path leaves it. */
async function failedBeforeMarker(failure: string, provider: keyof typeof PROVIDERS = "godaddy") {
	sequence += 1;
	const { created, route } = await routeFixture({ ...PROVIDERS[provider], target: `requeue-${sequence}.example.com` });
	expect([route.routeType, route.status]).toEqual(["provider_submission", "verified"]);
	const execution = await AbuseRepository.beginProviderExecution({
		routeId: route.id,
		correlationKey: `provider-submission:${provider}:${route.id.toString()}`,
		providerPayload: { draft: true },
		expectedStatus: "verified",
	});
	if (!execution) throw new Error("Test route could not be claimed.");
	const job = await AbuseRepository.enqueueJob({
		jobType: "submit_provider",
		reportId: created.reportId,
		routeId: route.id,
		payload: {},
	});
	const db = await getDb();
	db.update(jobs).set({ status: "running", leaseOwner: "worker" }).where(eq(jobs.id, job.id)).run();
	expect(
		await AbuseRepository.failProviderSubmissionPreflight({
			jobId: job.id,
			owner: "worker",
			error: failure,
			routeStatus: "failed",
			reason: "retry_exhausted",
		}),
	).toBeTrue();
	expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "failed" });
	return { reportId: created.reportId, route, run: execution.run, job };
}

/** A route whose run passed the submission marker and was refused by the provider, settled as production's executor settles a `ProviderSubmissionNeedsHumanError`. */
async function refusedAfterMarker(failure: string, provider: keyof typeof PROVIDERS = "godaddy", routeStatus: "needs_human" | "failed" | "provider_rejected" = "needs_human") {
	sequence += 1;
	const { created, route } = await routeFixture({ ...PROVIDERS[provider], target: `refused-${sequence}.example.com` });
	const execution = await AbuseRepository.beginProviderExecution({
		routeId: route.id,
		correlationKey: `provider-submission:${provider}:${route.id.toString()}`,
		providerPayload: { draft: true },
		expectedStatus: "verified",
	});
	if (!execution) throw new Error("Test route could not be claimed.");
	expect(await AbuseRepository.prepareProviderSubmission(execution.run.id)).toBeTrue();
	expect(await AbuseRepository.settleProviderRun({ runId: execution.run.id, executionStatus: "failed", routeStatus, failureReason: failure, routeData: { reason: failure } })).toBeTrue();
	expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: routeStatus });
	return { reportId: created.reportId, route, run: execution.run };
}

async function routeEvents(routeId: bigint) {
	const db = await getDb();
	return db.select().from(abuseEvents).where(eq(abuseEvents.routeId, routeId)).all();
}

async function queuedJobs(routeId: bigint) {
	const db = await getDb();
	return db
		.select()
		.from(jobs)
		.where(eq(jobs.routeId, routeId))
		.all()
		.filter((job) => job.status === "queued");
}

describe("requeueUnfiledSubmissions", () => {
	test("a before-marker repair takes only the provider's routes failed with that failure, resumes their run, once", async () => {
		const recaptcha = await failedBeforeMarker(RECAPTCHA_FAILURE);
		const otherFailure = await failedBeforeMarker("GoDaddy's portal form is no longer the PHISHING form (it renders type MALWARE).");
		const otherProvider = await failedBeforeMarker(`Tucows: ${RECAPTCHA_FAILURE}`, "tucows");

		const requeued = await requeueUnfiledSubmissions(PAGE_WORLD_REPAIR);
		expect(requeued).toEqual([recaptcha.route.id]);
		expect(await AbuseRepository.getRoute(recaptcha.route.id)).toMatchObject({ status: "queued" });
		expect(await AbuseRepository.getProviderRun(recaptcha.run.id)).toMatchObject({ executionStatus: "starting", failureReason: null });
		for (const untouched of [otherFailure, otherProvider]) {
			expect(await AbuseRepository.getRoute(untouched.route.id)).toMatchObject({ status: "failed" });
			expect(await AbuseRepository.getProviderRun(untouched.run.id)).toMatchObject({ executionStatus: "failed" });
			expect(await queuedJobs(untouched.route.id)).toHaveLength(0);
		}
		expect((await AbuseRepository.getReport(recaptcha.reportId))?.status).not.toBe("failed");

		const queued = await queuedJobs(recaptcha.route.id);
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({
			jobType: "submit_provider",
			retryCount: 0,
			dedupeKey: `provider-submit:${recaptcha.route.id.toString()}`,
		});
		const db = await getDb();
		const events = db.select().from(abuseEvents).where(eq(abuseEvents.routeId, recaptcha.route.id)).all();
		expect(events.find((event) => event.eventType === "provider_run.requeued")?.data).toEqual({
			from: "failed",
			to: "starting",
			reason: "page_world_recaptcha",
			previousFailure: RECAPTCHA_FAILURE,
			proof: "before_marker",
		});
		expect(events.filter((event) => event.eventType === "route.status_changed").at(-1)?.data).toEqual({
			from: "failed",
			to: "queued",
			reason: "page_world_recaptcha_requeued",
		});

		// The submission resumes from its own run: claimed again before its marker.
		const resumed = await AbuseRepository.beginProviderExecution({
			routeId: recaptcha.route.id,
			correlationKey: `provider-submission:godaddy:${recaptcha.route.id.toString()}`,
			providerPayload: { draft: true },
			expectedStatus: "queued",
		});
		expect(resumed?.run).toMatchObject({ id: recaptcha.run.id, executionStatus: "starting" });

		// Idempotent: the route is no longer failed, so nothing is taken again.
		expect(await requeueUnfiledSubmissions(PAGE_WORLD_REPAIR)).toEqual([]);
		expect(await queuedJobs(recaptcha.route.id)).toHaveLength(1);
	});

	test("the Name.com repair pins its old-form routes to the CleanDNS definition, so their drafts are rebuilt under it", async () => {
		const db = await getDb();
		const OLD = { providerDefinitionVersion: "2026-11-21.1", providerDefinitionHash: "2aa129c1f1aac53bf5402c05313fb24dc0ff20628976fd984163f046f06b0ebc" };
		const stale = async (failure: string) => {
			const failed = await failedBeforeMarker(failure, "name_com");
			db.update(abuseProviderRoutes).set(OLD).where(eq(abuseProviderRoutes.id, failed.route.id)).run();
			db.update(abuseProviderRuns).set({ providerPayload: { adapter: "name_com_report_v1" } }).where(eq(abuseProviderRuns.id, failed.run.id)).run();
			return failed;
		};
		const formGone = await stale("Name.com: the form (form:has(textarea)) did not appear within 60 s");
		const csrf = await stale("Name.com's CSRF handshake gave no token (HTTP 204): ");
		const godaddy = await failedBeforeMarker(RECAPTCHA_FAILURE);

		expect((await requeueNameComCleanDnsRoutes()).sort()).toEqual([formGone.route.id, csrf.route.id].sort());
		for (const requeued of [formGone, csrf]) {
			const route = await AbuseRepository.getRoute(requeued.route.id);
			expect(route).toMatchObject({ status: "queued", providerDefinitionVersion: NAME_COM_PROVIDER.version, providerDefinitionHash: NAME_COM_PROVIDER.contentHash });
			expect(await AbuseRepository.getProviderRun(requeued.run.id)).toMatchObject({ executionStatus: "starting", failureReason: null });
			expect(await queuedJobs(requeued.route.id)).toHaveLength(1);
			const changed = db.select().from(abuseEvents).where(eq(abuseEvents.routeId, requeued.route.id)).all().filter((event) => event.eventType === "route.status_changed").at(-1);
			expect(changed?.data).toEqual({ from: "failed", to: "queued", reason: "name_com_cleandns_form_requeued", repinned: { from: "2026-11-21.1", to: NAME_COM_PROVIDER.version } });
			// The stale draft no longer reads; the route now drafts under the new definition.
			await expect(nameComDraft.verify({ routeId: requeued.route.id, payload: { adapter: "name_com_report_v1" } })).rejects.toThrow("malformed");
			expect(await nameComDraft.prepare({ routeId: requeued.route.id, payload: {} })).toMatchObject({ outcome: "ready", payload: { adapter: "name_com_cleandns_v1" } });
		}
		expect(await AbuseRepository.getRoute(godaddy.route.id)).toMatchObject({ status: "failed" });
		expect(await requeueNameComCleanDnsRoutes()).toEqual([]);
	});

	test("every repair pins its routes to the provider's current definition, which the executor's pin check accepts", async () => {
		const failed = await failedBeforeMarker(RECAPTCHA_FAILURE);
		const db = await getDb();
		db.update(abuseProviderRoutes).set({ providerDefinitionVersion: "2026-11-01.1", providerDefinitionHash: "0".repeat(64) }).where(eq(abuseProviderRoutes.id, failed.route.id)).run();
		expect(await requeueUnfiledSubmissions(PAGE_WORLD_REPAIR)).toEqual([failed.route.id]);
		const route = await AbuseRepository.getRoute(failed.route.id);
		expect(route).toMatchObject({ status: "queued", providerDefinitionVersion: GODADDY_PROVIDER.version, providerDefinitionHash: GODADDY_PROVIDER.contentHash });
		expect(providerDefinitionMatchesPin(GODADDY_PROVIDER, route?.providerDefinitionVersion, route?.providerDefinitionHash)).toBeTrue();
		expect((await routeEvents(failed.route.id)).filter((event) => event.eventType === "route.status_changed").at(-1)?.data).toEqual({
			from: "failed",
			to: "queued",
			reason: "page_world_recaptcha_requeued",
			repinned: { from: "2026-11-01.1", to: GODADDY_PROVIDER.version },
		});
	});

	test("a before-marker repair never takes a route whose run reached the submission marker", async () => {
		const marked = await failedBeforeMarker(RECAPTCHA_FAILURE);
		const db = await getDb();
		db.insert(abuseEvents)
			.values({
				id: BigInt(Date.now()) * 1000n + 7n,
				reportId: marked.reportId,
				routeId: marked.route.id,
				runId: marked.run.id,
				eventType: "provider_run.provider_submission_started",
				data: { from: "starting", to: "submission_started" },
			})
			.run();
		expect(await requeueUnfiledSubmissions(PAGE_WORLD_REPAIR)).toEqual([]);
		expect(await AbuseRepository.getRoute(marked.route.id)).toMatchObject({ status: "failed" });
		expect(db.select().from(abuseProviderRuns).where(eq(abuseProviderRuns.id, marked.run.id)).get()).toMatchObject({
			executionStatus: "failed",
		});
	});

	test("judges the latest run only, and a route that is not failed is left alone", async () => {
		const fixture = await failedBeforeMarker(RECAPTCHA_FAILURE);
		const db = await getDb();
		// A later run that failed for another reason decides.
		db.insert(abuseProviderRuns)
			.values({
				id: BigInt(Date.now()) * 1000n + 9n,
				reportId: fixture.reportId,
				routeId: fixture.route.id,
				providerPayload: { draft: true },
				payloadHash: "h",
				correlationKey: `later:${fixture.route.id.toString()}`,
				executionStatus: "failed",
				failureReason: "GoDaddy: the Cloudflare challenge was not passed within 60 s",
				createdAt: new Date(Date.now() + 60_000),
			})
			.run();
		const selection = { ...PAGE_WORLD_REPAIR, reason: "test" };
		expect(await requeueUnfiledSubmissions(selection)).toEqual([]);
		expect(await requeueUnfiledSubmissions({ ...selection, failure: "challenge was not passed" })).toEqual([fixture.route.id]);
		// Now queued, it is no longer a candidate for any selection.
		expect(await requeueUnfiledSubmissions({ ...selection, failure: "challenge was not passed" })).toEqual([]);
	});

	test("a provider-refused repair resumes needs_human routes the portal refused past the marker, and the run can file again", async () => {
		const refused = await refusedAfterMarker(CAPTCHA_REFUSAL);
		// The marker alone would bar it: only the provider's own refusal proves nothing was filed.
		expect(await requeueUnfiledSubmissions({ ...CAPTCHA_REPAIR, proof: "before_marker" })).toEqual([]);

		expect(await requeueUnfiledSubmissions(CAPTCHA_REPAIR)).toEqual([refused.route.id]);
		expect(await AbuseRepository.getRoute(refused.route.id)).toMatchObject({ status: "queued" });
		expect(await AbuseRepository.getProviderRun(refused.run.id)).toMatchObject({ executionStatus: "starting", failureReason: null });
		expect(await queuedJobs(refused.route.id)).toEqual([expect.objectContaining({ jobType: "submit_provider", dedupeKey: `provider-submit:${refused.route.id.toString()}` })]);
		expect((await AbuseRepository.getReport(refused.reportId))?.status).not.toBe("needs_human");
		const events = await routeEvents(refused.route.id);
		expect(events.find((event) => event.eventType === "provider_run.requeued")?.data).toEqual({
			from: "failed",
			to: "starting",
			reason: "godaddy_residential_recaptcha",
			previousFailure: CAPTCHA_REFUSAL,
			proof: "provider_refused",
		});
		expect(events.filter((event) => event.eventType === "route.status_changed").at(-1)?.data).toEqual({
			from: "needs_human",
			to: "queued",
			reason: "godaddy_residential_recaptcha_requeued",
		});

		// The executor resumes the same run from `starting` and may pass the marker again.
		const resumed = await AbuseRepository.beginProviderExecution({
			routeId: refused.route.id,
			correlationKey: `provider-submission:godaddy:${refused.route.id.toString()}`,
			providerPayload: { draft: true },
			expectedStatus: "queued",
		});
		expect(resumed?.run).toMatchObject({ id: refused.run.id, executionStatus: "starting" });
		expect(await AbuseRepository.prepareProviderSubmission(refused.run.id)).toBeTrue();

		// Idempotent.
		expect(await requeueUnfiledSubmissions(CAPTCHA_REPAIR)).toEqual([]);
		expect(await queuedJobs(refused.route.id)).toHaveLength(1);
	});

	test("a repair named by route resumes only those routes, also ones the provider rejected, under the current definition", async () => {
		const LIMIT = "Tucows rejected the report: the description is too long";
		const named = await refusedAfterMarker(LIMIT, "tucows", "provider_rejected");
		const unnamed = await refusedAfterMarker(LIMIT, "tucows", "provider_rejected");
		const before = await failedBeforeMarker("Tucows: the code request was refused for now", "tucows");
		const beforeUnnamed = await failedBeforeMarker("Tucows: the code request was refused for now", "tucows");
		const tucows = { key: "tucows_bullwark", version: "2099-01-01.1", contentHash: "f".repeat(64) };
		const rejected: UnfiledSubmissionSelection = { provider: tucows, routeStatus: "provider_rejected", failure: LIMIT, proof: "provider_refused", reason: "description_limit", routeIds: [named.route.id, before.route.id] };
		// A provider_rejected route never passes as before the marker.
		expect(await requeueUnfiledSubmissions({ ...rejected, proof: "before_marker" })).toEqual([]);
		expect(await requeueUnfiledSubmissions(rejected)).toEqual([named.route.id]);
		expect(await AbuseRepository.getRoute(named.route.id)).toMatchObject({ status: "queued", providerDefinitionVersion: "2099-01-01.1", providerDefinitionHash: "f".repeat(64) });
		expect(await AbuseRepository.getProviderRun(named.run.id)).toMatchObject({ executionStatus: "starting", failureReason: null });
		expect(await queuedJobs(named.route.id)).toHaveLength(1);
		expect((await routeEvents(named.route.id)).filter((event) => event.eventType === "route.status_changed").at(-1)?.data).toEqual({
			from: "provider_rejected",
			to: "queued",
			reason: "description_limit_requeued",
			repinned: { from: named.route.providerDefinitionVersion, to: "2099-01-01.1" },
		});
		const failed: UnfiledSubmissionSelection = { provider: tucows, routeStatus: "failed", failure: "the code request was refused for now", proof: "before_marker", reason: "code_cooldown", routeIds: [before.route.id] };
		expect(await requeueUnfiledSubmissions(failed)).toEqual([before.route.id]);
		for (const [untouched, status] of [[unnamed, "provider_rejected"], [beforeUnnamed, "failed"]] as const) {
			expect(await AbuseRepository.getRoute(untouched.route.id)).toMatchObject({ status });
			expect(await queuedJobs(untouched.route.id)).toHaveLength(0);
		}
		// Idempotent.
		expect(await requeueUnfiledSubmissions(rejected)).toEqual([]);
		expect(await requeueUnfiledSubmissions(failed)).toEqual([]);
	});

	test("a provider-refused repair leaves other refusals, other statuses and other providers alone", async () => {
		const apiNotEnabled = await refusedAfterMarker("GoDaddy's Abuse API is not enabled for this reporter and its Legal Portal route files phishing only, not MALWARE.");
		const failedStatus = await refusedAfterMarker(CAPTCHA_REFUSAL, "godaddy", "failed");
		const otherProvider = await refusedAfterMarker(`Tucows: ${CAPTCHA_REFUSAL}`, "tucows");
		const target = await refusedAfterMarker(CAPTCHA_REFUSAL);

		expect(await requeueUnfiledSubmissions(CAPTCHA_REPAIR)).toEqual([target.route.id]);
		for (const [untouched, status] of [[apiNotEnabled, "needs_human"], [failedStatus, "failed"], [otherProvider, "needs_human"]] as const) {
			expect(await AbuseRepository.getRoute(untouched.route.id)).toMatchObject({ status });
			expect(await AbuseRepository.getProviderRun(untouched.run.id)).toMatchObject({ executionStatus: "failed" });
			expect(await queuedJobs(untouched.route.id)).toHaveLength(0);
		}
	});
});

describe("requeueBrandRefusedLinkedRoutes", () => {
	const BRAND = "https://accounts.google.com/";

	/** A linked report whose Tucows route was refused without a run, as `settleKnownFailure` leaves it. */
	async function refusedLinked(options: { parentBrand?: string | null; reason?: string; from?: "queued" | "verified" } = {}) {
		sequence += 1;
		const parent = await routeFixture({
			...PROVIDERS.tucows,
			target: `parent-${sequence}.example.com`,
			legalBrandUrl: options.parentBrand === undefined ? BRAND : options.parentBrand,
		});
		const child = await routeFixture({ ...PROVIDERS.tucows, target: `linked-${sequence}.example.com`, legalBrandUrl: null });
		await AbuseRepository.saveArtifact({
			reportId: child.created.reportId,
			name: "original-request.json",
			kind: "original_request",
			mimeType: "application/json",
			buffer: Buffer.from(JSON.stringify({ kind: "exfiltration_backend", sourceReportId: parent.created.reportId.toString() })),
		});
		const from = options.from ?? "verified";
		const reason = options.reason ?? "tucows_requires_a_brand_domain";
		const db = await getDb();
		db.update(abuseProviderRoutes).set({ status: "insufficient_evidence" }).where(eq(abuseProviderRoutes.id, child.route.id)).run();
		db.insert(abuseEvents)
			.values({
				id: BigInt(Date.now()) * 1000n + BigInt(sequence),
				reportId: child.created.reportId,
				routeId: child.route.id,
				eventType: "route.status_changed",
				data: { from, to: "insufficient_evidence", reason },
			})
			.run();
		return { parent, child, from };
	}

	const brandOf = async (reportId: bigint) =>
		(await getDb()).select().from(abuseReports).where(eq(abuseReports.id, reportId)).get()?.legalBrandUrl;

	async function expectUntouched(child: { created: { reportId: bigint }; route: { id: bigint } }) {
		expect(await requeueBrandRefusedLinkedRoutes()).toEqual([]);
		expect(await AbuseRepository.getRoute(child.route.id)).toMatchObject({ status: "insufficient_evidence" });
		expect(await brandOf(child.created.reportId)).toBeNull();
		expect(await queuedJobs(child.route.id)).toHaveLength(0);
	}

	test("a refused linked route inherits its source's brand and goes back to the status it was refused from, once", async () => {
		const { child, from } = await refusedLinked();
		expect(await requeueBrandRefusedLinkedRoutes()).toEqual([child.route.id]);
		expect(await brandOf(child.created.reportId)).toBe(BRAND);
		expect(await AbuseRepository.getRoute(child.route.id)).toMatchObject({ status: from });
		const queued = await queuedJobs(child.route.id);
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({ jobType: "submit_provider", dedupeKey: `provider-submit:${child.route.id.toString()}` });
		const db = await getDb();
		const events = db.select().from(abuseEvents).where(eq(abuseEvents.reportId, child.created.reportId)).all();
		expect(events.find((event) => event.eventType === "report.legal_brand_inherited")?.data).toMatchObject({ legalBrandUrl: BRAND });
		expect(events.filter((event) => event.eventType === "route.status_changed").at(-1)?.data).toEqual({
			from: "insufficient_evidence",
			to: from,
			reason: "linked_brand_inherited",
		});

		expect(await requeueBrandRefusedLinkedRoutes()).toEqual([]);
		expect(await queuedJobs(child.route.id)).toHaveLength(1);
	});

	test("a route refused from queued goes back to queued", async () => {
		const { child } = await refusedLinked({ from: "queued" });
		expect(await requeueBrandRefusedLinkedRoutes()).toEqual([child.route.id]);
		expect(await AbuseRepository.getRoute(child.route.id)).toMatchObject({ status: "queued" });
	});

	test("skips a route that has a run", async () => {
		const { child } = await refusedLinked();
		const db = await getDb();
		db.insert(abuseProviderRuns)
			.values({
				id: BigInt(Date.now()) * 1000n + 11n,
				reportId: child.created.reportId,
				routeId: child.route.id,
				providerPayload: { draft: true },
				payloadHash: "h",
				correlationKey: `run:${child.route.id.toString()}`,
				executionStatus: "failed",
			})
			.run();
		await expectUntouched(child);
	});

	test("skips a route whose source has no brand", async () => {
		await expectUntouched((await refusedLinked({ parentBrand: null })).child);
	});

	test("skips a refusal that is not about the brand", async () => {
		await expectUntouched((await refusedLinked({ reason: "tucows_requires_a_screenshot" })).child);
	});
});
