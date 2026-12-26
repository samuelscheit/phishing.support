import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { validateAbuseReportRequest } from "../abuse/contracts";
import { AbuseRepository } from "../abuse/repository";
import { abuseEvents, abuseMailMessages, abuseProviderRoutes, abuseReports, siteChecks, type AbuseRouteStatus, type AbuseRouteType, type SiteCheckState } from "../db/schema";
import { getDb } from "../db";
import { generateId } from "../db/ids";
import { useTemporaryDatabase } from "../db/test_helpers";
import { confirmedCase } from "../campaign/test_sites";
import { publicWithdrawal } from "../campaign/withdrawals";
import { CONTENT_VERIFIED_EVENT } from "../liveness/content";
import { REPORT_RETRACTED_EVENT } from "../abuse/retraction/events";
import { SubmissionsEntity } from "../db/entities/submissions";
import { reportConfirmedEmailPhishing } from "../abuse/submission_reports";
import { overviewOf, providerDetailOf, reportFeedOf } from "./views";
import { loadProviderRouteRecords, loadProviderSnapshot, loadReportSummaries, providerDataset } from "./repository";

const HOUR = 3_600_000;

describe("provider statistics from the database", () => {
	useTemporaryDatabase();

	async function report(target: string, createdAt: Date) {
		const request = await validateAbuseReportRequest({ targets: [target], allegationCategory: "phishing", description: `Phishing at ${target}.` });
		const created = await AbuseRepository.createReport({ request, reporter: {} });
		const db = await getDb();
		db.update(abuseReports).set({ createdAt }).where(eq(abuseReports.id, created.reportId)).run();
		const [targetRow] = await AbuseRepository.listTargets(created.reportId);
		return { reportId: created.reportId, targetId: targetRow!.id };
	}

	async function route(owner: { reportId: bigint; targetId: bigint }, params: { key: string; type: AbuseRouteType; status: AbuseRouteStatus; email?: string; source?: string; name?: string }) {
		const id = generateId();
		(await getDb()).insert(abuseProviderRoutes).values({
			id,
			reportId: owner.reportId,
			targetId: owner.targetId,
			routeKey: `${params.key}:${id}`,
			providerRegistryKey: params.key,
			providerDisplayName: params.name ?? "Abuse-C Role",
			routeType: params.type,
			verifiedEmail: params.email ?? null,
			resolverProvenance: params.source ? { source: params.source } : {},
			resolutionSnapshot: {},
			status: params.status,
		}).run();
		return id;
	}

	async function mail(owner: { reportId: bigint }, routeId: bigint, params: { direction: "inbound" | "outbound"; kind: string; status?: string; classification?: "acknowledged" | "rejected" | null; at: Date; correlationKey?: string; body?: string }) {
		(await getDb()).insert(abuseMailMessages).values({
			id: generateId(), reportId: owner.reportId, routeId, direction: params.direction, kind: params.kind, status: params.status ?? (params.direction === "outbound" ? "sent" : "received"),
			classification: params.classification ?? null, correlationKey: params.correlationKey ?? null, textBody: params.body ?? "text", occurredAt: params.at,
		}).run();
	}

	async function event(owner: { reportId: bigint }, routeId: bigint, eventType: string, data: Record<string, unknown>, at: Date) {
		(await getDb()).insert(abuseEvents).values({ id: generateId(), reportId: owner.reportId, routeId, eventType, data, createdAt: at }).run();
	}

	async function check(owner: { reportId: bigint; targetId: bigint }, state: SiteCheckState, at: Date) {
		(await getDb()).insert(siteChecks).values({ id: generateId(), reportId: owner.reportId, targetId: owner.targetId, url: "https://x.example/", state, checkedAt: at }).run();
	}

	async function website(id: bigint, createdAt: Date) {
		const [member] = await confirmedCase(id, { url: `https://case-${id}.pages.dev/` });
		const reportId = member!.reportId;
		(await getDb()).update(abuseReports).set({ createdAt }).where(eq(abuseReports.id, reportId)).run();
		const [target] = await AbuseRepository.listTargets(reportId);
		return { reportId, targetId: target!.id };
	}

	test("protection counts mature primary incidents once, including missing checks and undelivered reports", async () => {
		const start = Date.now();
		const at = (hours: number) => new Date(start + hours * HOUR);
		const removed = await website(1n, at(0));
		await confirmedCase(2n, { url: "https://case-1.pages.dev/" }); // joins the first site
		await route(removed, { key: "host", type: "email", status: "submitted" });
		await route(removed, { key: "registrar", type: "email", status: "submitted" });
		await check(removed, "host_suspended", at(24));
		await check(removed, "domain_suspended", at(192));
		const undelivered = await website(3n, at(0));
		await route(undelivered, { key: "host", type: "email", status: "delivery_failed" });
		await check(undelivered, "cdn_blocked", at(30));
		await check(undelivered, "cdn_blocked", at(168));
		const missed = await website(4n, at(0));
		await check(missed, "domain_gone", at(24 - 1 / HOUR));
		await check(missed, "host_suspended", at(168));
		await website(5n, at(0)); // No route or observations.
		await website(6n, new Date(start + 1)); // Still inside the day-seven window.
		await report("api-only.example.org", at(0));
		const { protection } = await loadProviderSnapshot(at(192));
		expect(protection).toMatchObject({
			incidents: 4, verified: 2, unknown: 2, waiting: 1,
			dayOne: { removed: 1, warnings: 1, unknown: 2 },
			daySeven: { removed: 2, warnings: 1, unknown: 1 },
		});
	});

	test("protection uses the latest observation per window and requires positive evidence of an intervening return", async () => {
		const start = Date.now();
		const at = (hours: number) => new Date(start + hours * HOUR);
		const matched = await website(10n, at(0));
		const response = await website(11n, at(0));
		const changed = await website(12n, at(0));
		for (const owner of [matched, response, changed]) {
			await check(owner, "host_suspended", at(24));
			await check(owner, "online", at(72));
			await check(owner, "cdn_blocked", at(168));
		}
		await check(changed, "online", at(171));
		await check(changed, "host_suspended", new Date(at(192).getTime() + 1));
		await AbuseRepository.appendEvent({ ...matched, eventType: CONTENT_VERIFIED_EVENT, data: {
			url: "https://case-10.pages.dev/", checkedAt: at(72).toISOString(), state: "online",
			tier: "analysis", verdict: "changed_malicious", finding: "phishing",
		} });
		const { protection } = await loadProviderSnapshot(at(200));
		expect(protection).toMatchObject({
			incidents: 3, verified: 1, recurrences: 1, unknown: 1,
			dayOne: { removed: 3, warnings: 0 }, daySeven: { removed: 0, warnings: 2, unknown: 1 },
		});
	});

	test("withdrawals count each externally reached primary incident once, never a merge, unsent report or retraction message", async () => {
		const start = Date.now();
		const at = (hours: number) => new Date(start + hours * HOUR);
		const sent = await website(21n, at(0));
		const withdrawn = await website(22n, at(0));
		const merged = await website(23n, at(0));
		const unsent = await website(24n, at(0));
		await SubmissionsEntity.create({ id: 25n, kind: "email", data: { kind: "email" }, dedupeKey: "email:25", status: "reported" });
		await reportConfirmedEmailPhishing({
			submissionId: 25n, reporter: {}, analysisText: "Synthetic evidence", redactedEml: "From: test@example.org\r\nTo: person@example.net\r\nSubject: Test\r\n\r\nExample message",
		});
		const emailReport = (await AbuseRepository.getReportForSubmission(25n))!;
		const [emailTarget] = await AbuseRepository.listTargets(emailReport.id);
		const email = { reportId: emailReport.id, targetId: emailTarget!.id };
		for (const owner of [sent, sent, email, withdrawn, merged, unsent]) {
			const id = await route(owner, { key: "email:host.test", type: "email", status: owner === unsent ? "canceled" : "awaiting_provider_reply" });
			if (owner !== unsent) await mail(owner, id, { direction: "outbound", kind: "report", at: at(1) });
			if (owner === sent || owner === email) continue;
			await event(owner, id, owner === merged ? "report.merged_into" : REPORT_RETRACTED_EVENT, {}, at(3));
			(await getDb()).update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, owner.reportId)).run();
			await mail(owner, id, { direction: "outbound", kind: "report", at: at(4), correlationKey: `retraction:${id}` });
		}
		const snapshot = await loadProviderSnapshot(at(300));
		expect(snapshot.withdrawals).toEqual({ delivered: 3, withdrawn: 1, perThousand: 333.3 });
		expect(snapshot.protection.incidents).toBe(1);
		expect(snapshot.records.map((record) => record.reportId)).not.toContain(withdrawn.reportId);
		expect(snapshot.reports.map((report) => report.reportId)).not.toContain(withdrawn.reportId);
	});

	test("routes become records with their company, role, outcome and the takedown of their site", async () => {
		const t0 = new Date(Date.UTC(2026, 5, 1));
		const at = (hours: number) => new Date(t0.getTime() + hours * HOUR);
		const first = await report("bad-bank-login.com", t0);

		const registrar = await route(first, { key: "email:namecheap.com", type: "email", status: "provider_rejected", email: "abuse@namecheap.com", source: "registrar_rdap" });
		await mail(first, registrar, { direction: "outbound", kind: "report", at: at(0.1), correlationKey: "email-run:1" });
		await mail(first, registrar, { direction: "inbound", kind: "reply", classification: "rejected", at: at(5) });
		await mail(first, registrar, { direction: "outbound", kind: "report", at: at(6), correlationKey: `decision-follow-up:${registrar}:x` });
		await event(first, registrar, "route.status_changed", { from: "running", to: "awaiting_provider_reply" }, at(0.1));
		await event(first, registrar, "route.status_changed", { from: "awaiting_provider_reply", to: "provider_rejected" }, at(5));

		const cdn = await route(first, { key: "cloudflare", type: "provider_submission", status: "submitted", source: "domain_infrastructure_ip", name: "Cloudflare Abuse" });
		await event(first, cdn, "route.status_changed", { from: "running", to: "submitted" }, at(0.2));
		await mail(first, cdn, { direction: "inbound", kind: "provider_api", classification: "acknowledged", at: at(2) });
		await event(first, cdn, "provider_decision.not_answered", { state: "denied" }, at(3));

		await route(first, { key: "netcraft", type: "provider_submission", status: "unknown_external_state", source: "provider_supplemental_target_rule" });
		await route(first, { key: "manual_unroutable", type: "manual_unroutable", status: "no_route" });

		// A contact reached after the site was already down says nothing about takedowns.
		const late = await route(first, { key: "email:example-host.net", type: "email", status: "awaiting_provider_reply", email: "abuse@example-host.net", source: "ip_rdap" });
		await mail(first, late, { direction: "outbound", kind: "report", at: at(30), correlationKey: "email-run:2" });

		await check(first, "online", at(1));
		await check(first, "cdn_blocked", at(6));
		await check(first, "cdn_blocked", at(24));

		const second = await report("other-site.com", at(48));
		const records = await loadProviderRouteRecords();
		expect(records).toHaveLength(4);
		expect(records.find((record) => record.routeId === late)).toMatchObject({ role: "host", outcome: { verdict: "no_reply", sentAt: at(30) } });
		expect(records.find((record) => record.routeId === late)!.takedown).toBeUndefined();
		const byKey = new Map(records.map((record) => [record.organisation.slug, record]));

		expect(byKey.get("namecheap")).toMatchObject({
			role: "registrar",
			channel: "email",
			target: "bad-bank-login.com",
			outcome: { verdict: "rejected", sentAt: at(0.1), decisionAt: at(5), followUps: 1, inbound: 1, outbound: 2 },
			takedown: { downAt: at(6), layer: "cdn", stillOnline: false, exactTime: true },
		});
		expect(byKey.get("cloudflare")).toMatchObject({ role: "cdn", outcome: { verdict: "acknowledged", sentAt: at(0.2), firstReplyAt: at(2), unansweredDecisions: 1 } });
		expect(byKey.get("netcraft")).toMatchObject({ role: "blocklist", outcome: { verdict: "not_delivered" } });

		const dataset = { records, reports: await loadReportSummaries() };
		expect(dataset.reports.map((summary) => [summary.reportId, summary.targets])).toEqual([[second.reportId, ["other-site.com"]], [first.reportId, ["bad-bank-login.com"]]]);

		const overview = overviewOf(dataset);
		expect(overview.roles.map((entry) => entry.role)).toEqual(["registrar", "host", "cdn", "blocklist"]);
		expect(overview.roles.find((entry) => entry.role === "host")!.total).toMatchObject({ delivered: 1, checked: 0 });
		// The CDN's warning is its own takedown; the registrar is not credited with it.
		expect(overview.roles.find((entry) => entry.role === "cdn")!.total).toMatchObject({ takenDown: 1, checked: 1 });
		expect(overview.roles.find((entry) => entry.role === "registrar")!.total).toMatchObject({ takenDown: 0, siteDown: 1, checked: 1 });
		expect(overview).toMatchObject({ reports: 2, sitesChecked: 1, sitesDown: 0 });
		expect(providerDetailOf(dataset, "cloudflare")!.stats[0]).toMatchObject({ delivered: 1, takenDown: 1, takedownMinutes: { values: [348] } });
		expect(reportFeedOf(dataset, { verdict: "not_delivered" }, 1).entries.map((entry) => entry.reportId)).toEqual([first.reportId]);
	});

	test("a parked page, a 404, a sustained outage or a domain disappearance cannot identify an acting provider", async () => {
		const at = (hours: number) => new Date(Date.UTC(2026, 8, 1, hours));
		for (const [index, state] of (["removed", "parked", "persistently_unreachable", "domain_gone", "host_suspended"] as const).entries()) {
			const owner = await report(`observed-${index}.pages.dev`, at(0));
			const host = await route(owner, { key: "email:host.test", type: "email", status: "awaiting_provider_reply", source: "ip_rdap" });
			const registrar = await route(owner, { key: "email:registrar.test", type: "email", status: "awaiting_provider_reply", source: "registrar_rdap" });
			for (const id of [host, registrar]) await mail(owner, id, { direction: "outbound", kind: "report", at: at(1) });
			await check(owner, "online", at(2));
			await check(owner, state, at(3));
			await check(owner, "online", at(4));
		}
		const { roles } = overviewOf(await loadProviderSnapshot(at(5)));
		expect(roles.find(({ role }) => role === "host")!.total).toMatchObject({ checked: 5, takenDown: 1, takedownMinutes: { values: [120] } });
		expect(roles.find(({ role }) => role === "registrar")!.total).toMatchObject({ checked: 5, takenDown: 0 });
	});

	test("a response after an earlier suspension does not reopen attribution until harmful content is confirmed again", async () => {
		const at = (hours: number) => new Date(Date.UTC(2026, 8, 1, hours));
		const owner = await report("prior.pages.dev", at(0));
		const host = await route(owner, { key: "email:host.test", type: "email", status: "awaiting_provider_reply", source: "ip_rdap" });
		await mail(owner, host, { direction: "outbound", kind: "report", at: at(3) });
		await check(owner, "host_suspended", at(1));
		await check(owner, "online", at(2));
		await check(owner, "host_suspended", at(4));
		expect((await loadProviderRouteRecords())[0]!.takedown).toBeUndefined();
		await AbuseRepository.appendEvent({ ...owner, eventType: CONTENT_VERIFIED_EVENT, data: {
			checkedAt: at(2).toISOString(), state: "online", tier: "analysis", verdict: "changed_malicious", finding: "phishing",
		} });
		expect((await loadProviderRouteRecords())[0]!.takedown?.downAt).toEqual(at(4));
	});

	test("the dataset is served stale-while-revalidate after its cache period", async () => {
		const first = await providerDataset(1_000_000);
		expect(await providerDataset(1_000_000 + 60_000)).toBe(first);
		// Past CACHE_MS: returns the cached snapshot immediately and refreshes in the background.
		expect(await providerDataset(1_000_000 + 6 * 60_000)).toBe(first);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await providerDataset(1_000_000 + 6 * 60_000 + 1)).not.toBe(first);
	});

	test("withdrawn cases leave the cached report feed immediately, including while a refresh is pending", async () => {
		const owner = await website(70n, new Date());
		const first = await providerDataset();
		expect(first.reports.map((report) => report.reportId)).toContain(owner.reportId);
		await providerDataset(Date.now() + 6 * 60_000);
		(await getDb()).update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, owner.reportId)).run();
		publicWithdrawal();
		expect((await providerDataset()).reports).toHaveLength(0);
		expect((await providerDataset()).protection.waiting).toBe(0);
	});

	test("a withdrawal committed without a process-local signal invalidates the current public snapshot", async () => {
		const owner = await website(71n, new Date());
		expect((await providerDataset()).reports).toHaveLength(1);
		// A correction can be committed by the worker or a maintenance process.
		(await getDb()).update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, owner.reportId)).run();
		await AbuseRepository.appendEvent({ ...owner, eventType: REPORT_RETRACTED_EVENT });
		expect((await providerDataset()).reports).toHaveLength(0);
	});

	test("listNonJobEvents skips job.* lifecycle rows and poll_provider_correspondence stays quiet", async () => {
		const t0 = new Date(Date.UTC(2026, 5, 1));
		const owner = await report("quiet-poll.com", t0);
		const routeId = await route(owner, { key: "cloudflare", type: "provider_submission", status: "submitted", source: "domain_infrastructure_ip" });
		await event(owner, routeId, "route.status_changed", { from: "running", to: "submitted" }, t0);
		await AbuseRepository.enqueueJob({ jobType: "poll_provider_correspondence", reportId: owner.reportId, routeId, dedupeKey: `poll:${routeId}` });
		const claimed = await AbuseRepository.claimNextJob("test-worker", 60_000, { jobTypes: ["poll_provider_correspondence"] });
		expect(claimed).toBeDefined();
		await AbuseRepository.completeJob(claimed!.id, "test-worker");

		const allEvents = await AbuseRepository.listEvents(owner.reportId);
		const pollJobEvents = allEvents.filter((row) => row.jobId === claimed!.id);
		expect(pollJobEvents).toHaveLength(0);

		// Other job types still emit job.* events, which listNonJobEvents excludes.
		await AbuseRepository.enqueueJob({ jobType: "escalate_target", reportId: owner.reportId, routeId, dedupeKey: `esc:${routeId}` });
		const allAfterEscalate = await AbuseRepository.listEvents(owner.reportId);
		expect(allAfterEscalate.some((row) => row.eventType === "job.queued")).toBe(true);
		const nonJob = await AbuseRepository.listNonJobEvents(owner.reportId);
		expect(nonJob.some((row) => row.eventType.startsWith("job."))).toBe(false);
		expect(nonJob.some((row) => row.eventType === "route.status_changed")).toBe(true);
	});
});

