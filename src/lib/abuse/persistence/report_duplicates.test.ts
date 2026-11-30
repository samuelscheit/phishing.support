import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { eq, ne } from "drizzle-orm";
import { NextRequest } from "next/server";

import { POST as createReportRoute } from "../../../app/api/abuse/reports/route";
import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { generateId } from "../../db/ids";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { recordSiteCheck } from "../../liveness/repository";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";
import { abuseMailMessages, abuseProviderRuns, abuseReports, abuseTargets, jobs, type AbuseReportStatus } from "../schema";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { escalationJobKey } from "../escalation/ladder";
import { AbuseWorker } from "../worker";
import { cancelDuplicateReport, chooseSurvivor, listDuplicateReports, type ReportStanding } from "./report_duplicates";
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
/** A public report of the targets, each with a URL on it (liveness checks those) unless `extra` says otherwise. */
const body = (targets: string[], extra: Record<string, unknown> = {}) => ({ targets, allegationCategory: "malware", description: "WARDEN Stealer panel C2", observedUrls: targets.map((target) => ({ target, urls: [`https://${target}/login`] })), ...extra });
const withoutUrls = { observedUrls: undefined };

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
	test("is refused with the open report's page, also with a different payload, another path, and without an idempotency key", async () => {
		const first = await post(body([PANEL]));
		expect(first.status).toBe(202);
		const reportId = (await AbuseRepository.getReportByTrackingToken(first.body.trackingToken as string))!.id;
		(await getDb()).update(abuseReports).set({ status: "waiting_provider" }).where(eq(abuseReports.id, reportId)).run();

		const again = await post(body([PANEL.toUpperCase()], { description: "WARDEN Stealer panel, with screenshots", observedUrls: [{ target: PANEL, urls: [`https://${PANEL}/admin/index.php`] }] }));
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

	test("sites compare by site group: a registrable domain's hosts together, a platform's tenants and two forms on one host apart", async () => {
		const form = (id: string) => ({ target: "docs.google.com", urls: [`https://docs.google.com/forms/d/${id}/viewform`] });
		expect((await post(body(["docs.google.com"], { observedUrls: [form("1FAIpQLSformAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")] }))).status).toBe(202);
		expect((await post(body(["docs.google.com"], { observedUrls: [form("1FAIpQLSformBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB")] }))).status).toBe(202);
		expect((await post(body(["docs.google.com"], { observedUrls: [form("1FAIpQLSformAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")] }))).status).toBe(409);
		// The host of path tenants named without a URL: which tenant is unknown, so it is compared with nothing.
		expect((await post(body(["docs.google.com"], withoutUrls))).status).toBe(202);
		expect((await post(body(["docs.google.com"], withoutUrls))).status).toBe(202);
		expect((await post(body(["kit.pages.dev"]))).status).toBe(202);
		expect((await post(body(["other.pages.dev"]))).status).toBe(202);
		expect((await post(body(["login.kit.pages.dev"]))).status).toBe(409);
		expect((await post(body(["nunezi27.xyz"]))).status).toBe(202);
		const sibling = await post(body(["cdn.nunezi27.xyz"]));
		expect(sibling.status).toBe(409);
		expect((sibling.body.existingReports as Array<{ target: string }>).map((report) => report.target)).toEqual(["cdn.nunezi27.xyz"]);
	});

	test("a report our checks cannot see taken down (no URL) refuses nothing; a stalled one refuses only once it reached a provider", async () => {
		await publicReport([PANEL], "waiting_provider", withoutUrls);
		expect((await post(body([PANEL]))).status).toBe(202);
		(await getDb()).update(abuseReports).set({ status: "canceled" }).run();

		const stalled = await publicReport([PANEL], "needs_human");
		expect((await post(body([PANEL]))).status).toBe(202);
		(await getDb()).update(abuseReports).set({ status: "canceled" }).where(ne(abuseReports.id, stalled)).run();
		const [target] = await AbuseRepository.listTargets(stalled);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, { routeKey: "email:gdg", providerRegistryKey: "email:globaldomaingroup.com", providerDisplayName: "Global Domain Group", routeType: "email", verifiedEmail: "abuse@globaldomaingroup.com", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "needs_human" });
		(await getDb()).insert(abuseProviderRuns).values({ id: generateId(), reportId: stalled, routeId: route.id, providerPayload: {}, payloadHash: "run", correlationKey: "run:gdg", attemptCount: 1, executionStatus: "delivered" }).run();
		expect((await post(body([PANEL]))).status).toBe(409);
	});

	test("the error carries the open reports for any other caller", () => {
		const error = new OpenReportExistsError([{ target: "a-panel.xyz", reportId: 1n, submissionId: null }, { target: "b-panel.xyz", reportId: 2n, submissionId: 3n }]);
		expect(error.message).toBe("a-panel.xyz, b-panel.xyz are already under an open report.");
	});
});

