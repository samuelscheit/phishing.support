import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";

import { POST as createReportRoute } from "../../../app/api/abuse/reports/route";
import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { generateId } from "../../db/ids";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { recordSiteCheck } from "../../liveness/repository";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";
import { abuseMailMessages, abuseReports, abuseTargets, jobs, type AbuseReportStatus } from "../schema";
import { AbuseWorker } from "../worker";
import { cancelDuplicateReport, listDuplicateReports } from "./report_duplicates";
import { OpenReportExistsError, REPORT_JOIN_WINDOW_MS } from "./reports";

useTemporaryDatabase();

const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
beforeEach(() => { process.env.ABUSE_TRACKING_TOKEN_SECRET = "duplicate-report-test-secret-32-bytes!!"; });
afterAll(() => {
	setSystemTime();
	if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
	else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
});

const PANEL = "panel.nunezi27.xyz";
const body = (targets: string[], extra: Record<string, unknown> = {}) => ({ targets, allegationCategory: "malware", description: "WARDEN Stealer panel C2", ...extra });

async function post(payload: Record<string, unknown>) {
	const response = await createReportRoute(new NextRequest("http://test.local/api/abuse/reports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }));
	return { status: response.status, body: await response.json() as Record<string, unknown> };
}

/** A report made through the public API, as it is stored; its status set as the pipeline would have moved it. */
async function publicReport(targets: string[], status: AbuseReportStatus = "waiting_provider", extra: Record<string, unknown> = {}) {
	const created = await AbuseRepository.createReport({ request: await validateAbuseReportRequest(body(targets, extra)), reporter: {} });
	(await getDb()).update(abuseReports).set({ status }).where(eq(abuseReports.id, created.reportId)).run();
	return created.reportId;
}

/** A website case the reports of a case belong to. */
async function submission(): Promise<bigint> {
	const id = generateId();
	await SubmissionsEntity.create({ id, kind: "website", dedupeKey: `dup-${id}`, status: "reported", data: { kind: "website", website: { url: `https://${PANEL}/` } } as never });
	return id;
}

const reportCount = async () => (await getDb()).select({ id: abuseReports.id }).from(abuseReports).all().length;

describe("a public report of a target an open report names already", () => {
	test("is refused with the open report's page, also with a different payload and without an idempotency key", async () => {
		const first = await post(body([PANEL]));
		expect(first.status).toBe(202);
		const reportId = (await AbuseRepository.getReportByTrackingToken(first.body.trackingToken as string))!.id;
		(await getDb()).update(abuseReports).set({ status: "needs_human" }).where(eq(abuseReports.id, reportId)).run();

		const again = await post(body([PANEL.toUpperCase()], { description: "WARDEN Stealer panel, with screenshots", observedUrls: [{ target: PANEL, urls: [`https://${PANEL}/login`] }] }));
		expect(again.status).toBe(409);
		expect(again.body).toEqual({
			error: `${PANEL} is already under an open report. Follow it at http://test.local/reports/${reportId}`,
			existingReports: [{ target: PANEL, reportUrl: `http://test.local/reports/${reportId}` }],
		});
		expect(await reportCount()).toBe(1);
	});

	test("a retry under its idempotency key still gets its own report back; a new key for the same target is refused", async () => {
		const first = await post(body([PANEL], { idempotencyKey: "hermes-panel-0001" }));
		const retry = await post(body([PANEL], { idempotencyKey: "hermes-panel-0001" }));
		expect([first.status, retry.status]).toEqual([202, 200]);
		expect(retry.body.trackingToken).toBe(first.body.trackingToken);
		expect((await post(body([PANEL], { idempotencyKey: "hermes-panel-0002" }))).status).toBe(409);
		expect(await reportCount()).toBe(1);
	});

	test("a report of several targets is refused whole, naming each covered target's oldest report; its other targets are not filed", async () => {
		const older = await publicReport(["a-panel.xyz"]);
		await publicReport(["c-panel.xyz"], "submitted");
		await expect(AbuseRepository.createReport({ request: await validateAbuseReportRequest(body(["b-panel.xyz", "a-panel.xyz", "c-panel.xyz"])), reporter: {}, refuseOpenTargets: true }))
			.rejects.toMatchObject({ name: "OpenReportExistsError", status: 409, existing: [expect.objectContaining({ target: "a-panel.xyz", reportId: older }), expect.objectContaining({ target: "c-panel.xyz" })] });
		expect(await reportCount()).toBe(2);
		expect((await post(body(["b-panel.xyz"]))).status).toBe(202);
	});

	test("a case's open report covers the target too, and the refusal links the case", async () => {
		const submissionId = await submission();
		await AbuseRepository.createReport({ request: await validateAbuseReportRequest(body([PANEL])), reporter: {}, submissionId });
		const refused = await post(body([PANEL]));
		expect(refused.status).toBe(409);
		expect(refused.body.existingReports).toEqual([{ target: PANEL, reportUrl: `http://test.local/submissions/${submissionId}` }]);
	});

	test("a target under an ended, canceled, taken-down or expired report is reported anew", async () => {
		for (const status of ["insufficient_evidence", "no_route", "failed", "canceled"] as const) {
			await publicReport([PANEL], status);
			expect((await post(body([PANEL]))).status).toBe(202);
			(await getDb()).update(abuseReports).set({ status: "canceled" }).run();
		}
		// Taken down by our checks: the site is back.
		const down = await publicReport(["down-panel.xyz"]);
		const [target] = await AbuseRepository.listTargets(down);
		await recordSiteCheck({ reportId: down, targetId: target!.id }, { url: "https://down-panel.xyz/", state: "domain_gone", detail: "NXDOMAIN.", httpStatus: null, finalUrl: null, resolvedAddresses: [], hosting: null, domainStatuses: [], pageFingerprints: null, checkedAt: new Date() });
		expect((await post(body(["down-panel.xyz"]))).status).toBe(202);
		// Older than the join window.
		await publicReport(["old-panel.xyz"]);
		setSystemTime(new Date(Date.now() + REPORT_JOIN_WINDOW_MS + 60_000));
		expect((await post(body(["old-panel.xyz"]))).status).toBe(202);
		setSystemTime();
	});

	test("cases still report their own sites whatever public report names them", async () => {
		await publicReport([PANEL]);
		const created = await AbuseRepository.createReport({ request: await validateAbuseReportRequest(body([PANEL])), reporter: {}, submissionId: await submission() });
		expect(created.created).toBe(true);
	});

	test("the error carries the open reports for any other caller", () => {
		const error = new OpenReportExistsError([{ target: "a-panel.xyz", reportId: 1n, submissionId: null }, { target: "b-panel.xyz", reportId: 2n, submissionId: 3n }]);
		expect(error.message).toBe("a-panel.xyz, b-panel.xyz are already under an open report.");
	});
});

describe("merging the duplicates made before the API refused them", () => {
	/** Two open reports of one panel, as production holds them: the first held for the operator, the second on its ladder. */
	async function duplicated() {
		const kept = await publicReport([PANEL], "needs_human");
		(await getDb()).update(abuseReports).set({ createdAt: new Date(Date.now() - 2 * 86_400_000) }).where(eq(abuseReports.id, kept)).run();
		return { kept, duplicate: await copyOf(kept, PANEL, "waiting_provider", new Date()) };
	}

	/** A report of the same target made beside the open one, as the API did before it refused it. */
	async function copyOf(original: bigint, target: string, status: AbuseReportStatus, createdAt: Date): Promise<bigint> {
		const id = generateId();
		const db = await getDb();
		const row = db.select().from(abuseReports).where(eq(abuseReports.id, original)).get()!;
		db.insert(abuseReports).values({ ...row, id, trackingTokenHash: `dup-${id}`, status, createdAt, updatedAt: createdAt }).run();
		db.insert(abuseTargets).values({ id: generateId(), reportId: id, ordinal: 0, originalInput: target, originalInputs: [target], normalizedTarget: target, targetType: "domain", observedUrls: [`https://${target}/`], resolutionStatus: "resolved" }).run();
		return id;
	}

	test("the dry run lists each duplicate with the report that stays and changes nothing", async () => {
		const { kept, duplicate } = await duplicated();
		// Not duplicates: a later report with a target no other names, and one of a target whose report ended.
		await publicReport(["other-panel.xyz"]);
		await publicReport(["ended-panel.xyz"], "failed");
		const db = await getDb();
		const before = db.select().from(abuseReports).all();
		const listed = await listDuplicateReports();
		expect(listed).toEqual([{
			duplicate: { reportId: duplicate, status: "waiting_provider", createdAt: expect.any(Date), targets: [PANEL] },
			kept: { reportId: kept, submissionId: null, status: "needs_human", createdAt: expect.any(Date) },
		}]);
		expect(db.select().from(abuseReports).all()).toEqual(before);

		const { exitCode, stdout } = Bun.spawnSync(["bun", "scripts/merge_duplicate_reports.ts"], { env: { ...process.env } });
		expect(exitCode).toBe(0);
		expect(stdout.toString()).toContain(`${PANEL}\tduplicate ${duplicate} (waiting_provider, `);
		expect(stdout.toString()).toContain(`keeps ${kept} (needs_human, `);
		expect(stdout.toString()).toContain("1 duplicate report(s); dry run, nothing changed.");
		expect(db.select().from(abuseReports).all()).toEqual(before);
	});

	test("--apply cancels the newer one, keeps its correspondence, names both reports, and sends nothing after", async () => {
		const { kept, duplicate } = await duplicated();
		const db = await getDb();
		const [target] = await AbuseRepository.listTargets(duplicate);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, { routeKey: "email:abuse@globaldomaingroup.com", providerRegistryKey: "email:globaldomaingroup.com", providerDisplayName: "Global Domain Group", routeType: "email", verifiedEmail: "abuse@globaldomaingroup.com", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "verified" });
		const mail = await AbuseRepository.createOutboundMail({ reportId: duplicate, routeId: route.id, runId: null as never, fromAddress: "support@phishing.support", toAddresses: ["abuse@globaldomaingroup.com"], subject: "Abuse report", textBody: "report", messageId: "<dup@phishing.support>", replyAddress: "abuse-dup@reply.phishing.support", correlationKey: "dup", rawArtifactId: null as never, attachmentArtifactIds: [] });
		await AbuseRepository.enqueueJob({ jobType: "send_email", reportId: duplicate, routeId: route.id, dedupeKey: `send:${route.id}` });

		const { exitCode, stdout } = Bun.spawnSync(["bun", "scripts/merge_duplicate_reports.ts", "--apply"], { env: { ...process.env } });
		expect(exitCode).toBe(0);
		expect(stdout.toString()).toContain("1 of 1 duplicate report(s) canceled.");
		expect((await AbuseRepository.getReport(duplicate))!.status).toBe("canceled");
		expect((await AbuseRepository.getReport(kept))!.status).toBe("needs_human");
		expect((await AbuseRepository.listMailForReport(duplicate)).map((message) => message.id)).toEqual([mail]);
		expect((await AbuseRepository.listEvents(duplicate)).filter((event) => event.eventType === "report.merged_into").map((event) => event.data)).toEqual([{ reportId: kept.toString(), targets: [PANEL] }]);
		expect((await AbuseRepository.listEvents(kept)).filter((event) => event.eventType === "report.duplicate_merged").map((event) => event.data)).toEqual([{ reportId: duplicate.toString(), targets: [PANEL] }]);
		expect(await listDuplicateReports()).toEqual([]);

		// The mail queued before the merge is not sent: the worker skips a canceled report's provider work.
		const worker = new AbuseWorker({ owner: "duplicate-test" });
		expect(await worker.processOne({ jobTypes: ["send_email"] })).toBeTrue();
		expect(db.select({ status: jobs.status }).from(jobs).where(eq(jobs.dedupeKey, `send:${route.id}`)).get()!.status).toBe("completed");
		expect(db.select({ id: abuseMailMessages.id }).from(abuseMailMessages).all()).toEqual([{ id: mail }]);
		expect(await AbuseRepository.getLatestProviderRunForRoute(route.id)).toBeUndefined();

		// Applying again changes nothing.
		expect(await cancelDuplicateReport({ duplicate: { reportId: duplicate, status: "waiting_provider", createdAt: new Date(), targets: [PANEL] }, kept: { reportId: kept, submissionId: null, status: "needs_human", createdAt: new Date() } })).toBe(false);
	});

	test("a chain of duplicates keeps the oldest; a report covered only by a duplicate stays", async () => {
		const first = await publicReport(["chain-panel.xyz"]);
		const db = await getDb();
		const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
		db.update(abuseReports).set({ createdAt: ago(10) }).where(eq(abuseReports.id, first)).run();
		const second = await copyOf(first, "chain-panel.xyz", "waiting_provider", ago(5));
		const third = await copyOf(first, "chain-panel.xyz", "submitted", ago(1));
		expect((await listDuplicateReports()).map(({ duplicate, kept }) => [duplicate.reportId, kept.reportId])).toEqual([[second, first], [third, first]]);
		// The first ended meanwhile: the second stands for the target, the third duplicates it.
		db.update(abuseReports).set({ status: "failed" }).where(eq(abuseReports.id, first)).run();
		expect((await listDuplicateReports()).map(({ duplicate, kept }) => [duplicate.reportId, kept.reportId])).toEqual([[third, second]]);
	});
});
