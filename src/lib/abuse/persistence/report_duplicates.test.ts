import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { generateId } from "../../db/ids";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { AbuseRepository } from "../repository";
import { abuseMailMessages, abuseProviderRuns, abuseReports, abuseTargets, jobs, type AbuseReportStatus } from "../schema";

import { escalationJobKey } from "../escalation/ladder";
import { AbuseWorker } from "../worker";
import { cancelDuplicateReport, chooseSurvivor, listDuplicateReports, type ReportStanding } from "./report_duplicates";

useTemporaryDatabase();

const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
beforeEach(() => { process.env.ABUSE_TRACKING_TOKEN_SECRET = "duplicate-report-test-secret-32-bytes!!"; });
afterAll(() => {
	setSystemTime();
	if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
	else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
});

const PANEL = "panel.nunezi27.xyz";

/** A website case the reports of a case belong to. */
async function submission(): Promise<bigint> {
	const id = generateId();
	await SubmissionsEntity.create({ id, kind: "website", dedupeKey: `dup-${id}`, status: "reported", data: { kind: "website", website: { url: `https://${PANEL}/` } } as never });
	return id;
}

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