describe("merging the duplicates made before the API refused them", () => {
	const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);

	/** A report of the target made beside an open one, as the API did before it refused it. */
	async function reportOf(targets: string[], status: AbuseReportStatus, createdAt: Date, submissionId: bigint | null = null, urlOf: (target: string) => string = (target) => `https://${target}/`): Promise<bigint> {
		const db = await getDb();
		const id = generateId();
		db.insert(abuseReports).values({ id, submissionId, trackingTokenHash: `seed-${id}`, requestPayloadHash: `payload-${id}`, allegationCategory: "malware", description: "WARDEN Stealer panel C2", status, createdAt, updatedAt: createdAt }).run();
		for (const [ordinal, target] of targets.entries()) db.insert(abuseTargets).values({ id: generateId(), reportId: id, ordinal, originalInput: target, originalInputs: [target], normalizedTarget: target, targetType: "domain", observedUrls: [urlOf(target)], resolutionStatus: "resolved" }).run();
		return id;
	}

	/** A mail route of the report that reached Global Domain Group, with its report and the registrar's answer. */
	async function delivered(reportId: bigint): Promise<{ routeId: bigint; mails: bigint[] }> {
		const db = await getDb();
		const [target] = await AbuseRepository.listTargets(reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, { routeKey: `email:gdg:${reportId}`, providerRegistryKey: "email:globaldomaingroup.com", providerDisplayName: "Global Domain Group", routeType: "email", verifiedEmail: "abuse@globaldomaingroup.com", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "awaiting_provider_reply" });
		db.insert(abuseProviderRuns).values({ id: generateId(), reportId, routeId: route.id, providerPayload: {}, payloadHash: `run-${route.id}`, correlationKey: `run:${route.id}`, attemptCount: 1, executionStatus: "delivered" }).run();
		const mails = [generateId(), generateId()];
		db.insert(abuseMailMessages).values([
			{ id: mails[0]!, reportId, routeId: route.id, direction: "outbound", kind: "report", status: "sent", fromAddress: "support@phishing.support", toAddresses: ["abuse@globaldomaingroup.com"], subject: `Abuse report for ${PANEL}`, textBody: "report", occurredAt: ago(50) },
			{ id: mails[1]!, reportId, routeId: route.id, direction: "inbound", kind: "reply", status: "received", fromAddress: "abuse@globaldomaingroup.com", toAddresses: ["abuse-r@reply.phishing.support"], subject: "Re: Abuse report — use our form", textBody: "Please use https://globaldomaingroup.com/report-abuse", occurredAt: ago(49) },
		]).run();
		return { routeId: route.id, mails };
	}

	const evidence = async (reportId: bigint, count: number) => {
		for (let index = 0; index < count; index++) await AbuseRepository.saveArtifact({ reportId, name: `shot-${index}.png`, kind: "user_evidence_original", mimeType: "image/png", buffer: Buffer.from(`screenshot ${reportId} ${index}`) });
	};
	const escalating = async (reportId: bigint) => {
		const [target] = await AbuseRepository.listTargets(reportId);
		await AbuseRepository.enqueueJob({ jobType: "escalate_target", reportId, dedupeKey: escalationJobKey(target!.id), nextAttemptAt: new Date(Date.now() + 8 * 3_600_000) });
	};

	/** panel.nunezi27.xyz as production holds it: the first report stalled for the operator, the second active with screenshots and its ladder. */
	async function nunezi() {
		const stalled = await reportOf([PANEL], "needs_human", ago(52));
		const stalledMail = await delivered(stalled);
		const active = await reportOf([PANEL], "waiting_provider", ago(4));
		await delivered(active);
		await evidence(active, 7);
		await escalating(active);
		return { stalled, stalledMail, active };
	}

	test("the dry run keeps the report further along, cancels the stalled older one, says why, and changes nothing", async () => {
		const { stalled, active } = await nunezi();
		// Not duplicates: a report with a target no other names, and a target whose other report ended.
		await reportOf(["other-panel.xyz"], "waiting_provider", ago(3));
		await reportOf(["ended-panel.xyz"], "failed", ago(10));
		await reportOf(["ended-panel.xyz"], "waiting_provider", ago(2));
		const db = await getDb();
		const before = db.select().from(abuseReports).all();

		const listed = await listDuplicateReports();
		expect(listed.map(({ duplicate, survivor }) => [duplicate.reportId, survivor.reportId])).toEqual([[stalled, active]]);
		expect(listed[0]!.reason).toStartWith("active over stalled: waiting_provider, escalating, 1 delivered route(s), 7 evidence file(s)");
		expect(listed[0]!.reason).toContain(" vs needs_human, 1 delivered route(s), 0 evidence file(s)");

		const { exitCode, stdout } = Bun.spawnSync(["bun", "scripts/merge_duplicate_reports.ts"], { env: { ...process.env } });
		expect(exitCode).toBe(0);
		const out = stdout.toString();
		expect(out).toContain(`${PANEL}\tcancel ${stalled} (needs_human) /reports/${stalled}\tkeep ${active} (waiting_provider) /reports/${active}\twhy: active over stalled: `);
		// The registrar's answer on the duplicate was never answered: the operator does it by hand.
		expect(out).toContain(`open thread on route ${listed[0]!.openThreads[0]!.routeId}: Global Domain Group (abuse@globaldomaingroup.com) wrote "Re: Abuse report — use our form"`);
		expect(listed[0]!.openThreads).toHaveLength(1);
		expect(out).toContain("1 duplicate report(s); dry run, nothing changed.");
		expect(out).not.toContain("backup:");
		expect(db.select().from(abuseReports).all()).toEqual(before);
	});

	test("--apply backs the database up, cancels the duplicate with its pending routes and queued provider work, references its correspondence on the survivor, and sends nothing after", async () => {
		const { stalled, stalledMail, active } = await nunezi();
		const db = await getDb();
		// A second route of the duplicate still waiting to send, with its queued mail and a passive reply monitor.
		const [target] = await AbuseRepository.listTargets(stalled);
		const pending = await AbuseRepository.upsertResolvedRoute(target!.id, { routeKey: "email:host", providerRegistryKey: "email:host.example", providerDisplayName: "Example Host", routeType: "email", verifiedEmail: "abuse@host.example", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "verified" });
		await AbuseRepository.enqueueJob({ jobType: "send_email", reportId: stalled, routeId: pending.id, dedupeKey: `send:${pending.id}` });
		await AbuseRepository.enqueueJob({ jobType: "monitor_provider_reply", reportId: stalled, routeId: stalledMail.routeId, dedupeKey: `monitor:${stalledMail.routeId}` });
		const backups = mkdtempSync(join(tmpdir(), "merge-backup-"));

		const { exitCode, stdout } = Bun.spawnSync(["bun", "scripts/merge_duplicate_reports.ts", "--apply", "--backup-dir", backups], { env: { ...process.env } });
		expect(exitCode).toBe(0);
		expect(stdout.toString()).toContain("1 of 1 duplicate report(s) canceled.");
		// The backup holds the database as it was before.
		const [backup] = readdirSync(backups);
		expect(stdout.toString()).toContain(`backup: ${join(backups, backup!)}`);
		const copy = new Database(join(backups, backup!), { readonly: true });
		expect(copy.query("select status from abuse_reports where id = ?").get(stalled.toString())).toEqual({ status: "needs_human" });
		copy.close();
		rmSync(backups, { recursive: true, force: true });
		// The pending route is canceled with its queued mail; the one that reached its provider keeps its status and its reply monitor.
		expect((await AbuseRepository.getRoute(pending.id))!.status).toBe("canceled");
		expect((await AbuseRepository.getRoute(stalledMail.routeId))!.status).toBe("awaiting_provider_reply");
		expect(db.select({ jobType: jobs.jobType }).from(jobs).where(eq(jobs.reportId, stalled)).all()).toEqual([{ jobType: "monitor_provider_reply" }]);
		expect((await AbuseRepository.getReport(stalled))!.status).toBe("canceled");
		expect((await AbuseRepository.getReport(active))!.status).toBe("waiting_provider");
		// The correspondence stays where it happened, and the survivor references every message of it.
		expect((await AbuseRepository.listMailForReport(stalled)).map((message) => message.id).sort()).toEqual([...stalledMail.mails].sort());
		const [merged] = (await AbuseRepository.listEvents(active)).filter((event) => event.eventType === "report.duplicate_merged");
		expect(merged!.data).toMatchObject({
			reportId: stalled.toString(),
			targets: [PANEL],
			reason: expect.stringMatching(/^active over stalled: /),
			correspondence: [
				{ id: stalledMail.mails[0]!.toString(), direction: "outbound", kind: "report", to: ["abuse@globaldomaingroup.com"], provider: "Global Domain Group", subject: `Abuse report for ${PANEL}` },
				{ id: stalledMail.mails[1]!.toString(), direction: "inbound", kind: "reply", from: "abuse@globaldomaingroup.com", provider: "Global Domain Group" },
			],
		});
		expect((await AbuseRepository.listEvents(stalled)).filter((event) => event.eventType === "report.merged_into").map((event) => (event.data as { reportId: string }).reportId)).toEqual([active.toString()]);
		expect(await listDuplicateReports()).toEqual([]);

		// A mail queued for it later is not sent either: the worker skips a canceled report's provider work.
		await AbuseRepository.enqueueJob({ jobType: "send_email", reportId: stalled, routeId: stalledMail.routeId, dedupeKey: `send:${stalledMail.routeId}` });
		expect(await new AbuseWorker({ owner: "duplicate-test" }).processOne({ jobTypes: ["send_email"] })).toBeTrue();
		expect(db.select({ id: abuseMailMessages.id }).from(abuseMailMessages).where(eq(abuseMailMessages.reportId, stalled)).all()).toHaveLength(2);
		expect(db.select({ id: abuseProviderRuns.id }).from(abuseProviderRuns).where(eq(abuseProviderRuns.routeId, stalledMail.routeId)).all()).toHaveLength(1);

		// Applying the old listing again changes nothing: the duplicate is no longer what was listed.
		expect(await cancelDuplicateReport({ duplicate: { ...(await standingOf(stalled)), status: "needs_human" }, survivor: await standingOf(active), reason: "again", openThreads: [] })).toBeUndefined();
	});

	const standingOf = async (reportId: bigint): Promise<ReportStanding> => {
		const report = (await AbuseRepository.getReport(reportId))!;
		return { reportId, submissionId: report.submissionId, status: report.status, createdAt: report.createdAt, targets: [PANEL], groups: ["nunezi27.xyz"], escalating: false, deliveredRoutes: 0, evidence: 0 };
	};

	test("two forms of one host, or two tenants of one platform, are never duplicates; two hosts of one registrable domain are", async () => {
		const form = (id: string) => () => `https://docs.google.com/forms/d/${id}/viewform`;
		await reportOf(["docs.google.com"], "needs_human", ago(20), null, form("1FAIpQLSformAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"));
		await reportOf(["docs.google.com"], "waiting_provider", ago(10), null, form("1FAIpQLSformBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"));
		await reportOf(["kit.pages.dev"], "needs_human", ago(20));
		await reportOf(["other.pages.dev"], "waiting_provider", ago(10));
		expect(await listDuplicateReports()).toEqual([]);
		const stalled = await reportOf(["panel.nunezi27.xyz"], "needs_human", ago(20));
		const active = await reportOf(["cdn.nunezi27.xyz"], "waiting_provider", ago(10));
		expect((await listDuplicateReports()).map(({ duplicate, survivor }) => [duplicate.reportId, survivor.reportId])).toEqual([[stalled, active]]);
	});

	test("the survivor is the active one, then the escalating one, then more delivered routes, more evidence, then the older one", () => {
		const base: ReportStanding = { reportId: 1n, submissionId: null, status: "waiting_provider", createdAt: ago(10), targets: [PANEL], groups: ["nunezi27.xyz"], escalating: false, deliveredRoutes: 1, evidence: 0 };
		const pick = (...reports: ReportStanding[]) => chooseSurvivor(reports).reportId;
		expect(pick({ ...base, reportId: 1n, status: "needs_human", escalating: true, deliveredRoutes: 5, evidence: 9, createdAt: ago(100) }, { ...base, reportId: 2n, status: "partially_submitted" })).toBe(2n);
		expect(pick({ ...base, reportId: 1n, deliveredRoutes: 4 }, { ...base, reportId: 2n, escalating: true })).toBe(2n);
		expect(pick({ ...base, reportId: 1n, evidence: 7 }, { ...base, reportId: 2n, deliveredRoutes: 2 })).toBe(2n);
		expect(pick({ ...base, reportId: 1n }, { ...base, reportId: 2n, evidence: 1, createdAt: ago(1) })).toBe(2n);
		expect(pick({ ...base, reportId: 2n, createdAt: ago(1) }, { ...base, reportId: 1n, createdAt: ago(20) })).toBe(1n);
		// Two stalled reports: the facts after the status decide.
		expect(pick({ ...base, reportId: 1n, status: "needs_human" }, { ...base, reportId: 2n, status: "needs_human", deliveredRoutes: 2 })).toBe(2n);
	});

	test("a case's report may survive but is never canceled; a duplicate with a target the survivor lacks stays; groups chain through shared targets", async () => {
		const submissionId = await submission();
		const caseReport = await reportOf([PANEL], "needs_human", ago(30), submissionId);
		const apiActive = await reportOf([PANEL], "waiting_provider", ago(5));
		// The case's report is stalled, the API report survives, and the case's report is still not a duplicate.
		expect((await listDuplicateReports()).map(({ duplicate }) => duplicate.reportId)).toEqual([]);
		// An API report of the panel only, stalled: canceled for the active one. One that also names another site stays.
		const stalled = await reportOf([PANEL], "needs_human", ago(40));
		const wider = await reportOf([PANEL, "second-panel.xyz"], "needs_human", ago(45));
		// A third report reaches the group only through the wider one's second site.
		const chained = await reportOf(["second-panel.xyz"], "waiting_provider", ago(2));
		const listed = await listDuplicateReports();
		expect(listed.map(({ duplicate, survivor }) => [duplicate.reportId, survivor.reportId])).toEqual([[stalled, apiActive]]);
		expect(listed.some(({ duplicate }) => [caseReport, wider, chained].includes(duplicate.reportId))).toBeFalse();
	});
});