describe("migration 0021", () => {
	test("classifies the review states already read from Cloudflare and Eranet, and nothing else", () => {
		const database = new Database(":memory:");
		database.exec("CREATE TABLE abuse_provider_routes (id integer PRIMARY KEY, provider_registry_key text NOT NULL)");
		database.exec("CREATE TABLE abuse_mail_messages (id integer PRIMARY KEY, route_id integer, kind text NOT NULL, subject text, classification text, text_body text)");
		database.exec("CREATE TABLE abuse_reports (id integer PRIMARY KEY); CREATE TABLE abuse_targets (id integer PRIMARY KEY)");
		database.exec("INSERT INTO abuse_provider_routes VALUES (1, 'cloudflare'), (2, 'eranet'), (3, 'netcraft'), (4, 'email:example.com')");
		const noThreats = "The submission you made to report.netcraft.com on 01-Nov-2026 at 05:57 UTC has been automatically analysed, and no threats\nwere found.";
		const rows: Array<[number, number, string, string, string | null, string]> = [
			[1, 1, "provider_api", "Report status: accepted", null, ""],
			[2, 1, "provider_api", "Report status: denied", null, ""],
			[3, 1, "provider_api", "Report status: pending", null, ""],
			[4, 1, "provider_api", "Some email", null, ""],
			[5, 2, "provider_api", "Report status: supplement required", null, ""],
			[6, 2, "provider_api", "Report status: process completed", null, ""],
			[7, 2, "provider_api", "Report status: submitted", null, ""],
			[8, 3, "provider_api", "Report status: accepted", null, ""],
			[9, 4, "reply", "Report status: denied", null, ""],
			[10, 1, "provider_api", "Report status: denied", "acknowledged", ""],
			[11, 3, "notification", "We've finished analysing your submission", "acknowledged", noThreats],
			[12, 3, "notification", "We've finished analysing your submission", "acknowledged", "has been automatically analysed, and has been classified as malicious."],
			[13, 3, "notification", "Thanks for your report", "acknowledged", "Thanks for your report"],
			[14, 4, "notification", "Analysis", "acknowledged", noThreats],
			[15, 3, "notification", "We've finished analysing your submission", "acknowledged", "analysed, and no\r\nthreats were found."],
		];
		const insert = database.query("INSERT INTO abuse_mail_messages VALUES (?, ?, ?, ?, ?, ?)");
		for (const row of rows) insert.run(...row);
		const source = readFileSync(join(process.cwd(), "drizzle", "0021_site_checks_and_review_verdicts.sql"), "utf-8");
		for (const statement of source.split("--> statement-breakpoint")) if (statement.trim()) database.exec(statement);
		expect(database.query("SELECT id, classification FROM abuse_mail_messages ORDER BY id").all()).toEqual([
			{ id: 1, classification: "acknowledged" },
			{ id: 2, classification: "rejected" },
			{ id: 3, classification: null },
			{ id: 4, classification: null },
			{ id: 5, classification: "needs_more_information" },
			{ id: 6, classification: "acknowledged" },
			{ id: 7, classification: null },
			{ id: 8, classification: null },
			{ id: 9, classification: null },
			// An existing classification is kept.
			{ id: 10, classification: "acknowledged" },
			// Netcraft's "no threats were found" is its rejection, even across a line break; its other mails stay.
			{ id: 11, classification: "rejected" },
			{ id: 12, classification: "acknowledged" },
			{ id: 13, classification: "acknowledged" },
			// Another provider's mail with the same words is not Netcraft's verdict.
			{ id: 14, classification: "acknowledged" },
			{ id: 15, classification: "rejected" },
		]);
	});
});
