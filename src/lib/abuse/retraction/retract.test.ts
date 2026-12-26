import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { CampaignRepository } from "@/lib/campaign/repository";
import { campaignIndicators, campaignMembers, campaignSiteFacts } from "@/lib/campaign/schema";
import { enqueueCampaignSweep } from "@/lib/campaign/sweep";
import { onPublicWithdrawal } from "@/lib/campaign/withdrawals";
import { confirmedCase } from "@/lib/campaign/test_sites";
import { submissionStatusLabel } from "@/components/SubmissionStatus";
import { getDb } from "@/lib/db";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { generateId } from "@/lib/db/ids";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { submissionSeo } from "@/lib/seo/submission";
import { submissionFilterOf } from "@/lib/submissions/filters";
import { publicCase, siteCorrections } from "@/lib/submissions/site_corrections";
import { getReportsForSubmission } from "@/lib/submissions/abuse_details";
import { routeTimeline } from "@/lib/submissions/report_view";
import { getRetryableSubmission, SubmissionRetryError } from "@/lib/submissions/retry";
import { decideSiblingVisit, type WebsiteCase } from "@/lib/website/visit_queue/collect";
import { siteGroupReport } from "../persistence/reports";
import { OperatorActionError } from "../approval/drafted_mail";
import { openEscalationSteps, resolveEscalationStep } from "../escalation/manual";
import { recordingSend } from "../host_move/report.fixtures";
import { abuseCaseTag } from "../mail/correlation";
import type { sendAbuseEmailRoute } from "../mail/send";
import { ProviderNoticeChannelUsedError } from "../providers/submission_contracts";
import { AbuseRepository } from "../repository";
import { validateAbuseReportRequest } from "../contracts";
import { abuseLocks, abuseMailMessages, abuseProviderRoutes, abuseProviderRuns, abuseReportCases, abuseReports, jobs, type Job } from "../schema";
import { sendRouteNotice } from "../followup/route_notice";
import { MAX_RETRACTION_REASON } from "@/lib/submissions/retraction";
import { POST } from "@/app/api/operator/submissions/[id]/retraction/route";
import { AbuseWorker } from "../worker";
import { CASE_LEFT_REPORT_EVENT, RETRACTION_FAILED_EVENT, RETRACTION_MANUAL_EVENT, RETRACTION_SENT_EVENT, REPORT_RETRACTED_EVENT } from "./events";
import { retractedSiteGroup } from "./guard";
import { correctionProgress } from "./progress";
import { AT, CASE, REASON, insertRoute, providers, seedCase } from "./test_helpers";
import { retractSubmission, type RetractionOutcome } from "./retract";

useTemporaryDatabase();

/** The Netcraft route of a report. */
async function netcraftRoute(reportId: bigint): Promise<bigint> {
	return (await getDb()).select().from(abuseProviderRoutes).where(and(eq(abuseProviderRoutes.reportId, reportId), eq(abuseProviderRoutes.providerRegistryKey, "netcraft"))).get()!.id;
}

/** Make a route's runs hold another submission's receipt, as a route Netcraft answered as a duplicate of it does. */
async function shareSubmission(routeId: bigint, confirmationId: string): Promise<void> {
	(await getDb()).update(abuseProviderRuns).set({ confirmationId }).where(eq(abuseProviderRuns.routeId, routeId)).run();
}

const byProvider = (outcome: RetractionOutcome) => Object.fromEntries(outcome.routes.map((route) => [`${route.reportId === outcome.reports[0] ? "site" : "payload"}:${route.provider}`, route.action]));

async function outboundMail() {
	return (await getDb()).select().from(abuseMailMessages).where(eq(abuseMailMessages.direction, "outbound")).all();
}

async function eventsOfType(type: string) {
	return AbuseRepository.listEventsOfType(type);
}

describe("retracting a false positive", () => {
	test("a dry run says what it would do with every route and its message, and writes and sends nothing", async () => {
		await seedCase();
		const { issues, providerFor } = providers();
		const sent = recordingSend();
		const before = { mail: (await outboundMail()).length, events: (await getDb()).select().from(jobs).all().length };
		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON, dryRun: true }, { send: sent.send, providerFor, now: () => AT });

		expect(outcome.dryRun).toBeTrue();
		expect(byProvider(outcome)).toEqual({
			"site:Cloudflare Abuse": "would_send",
			"site:Sollutium-NL - SOLLUTIUM EU Sp z.o.o., PL": "would_send",
			"site:NameSilo Phishing Report": "manual_step",
			"site:Netcraft": "would_send",
			"site:queued-host abuse": "canceled",
			"site:drafted-cert abuse": "canceled",
			// Its job runs right now, as the real run would find it.
			"site:busy-host abuse": "in_flight",
			"payload:Eranet Fraud & Phishing Report": "manual_step",
			// Its answer was lost and the receipt lookup is still queued: no receipt, no channel yet.
			"payload:Cloudflare Abuse": "in_flight",
			"payload:Netcraft": "would_send",
		});
		expect(outcome.siteGroups).toEqual(["trylevo.app"]);
		// The payload host is named as what served the site, never as the brand's own.
		const payloadNetcraft = outcome.routes.find((route) => route.provider === "Netcraft" && route.target === "hostsync.pro")!;
		expect(payloadNetcraft.text).toContain("it was a false positive. hostsync.pro was reported as part of trylevo.app, which belongs to the legitimate brand.");
		expect(payloadNetcraft.text).not.toContain("hostsync.pro belongs to the legitimate brand");
		expect(payloadNetcraft.text).toContain("If you have already suspended, blocked or flagged hostsync.pro, please reinstate it.");
		const cloudflare = outcome.routes.find((route) => route.provider === "Cloudflare Abuse" && route.action === "would_send")!;
		expect(cloudflare.to).toBe("abusereply@cloudflare.com");
		expect(cloudflare.subject).toBe(`[983629f3ca31bae5] [${abuseCaseTag(BigInt(outcome.reports[0]!))}] Retraction: false positive report for trylevo.app, please take no action`);
		expect(cloudflare.text).toContain("Hello Cloudflare Trust & Safety,");
		expect(cloudflare.text).toContain("Please disregard our earlier report about https://trylevo.app/");
		expect(cloudflare.text).toContain("your reference 983629f3ca31bae5");
		expect(cloudflare.text).toContain(`it was a false positive. trylevo.app belongs to the legitimate brand. ${REASON}`);
		expect(cloudflare.text).toContain("If you have already suspended, blocked or flagged trylevo.app, please reinstate it.");
		expect(cloudflare.text).toContain(`Case: https://phishing.support/submissions/${CASE}`);
		const host = outcome.routes.find((route) => route.provider.startsWith("Sollutium"))!;
		expect(host.to).toBe("abuse-ams@v-sys.org");
		expect(host.subject).toStartWith("Re: [Phishing Support] [PS-");

		expect(sent.sent).toHaveLength(0);
		expect(issues).toHaveLength(0);
		expect((await outboundMail()).length).toBe(before.mail);
		expect((await getDb()).select().from(jobs).all().length).toBe(before.events);
		expect((await SubmissionsEntity.get(CASE))!.status).toBe("reported");
		expect((await SubmissionsEntity.get(CASE))!.verdictOverride).toBeNull();
		expect((await AbuseRepository.listReportsForSubmission(CASE)).map((report) => report.status)).toEqual(["waiting_provider", "submitted"]);
		expect(await eventsOfType(RETRACTION_MANUAL_EVENT)).toHaveLength(0);
	});

	test("cancels what was never sent, tells every provider the report reached through its own channel, and leaves the operator a step where none exists", async () => {
		const { site, payloadHost, queued, drafted, busy } = await seedCase();
		const { issues, providerFor } = providers();
		const sent = recordingSend();
		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });

		expect(byProvider(outcome)).toEqual({
			"site:Cloudflare Abuse": "retraction_sent",
			"site:Sollutium-NL - SOLLUTIUM EU Sp z.o.o., PL": "retraction_sent",
			"site:NameSilo Phishing Report": "manual_step",
			"site:Netcraft": "retraction_sent",
			"site:queued-host abuse": "canceled",
			"site:drafted-cert abuse": "canceled",
			"site:busy-host abuse": "in_flight",
			"payload:Eranet Fraud & Phishing Report": "manual_step",
			"payload:Cloudflare Abuse": "in_flight",
			"payload:Netcraft": "retraction_sent",
		});

		// The case shows the operator's verdict.
		const retracted = (await SubmissionsEntity.get(CASE))!;
		expect(retracted.status).toBe("retracted");
		expect(retracted.verdictOverride).toEqual({ verdict: "benign", ownership: "verified", reason: REASON, at: AT.toISOString() });

		// Its reports are canceled, with the reason on record.
		expect((await AbuseRepository.listReportsForSubmission(CASE)).map((report) => report.status)).toEqual(["canceled", "canceled"]);
		const correction = { site: "trylevo.app", sites: null, blocked: ["trylevo.app"], ownership: "verified", at: AT.toISOString() };
		expect((await eventsOfType(REPORT_RETRACTED_EVENT)).map((event) => event.data)).toEqual([
			{ from: "waiting_provider", to: "canceled", reason: REASON, correction },
			{ from: "submitted", to: "canceled", reason: REASON, correction },
		]);

		// Unsent routes are canceled; the one whose job runs right now is left for a later run.
		const statusOf = async (id: bigint) => (await AbuseRepository.getRoute(id))!.status;
		expect(await statusOf(queued)).toBe("canceled");
		expect(await statusOf(drafted)).toBe("canceled");
		expect(await statusOf(busy)).toBe("running");

		// Waiting jobs that would act are dropped; those reading providers' answers stay.
		const left = (await getDb()).select().from(jobs).where(eq(jobs.status, "queued")).all();
		expect(left.map((job) => job.jobType).sort()).toEqual(["find_provider_receipt", "poll_provider_correspondence", "poll_provider_correspondence"]);

		// The mail went to Cloudflare's channel by its receipt and into the host's own report thread.
		expect(sent.sent.map((mail) => ({ to: mail.recipient, key: mail.correlationKey }))).toEqual([
			{ to: "abusereply@cloudflare.com", key: expect.stringMatching(/^retraction:\d+$/) },
			{ to: "abuse-ams@v-sys.org", key: expect.stringMatching(/^retraction:\d+$/) },
		]);
		expect(sent.sent[0]!.subject).toStartWith("[983629f3ca31bae5] [PS-");
		expect(sent.sent[1]!.subject).toStartWith("Re: [Phishing Support] [PS-");
		// Greeted as its report was (`abuseEmailRecipientLabel`).
		expect(sent.sent[1]!.body).toContain("Hello Sollutium-NL - Sollutium EU Sp z.o.o., PL Abuse Team,");

		// Netcraft's issue report names every URL each of its submissions reported.
		expect(issues.map((issue) => ({ receipt: issue.confirmationId, urls: issue.reportedUrls }))).toEqual([
			{ receipt: "B7nnhdCJv4yA4vbQKULKY9Uyns6TakMs", urls: ["https://trylevo.app/"] },
			{ receipt: "bBcsuHcDjgHGckx13NQPQQkvWGAyfzB6", urls: ["https://hostsync.pro/hgp03m/LNcf8Kpm6qWr"] },
		]);
		expect(await eventsOfType(RETRACTION_SENT_EVENT)).toHaveLength(4);

		// Providers without a channel are steps for the operator, listed with the escalation steps despite the canceled report.
		const steps = (await openEscalationSteps()).filter((step) => step.kind === "retraction");
		expect(steps.map((step) => step.provider).sort()).toEqual(["Eranet Fraud & Phishing Report", "NameSilo Phishing Report"]);
		expect(steps.every((step) => step.text?.includes("Please take no action on that report.") && step.caseHref === `/submissions/${CASE}`)).toBeTrue();
		expect(steps.find((step) => step.provider === "NameSilo Phishing Report")!.contact).toBe("abuse@namesilo.com");
		await resolveEscalationStep(BigInt(steps[0]!.eventId), "filed");
		expect((await openEscalationSteps()).filter((step) => step.kind === "retraction")).toHaveLength(1);
		await expect(resolveEscalationStep(BigInt(steps[0]!.eventId), "filed")).rejects.toBeInstanceOf(OperatorActionError);

		// The case page shows each withdrawal on its route's timeline.
		const [shown] = await getReportsForSubmission(CASE);
		const cloudflareId = (await AbuseRepository.listRoutes(site.reportId)).find((item) => item.providerRegistryKey === "cloudflare")!.id;
		const cloudflareView = shown!.routes.find((route) => route.id === cloudflareId)!;
		expect(routeTimeline(cloudflareView, shown!.routes).flatMap((entry) => entry.kind === "message" && !entry.inbound ? [entry.title] : [])).toEqual(["We withdrew the report: false positive"]);
		const canceledView = shown!.routes.find((route) => route.id === queued)!;
		expect(canceledView.status).toBe("canceled");

		// A route already canceled stays so; the site group no longer has a report a new host would be collected into.
		expect(await siteGroupReport("trylevo.app")).toBeUndefined();
		expect(site.reportId).not.toBe(payloadHost.reportId);
	});

	test("running it again sends nothing twice, keeps the first verdict, and retracts a route whose job has settled since", async () => {
		const { busy } = await seedCase();
		const { issues, providerFor } = providers();
		const sent = recordingSend();
		await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		// The running job delivered its mail meanwhile.
		const db = await getDb();
		db.update(jobs).set({ status: "completed", leaseOwner: null, leaseExpiresAt: null }).where(eq(jobs.routeId, busy)).run();
		db.update(abuseProviderRoutes).set({ status: "awaiting_provider_reply" }).where(eq(abuseProviderRoutes.id, busy)).run();
		await AbuseRepository.appendEvent({ reportId: (await AbuseRepository.getRoute(busy))!.reportId, routeId: busy, eventType: "route.status_changed", data: { from: "running", to: "awaiting_provider_reply" } });

		const again = await retractSubmission({ submissionId: CASE, reason: "A different reason." }, { send: sent.send, providerFor, now: () => new Date("2026-12-02T09:00:00.000Z") });
		expect(byProvider(again)).toEqual({
			"site:Cloudflare Abuse": "already_retracted",
			"site:Sollutium-NL - SOLLUTIUM EU Sp z.o.o., PL": "already_retracted",
			"site:NameSilo Phishing Report": "manual_step",
			"site:Netcraft": "already_retracted",
			"site:queued-host abuse": "canceled",
			"site:drafted-cert abuse": "canceled",
			// Delivered without a report mail of its own on record: no thread to answer in, a step for the operator.
			"site:busy-host abuse": "manual_step",
			"payload:Eranet Fraud & Phishing Report": "manual_step",
			"payload:Cloudflare Abuse": "in_flight",
			"payload:Netcraft": "already_retracted",
		});
		expect(again.verdict).toEqual({ verdict: "benign", ownership: "verified", reason: REASON, at: AT.toISOString() });
		expect((await SubmissionsEntity.get(CASE))!.verdictOverride!.reason).toBe(REASON);
		expect(sent.sent).toHaveLength(2);
		expect(issues).toHaveLength(2);
		expect(await eventsOfType(RETRACTION_SENT_EVENT)).toHaveLength(4);
		// One step per route, however often it runs.
		expect((await eventsOfType(RETRACTION_MANUAL_EVENT)).map((event) => event.routeId).sort()).toEqual([...new Set((await eventsOfType(RETRACTION_MANUAL_EVENT)).map((event) => event.routeId))].sort());
		expect(await eventsOfType(RETRACTION_MANUAL_EVENT)).toHaveLength(3);
		expect((await eventsOfType(REPORT_RETRACTED_EVENT))).toHaveLength(2);
	});

	test("a failed send is recorded, the other routes still go, and the next run sends it", async () => {
		await seedCase();
		const { issues, providerFor } = providers();
		const ok = recordingSend();
		const refusing = recordingSend({ refuse: "550 5.1.1 mailbox unavailable" });
		let refuse = true;
		const send = ((params) => (refuse && params.recipient === "abuse-ams@v-sys.org" ? refusing.send : ok.send)(params)) as typeof sendAbuseEmailRoute;

		const first = await retractSubmission({ submissionId: CASE, reason: REASON }, { send, providerFor, now: () => AT });
		const failed = first.routes.find((route) => route.action === "failed")!;
		expect(failed.provider).toStartWith("Sollutium");
		expect(failed.error).toContain("550 5.1.1 mailbox unavailable");
		expect(first.routes.filter((route) => route.action === "retraction_sent")).toHaveLength(3);
		expect(ok.sent.map((mail) => mail.recipient)).toEqual(["abusereply@cloudflare.com"]);
		expect(issues).toHaveLength(2);
		expect((await eventsOfType(RETRACTION_FAILED_EVENT)).map((event) => [event.routeId?.toString(), String((event.data as { error: string }).error)])).toEqual([[failed.routeId, expect.stringContaining("550 5.1.1")]]);

		refuse = false;
		const second = await retractSubmission({ submissionId: CASE, reason: REASON }, { send, providerFor, now: () => AT });
		expect(second.routes.find((route) => route.routeId === failed.routeId)!.action).toBe("retraction_sent");
		expect(second.routes.filter((route) => route.action === "retraction_sent")).toHaveLength(1);
		expect(ok.sent.map((mail) => mail.recipient)).toEqual(["abusereply@cloudflare.com", "abuse-ams@v-sys.org"]);
		expect(refusing.sent).toHaveLength(1);
	});

	test("a retry after a failed correction cannot vouch for a site the first decision did not verify", async () => {
		await seedCase();
		const { providerFor } = providers();
		const reason = "The sign-in was not corroborated. The owner is unknown.";
		const first = await retractSubmission({ submissionId: CASE, reason, notLegitimate: true },
			{ send: recordingSend({ refuse: "550 mailbox unavailable" }).send, providerFor, now: () => AT });
		expect(first.routes.some((route) => route.action === "failed")).toBeTrue();
		const sent = recordingSend();
		const retry = await retractSubmission({ submissionId: CASE, reason: "Changed after a restart." }, { send: sent.send, providerFor });
		expect(sent.sent.length).toBeGreaterThan(0);
		for (const { body } of sent.sent) {
			expect(body).toContain(reason);
			expect(body).not.toContain("legitimate brand");
		}
		expect(retry.verdict).toEqual({ verdict: "insufficient_evidence", ownership: "unverified", reason, at: AT.toISOString() });
		expect(retry.siteGroups).toEqual([]);
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();
		const retracted = (await SubmissionsEntity.get(CASE))!;
		expect(submissionSeo(retracted)).toMatchObject({ verdict: "Report withdrawn", tone: "neutral", indexable: false });
	});

	test("the worker drops every job that would act for the retracted case, whenever it was queued, and keeps reading providers' answers", async () => {
		const { site } = await seedCase();
		const { providerFor } = providers();
		await retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor, now: () => AT });
		const cloudflare = (await AbuseRepository.listRoutes(site.reportId)).find((route) => route.providerRegistryKey === "cloudflare")!;
		const later: Array<Parameters<typeof AbuseRepository.enqueueJob>[0]> = [
			{ jobType: "escalate_target", payload: { targetId: site.targetId.toString() }, dedupeKey: "later-escalation" },
			{ jobType: "check_site_liveness", payload: { targetId: site.targetId.toString() }, dedupeKey: "later-liveness" },
			{ jobType: "follow_up_provider_decision", reportId: site.reportId, routeId: cloudflare.id, payload: { state: "denied" }, dedupeKey: "later-follow-up" },
			{ jobType: "visit_website", payload: { submissionId: CASE.toString(), trigger: "automatic" }, dedupeKey: "later-visit" },
			{ jobType: "link_campaign", reportId: site.reportId, payload: { submissionId: CASE.toString() }, dedupeKey: "later-link" },
		];
		for (const job of later) await AbuseRepository.enqueueJob(job);
		const ran: Job[] = [];
		const worker = new AbuseWorker({ owner: "retraction-test", processJob: async (job) => { ran.push(job); } });
		while (await worker.processOne()) { /* drain every due job */ }

		const settled = (await getDb()).select().from(jobs).all();
		for (const key of later.map((job) => job.dedupeKey)) expect(settled.find((job) => job.dedupeKey === key)!.status).toBe("completed");
		expect(ran.map((job) => job.jobType).sort()).toEqual(["find_provider_receipt", "poll_provider_correspondence", "poll_provider_correspondence"]);
		// A job of a report says why on the report's trail; a target's or a case's job has none.
		const skipped = await eventsOfType("job.skipped");
		expect(skipped.map((event) => [event.jobId !== null, (event.data as { reason: string }).reason])).toEqual([[true, "report_canceled"], [true, "report_canceled"]]);
	});

	test("nothing reports a host of the group again: its new hosts are visited, never collected into the withdrawn report, and never reported", async () => {
		await seedCase();
		await retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT });
		expect(await retractedSiteGroup("https://www.trylevo.app/login")).toMatchObject({ submissionId: CASE, siteGroup: "trylevo.app", reason: REASON });
		expect(await retractedSiteGroup("https://levo-mac.com/")).toBeUndefined();
		expect(await retractedSiteGroup("not a url")).toBeUndefined();

		const sibling = 382288122546756999n;
		await SubmissionsEntity.create({ id: sibling, kind: "website", data: { kind: "website", website: { url: "https://www.trylevo.app/" } }, dedupeKey: "website-www.trylevo.app", status: "queued", siteGroup: "trylevo.app" });
		expect(await decideSiblingVisit((await SubmissionsEntity.get(sibling)) as WebsiteCase)).toEqual({ kind: "visit" });
		// The retracted case itself is never analyzed again.
		await expect(getRetryableSubmission(CASE, "website")).rejects.toBeInstanceOf(SubmissionRetryError);
	});

	test("a site found not phishing, yet not the brand's own, is withdrawn without a block, and its notices vouch for no one", async () => {
		await seedCase();
		const sent = recordingSend();
		const { issues, providerFor } = providers();
		const reason = "trylevo.app poses as Levo's own site but collects nothing: its sign-up buttons only lead through a tracker to another site.";
		const dry = await retractSubmission({ submissionId: CASE, reason, notLegitimate: true, dryRun: true }, { send: sent.send, providerFor, now: () => AT });
		expect(dry.siteGroups).toEqual([]);
		expect(dry.routes.find((route) => route.provider === "Cloudflare Abuse" && route.action === "would_send")!.text).toContain(`it was a false positive. ${reason}`);
		expect(dry.routes.find((route) => route.provider === "Netcraft" && route.target === "hostsync.pro")!.text).toContain(`it was a false positive. hostsync.pro was reported as part of trylevo.app. ${reason}`);
		expect(dry.routes.map((route) => route.text ?? "").join("\n")).not.toContain("legitimate");

		const outcome = await retractSubmission({ submissionId: CASE, reason, notLegitimate: true }, { send: sent.send, providerFor, now: () => AT });
		expect(outcome.siteGroups).toEqual([]);
		expect(outcome.cases).toEqual([CASE.toString()]);
		expect((await SubmissionsEntity.get(CASE))!.status).toBe("retracted");
		expect(sent.sent.length + issues.length).toBeGreaterThan(0);
		expect(JSON.stringify([sent.sent.map(({ body }) => body), issues])).not.toContain("legitimate");
		// Its site stays reportable: a new host of its group is visited and judged afresh, like any site.
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();
		const sibling = 382288122546756998n;
		await SubmissionsEntity.create({ id: sibling, kind: "website", data: { kind: "website", website: { url: "https://www.trylevo.app/" } }, dedupeKey: "website-www.trylevo.app", status: "queued", siteGroup: "trylevo.app" });
		expect(await decideSiblingVisit((await SubmissionsEntity.get(sibling)) as WebsiteCase)).toEqual({ kind: "visit" });
		// A second run finishes nothing twice and still blocks nothing.
		expect((await retractSubmission({ submissionId: CASE, reason, notLegitimate: true }, { send: sent.send, providerFor, now: () => AT })).siteGroups).toEqual([]);
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();
	});

	test("a site not found legitimate is never blocked", async () => {
		await seedCase();
		await expect(retractSubmission({ submissionId: CASE, reason: REASON, sites: ["trylevo.app"], block: ["trylevo.app"], notLegitimate: true }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT })).rejects.toThrow("A site not found legitimate is not blocked: drop the block on trylevo.app");
	});

	test("hosts collected into its report fall with it", async () => {
		const { site } = await seedCase();
		const collected = 382288122546757000n;
		await SubmissionsEntity.create({ id: collected, kind: "website", data: { kind: "website", website: { url: "https://app.trylevo.app/", collected: { reason: "sibling_reported", siteGroup: "trylevo.app", reportId: site.reportId.toString(), intoSubmissionId: CASE.toString(), at: AT.toISOString() } } }, dedupeKey: "website-app.trylevo.app", status: "collected", siteGroup: "trylevo.app" });
		const { collectCaseIntoReport } = await import("../persistence/reports");
		await collectCaseIntoReport(site.reportId, collected, "https://app.trylevo.app/");
		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT });
		expect(outcome.cases).toEqual([CASE.toString(), collected.toString()]);
		expect((await SubmissionsEntity.get(collected))!.status).toBe("retracted");
		expect((await SubmissionsEntity.get(collected))!.verdictOverride!.reason).toBe(REASON);
	});

	test("refuses a case being analyzed, an unknown case, and a retraction without a reason", async () => {
		await SubmissionsEntity.create({ id: 7n, kind: "website", data: { kind: "website", website: { url: "https://busy.example/" } }, dedupeKey: "website-busy", status: "running" });
		await SubmissionsEntity.create({ id: 8n, kind: "website", data: { kind: "website", website: { url: "https://done.example/" } }, dedupeKey: "website-done", status: "reported" });
		await expect(retractSubmission({ submissionId: 7n, reason: REASON })).rejects.toThrow("retract it once its analysis has finished");
		await expect(retractSubmission({ submissionId: 9n, reason: REASON })).rejects.toThrow("does not exist");
		await expect(retractSubmission({ submissionId: 8n, reason: "   " })).rejects.toBeInstanceOf(OperatorActionError);
		await expect(retractSubmission({ submissionId: 8n, reason: "x".repeat(2_001) })).rejects.toThrow("keep it under 2000");
		expect((await SubmissionsEntity.get(8n))!.status).toBe("reported");
		// A case that filed nothing yet is retracted all the same.
		const outcome = await retractSubmission({ submissionId: 8n, reason: REASON });
		expect(outcome.routes).toEqual([]);
		expect((await SubmissionsEntity.get(8n))!.status).toBe("retracted");
	});
});

describe("what a retraction cannot know yet, and runs at once", () => {
	test("a run crossing its provider's boundary, a job holding a reached route, and a report job still running are in flight, in the dry run as in the real run", async () => {
		const { site } = await seedCase();
		const db = await getDb();
		// A mail route whose run is crossing the boundary with no job left to settle it: what it reached is not known.
		const crossing = await insertRoute(site, "crossing-host", "running");
		db.insert(abuseProviderRuns).values({ id: generateId(), reportId: site.reportId, routeId: crossing, providerPayload: {}, payloadHash: "h", correlationKey: `run:${crossing}`, executionStatus: "submission_started" }).run();
		// The host's route reached its provider, and a worker holds a job of it right now.
		const host = (await AbuseRepository.listRoutes(site.reportId)).find((route) => route.providerRegistryKey === "origin-host-email")!;
		db.insert(jobs).values({ id: generateId(), jobType: "send_email", reportId: site.reportId, routeId: host.id, payload: {}, status: "running", leaseOwner: "other", leaseExpiresAt: new Date(Date.now() + 3_600_000), nextAttemptAt: AT }).run();
		// The report's resolution runs right now and may add routes after the retraction read them.
		db.insert(jobs).values({ id: generateId(), jobType: "resolve_report", reportId: site.reportId, payload: {}, status: "running", leaseOwner: "other", leaseExpiresAt: new Date(Date.now() + 3_600_000), nextAttemptAt: AT }).run();
		const { providerFor } = providers();
		const sent = recordingSend();

		const dry = await retractSubmission({ submissionId: CASE, reason: REASON, dryRun: true }, { send: sent.send, providerFor, now: () => AT });
		const real = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		for (const outcome of [dry, real]) {
			const action = (id: bigint) => outcome.routes.find((route) => route.routeId === id.toString())!.action;
			expect(action(crossing)).toBe("in_flight");
			expect(action(host.id)).toBe("in_flight");
			expect(outcome.inFlightReports).toEqual([site.reportId.toString()]);
		}
		// The dry run says exactly what the run then did.
		const asDone = { would_send: "retraction_sent" } as Record<string, string>;
		expect(Object.fromEntries(dry.routes.map((route) => [route.routeId, asDone[route.action] ?? route.action]))).toEqual(Object.fromEntries(real.routes.map((route) => [route.routeId, route.action])));
		expect(sent.sent.map((mail) => mail.recipient)).toEqual(["abusereply@cloudflare.com"]);
		expect((await AbuseRepository.getRoute(crossing))!.status).toBe("running");
	});

	test("a step left for a provider without a channel is settled once a later run finds one, so it is never sent twice", async () => {
		const { payloadHost } = await seedCase();
		const db = await getDb();
		const lost = (await AbuseRepository.listRoutes(payloadHost.reportId)).find((route) => route.providerRegistryKey === "cloudflare")!;
		// The receipt lookup gave up: nothing left to find the receipt, so the operator is asked.
		db.update(jobs).set({ status: "failed" }).where(and(eq(jobs.routeId, lost.id), eq(jobs.jobType, "find_provider_receipt"))).run();
		const { providerFor } = providers();
		const sent = recordingSend();
		const first = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		expect(first.routes.find((route) => route.routeId === lost.id.toString())!.action).toBe("manual_step");
		expect((await openEscalationSteps()).filter((step) => step.kind === "retraction").map((step) => step.provider)).toContain("Cloudflare Abuse");

		// The receipt turns up after all (the operator reconciled the lost answer).
		db.update(abuseProviderRuns).set({ executionStatus: "completed", confirmationId: "f00dcafe12345678" }).where(eq(abuseProviderRuns.routeId, lost.id)).run();
		const second = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		expect(second.routes.find((route) => route.routeId === lost.id.toString())).toMatchObject({ action: "retraction_sent", to: "abusereply@cloudflare.com" });
		expect(sent.sent.filter((mail) => mail.subject.startsWith("[f00dcafe12345678]"))).toHaveLength(1);
		expect((await openEscalationSteps()).filter((step) => step.kind === "retraction").map((step) => step.provider)).not.toContain("Cloudflare Abuse");
		const resolved = (await eventsOfType("escalation.step_resolved")).filter((event) => event.routeId === lost.id);
		expect(resolved.map((event) => (event.data as { resolution: string }).resolution)).toEqual(["sent_automatically"]);
		// A third run neither sends nor settles it again.
		await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		expect(sent.sent.filter((mail) => mail.subject.startsWith("[f00dcafe12345678]"))).toHaveLength(1);
		expect((await eventsOfType("escalation.step_resolved")).filter((event) => event.routeId === lost.id)).toHaveLength(1);
	});

	test("two runs at once (a double click, the script beside the API): one runs, the other is refused, and every provider is told once", async () => {
		await seedCase();
		const { providerFor } = providers();
		const recorder = recordingSend();
		const slowSend = (async (params) => {
			await new Promise((resolve) => setTimeout(resolve, 30));
			return recorder.send(params);
		}) as typeof sendAbuseEmailRoute;
		const results = await Promise.allSettled([
			retractSubmission({ submissionId: CASE, reason: REASON }, { send: slowSend, providerFor, now: () => AT }),
			retractSubmission({ submissionId: CASE, reason: REASON }, { send: slowSend, providerFor, now: () => AT }),
		]);
		expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
		expect(refused.reason).toBeInstanceOf(OperatorActionError);
		expect(String(refused.reason.message)).toContain("is running right now");
		expect(recorder.sent.map((mail) => mail.recipient).sort()).toEqual(["abuse-ams@v-sys.org", "abusereply@cloudflare.com"]);
		// Once it ended, the case may be run again.
		await retractSubmission({ submissionId: CASE, reason: REASON }, { send: slowSend, providerFor, now: () => AT });
		expect(recorder.sent).toHaveLength(2);
	});

	test("two senders of one notice at once send it once", async () => {
		const { site } = await seedCase();
		const cloudflare = (await AbuseRepository.listRoutes(site.reportId)).find((route) => route.providerRegistryKey === "cloudflare")!;
		const recorder = recordingSend();
		const slowSend = (async (params) => {
			await new Promise((resolve) => setTimeout(resolve, 30));
			return recorder.send(params);
		}) as typeof sendAbuseEmailRoute;
		const notice = { body: "Please take no action.", attachments: [], correlationKey: `retraction:${cloudflare.id}` };
		const outcomes = await Promise.all([sendRouteNotice(cloudflare, notice, { send: slowSend }), sendRouteNotice(cloudflare, notice, { send: slowSend })]);
		// The second finds it claimed: in flight, since the holder may still fail.
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["in_flight", "sent"]);
		expect(recorder.sent).toHaveLength(1);
		expect(await sendRouteNotice(cloudflare, notice, { send: slowSend })).toEqual({ status: "already_sent" });
	});
});

describe("the claims of a run", () => {
	test("a crashed run's claim blocks the next run only until its short lease lapses, and the refusal says when", async () => {
		await seedCase();
		const db = await getDb();
		const lapses = new Date(Date.now() + 90_000);
		db.insert(abuseLocks).values({ lockKey: `retraction:${CASE}`, owner: "crashed-run", leaseExpiresAt: lapses }).run();
		await expect(retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT })).rejects.toThrow(`its claim lapses at ${lapses.toISOString()}`);
		db.update(abuseLocks).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(abuseLocks.lockKey, `retraction:${CASE}`)).run();
		expect((await retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT })).verdict.reason).toBe(REASON);
		// The run that finished gave its claim back.
		expect(db.select().from(abuseLocks).where(eq(abuseLocks.lockKey, `retraction:${CASE}`)).all()).toEqual([]);
	});

	test("a live run keeps renewing its claim, so a second run is refused for as long as the first runs, however long that is", async () => {
		await seedCase();
		const recorder = recordingSend();
		const slowSend = (async (params) => {
			await new Promise((resolve) => setTimeout(resolve, 200));
			return recorder.send(params);
		}) as typeof sendAbuseEmailRoute;
		const claim = { leaseMs: 120, heartbeatMs: 25 };
		const first = retractSubmission({ submissionId: CASE, reason: REASON }, { send: slowSend, providerFor: providers().providerFor, now: () => AT, claim });
		// Well past one lease: only the heartbeat keeps the claim alive.
		await new Promise((resolve) => setTimeout(resolve, 300));
		await expect(retractSubmission({ submissionId: CASE, reason: REASON }, { send: slowSend, providerFor: providers().providerFor, now: () => AT, claim })).rejects.toThrow("is running right now");
		await first;
		expect(recorder.sent).toHaveLength(2);
	});

	test("a message another sender holds right now is in flight: no step is settled on its account until it is known to have gone", async () => {
		const { payloadHost } = await seedCase();
		const db = await getDb();
		const lost = (await AbuseRepository.listRoutes(payloadHost.reportId)).find((route) => route.providerRegistryKey === "cloudflare")!;
		db.update(jobs).set({ status: "failed" }).where(and(eq(jobs.routeId, lost.id), eq(jobs.jobType, "find_provider_receipt"))).run();
		const { providerFor } = providers();
		const sent = recordingSend();
		await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		const openFor = async () => (await openEscalationSteps()).filter((step) => step.kind === "retraction" && step.provider === "Cloudflare Abuse");
		expect(await openFor()).toHaveLength(1);

		db.update(abuseProviderRuns).set({ executionStatus: "completed", confirmationId: "f00dcafe12345678" }).where(eq(abuseProviderRuns.routeId, lost.id)).run();
		db.insert(abuseLocks).values({ lockKey: `notice:retraction:${lost.id}`, owner: "another-sender", leaseExpiresAt: new Date(Date.now() + 60_000) }).run();
		const held = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		expect(held.routes.find((route) => route.routeId === lost.id.toString())!.action).toBe("in_flight");
		expect(await openFor()).toHaveLength(1);
		expect(sent.sent.filter((mail) => mail.subject.startsWith("[f00dcafe12345678]"))).toHaveLength(0);

		// The other sender gave up without sending: the next run sends it and settles the step.
		db.delete(abuseLocks).where(eq(abuseLocks.lockKey, `notice:retraction:${lost.id}`)).run();
		const after = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		expect(after.routes.find((route) => route.routeId === lost.id.toString())!.action).toBe("retraction_sent");
		expect(await openFor()).toEqual([]);
	});

	test("another report of a blocked group filed while the case was being read is listed, in the dry run and the run", async () => {
		await seedCase();
		const request = await validateAbuseReportRequest({ targets: ["trylevo.app"], allegationCategory: "phishing", description: "Phishing.", observedUrls: [{ target: "trylevo.app", urls: ["https://trylevo.app/other"] }] });
		const other = (await AbuseRepository.createReport({ request, reporter: {} })).reportId;
		const unrelated = await AbuseRepository.createReport({ request: await validateAbuseReportRequest({ targets: ["levo-mac.com"], allegationCategory: "phishing", description: "Phishing." }), reporter: {} });
		const options = { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT };
		expect((await retractSubmission({ submissionId: CASE, reason: REASON, dryRun: true }, options)).otherReportsInBlockedGroups).toEqual([other.toString()]);
		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON }, options);
		expect(outcome.otherReportsInBlockedGroups).toEqual([other.toString()]);
		expect(outcome.otherReportsInBlockedGroups).not.toContain(unrelated.reportId.toString());
		// It stands on its own: listed for the operator, not withdrawn.
		expect((await AbuseRepository.getReport(other))!.status).not.toBe("canceled");
	});
});

describe("other cases its reports name", () => {
	test("a re-submission of the same site falls with it, and no rebuild brings it back", async () => {
		const { site } = await seedCase();
		const again = 382288122546757001n;
		await SubmissionsEntity.create({ id: again, kind: "website", data: { kind: "website", website: { url: "https://trylevo.app/download" } }, dedupeKey: "website-trylevo.app/download", status: "reported", siteGroup: "trylevo.app" });
		(await getDb()).insert(abuseReportCases).values({ id: generateId(), reportId: site.reportId, submissionId: again }).run();
		expect((await CampaignRepository.listConfirmedSites()).map((member) => member.submissionId)).toContain(again);

		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT });
		expect(outcome.cases).toEqual([CASE.toString(), again.toString()]);
		expect((await SubmissionsEntity.get(again))!).toMatchObject({ status: "retracted", verdictOverride: { reason: REASON } });
		expect((await CampaignRepository.listConfirmedSites()).map((member) => member.submissionId)).not.toContain(again);
	});

	test("a case of another site group stands on its own verdict: the retraction refuses until it is handled, and the dry run names it", async () => {
		const { site } = await seedCase();
		const lure = 382288122546757002n;
		await SubmissionsEntity.create({ id: lure, kind: "website", data: { kind: "website", website: { url: "https://lure.example.org/x" } }, dedupeKey: "website-lure.example.org", status: "reported", siteGroup: "example.org" });
		(await getDb()).insert(abuseReportCases).values({ id: generateId(), reportId: site.reportId, submissionId: lure }).run();
		const { providerFor } = providers();
		const sent = recordingSend();

		const dry = await retractSubmission({ submissionId: CASE, reason: REASON, dryRun: true }, { send: sent.send, providerFor, now: () => AT });
		expect(dry.standingCases).toEqual([{ submissionId: lure.toString(), reportId: site.reportId.toString() }]);
		await expect(retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT })).rejects.toThrow(`case ${lure}`);
		expect((await SubmissionsEntity.get(CASE))!.status).toBe("reported");
		expect((await AbuseRepository.getReport(site.reportId))!.status).toBe("waiting_provider");
		expect(sent.sent).toHaveLength(0);

		// The operator finds the lure wrong too and retracts it first.
		await retractSubmission({ submissionId: lure, reason: "The lure linked to Levo's own site." }, { send: sent.send, providerFor, now: () => AT });
		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: sent.send, providerFor, now: () => AT });
		expect(outcome.standingCases).toEqual([]);
		expect((await SubmissionsEntity.get(CASE))!.status).toBe("retracted");
	});
});

describe("retracting some sites of a case whose other findings stand", () => {
	test("withdraws what it reported about them, tells their providers once, blocks those found the brand's, and the case keeps its verdict and its other reports", async () => {
		const { site, payloadHost } = await seedCase();
		const { issues, providerFor } = providers();
		const sent = recordingSend();
		const reason = "hostsync.pro is a legitimate hosting provider's own site.";
		const dry = await retractSubmission({ submissionId: CASE, reason, sites: ["hostsync.pro"], dryRun: true }, { send: sent.send, providerFor, now: () => AT });
		// The site named is the one found legitimate: the target itself.
		expect(dry.routes.find((route) => route.provider === "Netcraft")!.text).toContain(`hostsync.pro belongs to the legitimate brand. ${reason}`);

		const outcome = await retractSubmission({ submissionId: CASE, reason, sites: ["hostsync.pro"], block: ["hostsync.pro"] }, { send: sent.send, providerFor, now: () => AT });

		expect(outcome).toMatchObject({ cases: [], reports: [payloadHost.reportId.toString()], siteGroups: ["hostsync.pro"], campaigns: [], leftReports: [] });
		expect(new Set(outcome.routes.map((route) => route.reportId))).toEqual(new Set([payloadHost.reportId.toString()]));
		const netcraft = outcome.routes.find((route) => route.provider === "Netcraft")!;
		expect(netcraft.action).toBe("retraction_sent");
		expect((await AbuseRepository.getReport(payloadHost.reportId))!.status).toBe("canceled");
		expect((await AbuseRepository.getReport(site.reportId))!.status).toBe("waiting_provider");
		expect((await SubmissionsEntity.get(CASE))!).toMatchObject({ status: "reported", verdictOverride: null });
		expect(await retractedSiteGroup("https://hostsync.pro/x")).toMatchObject({ siteGroup: "hostsync.pro", reason });
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();

		const told = sent.sent.length + issues.length;
		const again = await retractSubmission({ submissionId: CASE, reason, sites: ["hostsync.pro"] }, { send: sent.send, providerFor, now: () => AT });
		expect(again.routes.every((route) => ["canceled", "already_retracted", "manual_step", "in_flight"].includes(route.action))).toBeTrue();
		expect(sent.sent.length + issues.length).toBe(told);
	});

	test("a site is named by its site group, and only a site withdrawn is blocked", async () => {
		await seedCase();
		await expect(retractSubmission({ submissionId: CASE, reason: REASON, sites: ["hostsync.pro"], block: ["trylevo.app"] }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT })).rejects.toThrow("name trylevo.app as a site too");
		await expect(retractSubmission({ submissionId: CASE, reason: REASON, block: ["trylevo.app"] }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT })).rejects.toThrow("name trylevo.app as a site too");
		await expect(retractSubmission({ submissionId: CASE, reason: REASON, sites: ["www.trylevo.app"] }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT })).rejects.toThrow("trylevo.app, not www.trylevo.app");
		await expect(retractSubmission({ submissionId: CASE, reason: REASON, sites: ["https://trylevo.app/"] }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT })).rejects.toThrow("Name each site by its site group");
	});

	test("a case that joined the report of a site found legitimate leaves it, and the case that owns the report can then be retracted", async () => {
		const { site } = await seedCase();
		const funnel = 382288122546757003n;
		await SubmissionsEntity.create({ id: funnel, kind: "website", data: { kind: "website", website: { url: "https://lure.example.org/warning" } }, dedupeKey: "website-lure.example.org/warning", status: "reported", siteGroup: "example.org" });
		(await getDb()).insert(abuseReportCases).values({ id: generateId(), reportId: site.reportId, submissionId: funnel }).run();
		const deps = { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT };

		// The funnel stands on the site's report: neither the whole case nor its site alone is retracted under it.
		await expect(retractSubmission({ submissionId: CASE, reason: REASON }, deps)).rejects.toThrow(`case ${funnel}`);
		await expect(retractSubmission({ submissionId: CASE, reason: REASON, sites: ["trylevo.app"] }, deps)).rejects.toThrow(`case ${funnel}`);

		const left = await retractSubmission({ submissionId: funnel, reason: REASON, sites: ["trylevo.app"] }, deps);
		expect(left).toMatchObject({ cases: [], reports: [], leftReports: [site.reportId.toString()], routes: [] });
		expect((await SubmissionsEntity.get(funnel))!.status).toBe("reported");
		expect(await AbuseRepository.listJoinedCaseLinks(site.reportId)).toEqual([]);
		// Withdrawn, not blocked: no `block` named it.
		expect(left.siteGroups).toEqual([]);
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();
		expect((await eventsOfType(CASE_LEFT_REPORT_EVENT)).map((event) => event.data)).toEqual([{
			submissionId: funnel.toString(), reason: REASON,
			correction: { site: "trylevo.app", sites: ["trylevo.app"], blocked: [], ownership: "verified", at: AT.toISOString() },
		}]);
		expect(await siteCorrections(funnel)).toEqual([{ site: "trylevo.app", sites: ["trylevo.app"], blocked: [], ownership: "verified", reason: REASON, at: AT.toISOString() }]);
		expect(await siteCorrections(CASE)).toEqual([]);
		const replay = await retractSubmission({ submissionId: funnel, reason: "Changed after the case left the report.", notLegitimate: true }, deps);
		expect(replay.verdict).toEqual(left.verdict);
		expect(replay.cases).toEqual([]);
		expect(replay.routes).toEqual([]);

		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON }, deps);
		expect(outcome.standingCases).toEqual([]);
		expect((await SubmissionsEntity.get(CASE))!.status).toBe("retracted");
	});

	test("a case that only joined another case's site report names that site in its notices, not the link it was submitted as", async () => {
		const { site, payloadHost } = await seedCase();
		const lure = 382288122546757004n;
		await SubmissionsEntity.create({ id: lure, kind: "website", data: { kind: "website", website: { url: "https://track.example.net/click?id=1" } }, dedupeKey: "website-track.example.net", status: "reported", siteGroup: "example.net" });
		(await getDb()).insert(abuseReportCases).values({ id: generateId(), reportId: site.reportId, submissionId: lure }).run();
		// Its own report is only the data drop its visit saw; the site's report is the other case's, which it joined.
		(await getDb()).update(abuseReports).set({ submissionId: lure, idempotencyKey: `exfil:${lure}:drop` }).where(eq(abuseReports.id, payloadHost.reportId)).run();

		const dry = await retractSubmission({ submissionId: lure, reason: REASON, dryRun: true }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT });
		const netcraft = dry.routes.find((route) => route.provider === "Netcraft")!;
		expect(netcraft.text).toContain("hostsync.pro was reported as part of trylevo.app, which belongs to the legitimate brand.");
		expect(netcraft.text).not.toContain("track.example.net");
	});

	test("an overlapping site withdrawal never certifies or blocks a site previously withdrawn with notLegitimate", async () => {
		await seedCase();
		await SubmissionsEntity.update(CASE, {
			data: {
				kind: "website",
				website: {
					url: "https://trylevo.app/",
					routes: [{
						hops: [
							{ index: 0, url: "https://trylevo.app/", hostname: "trylevo.app", status: 200, contentCaptured: true },
							{ index: 1, url: "https://hostsync.pro/hgp03m/LNcf8Kpm6qWr", hostname: "hostsync.pro", status: 200, contentCaptured: true },
						],
						analyzedHopIndex: 0,
						siteAssessments: [
							{ hopIndex: 0, judgedHopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to Levo" },
							{ hopIndex: 1, judgedHopIndex: 1, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "HostSync payload" },
						],
					}],
				},
			},
		});
		const { providerFor } = providers();
		const sent = recordingSend();
		const deps = { send: sent.send, providerFor, now: () => AT };

		await retractSubmission({ submissionId: CASE, reason: "trylevo.app collects nothing; owner unverified.", sites: ["trylevo.app"], notLegitimate: true }, deps);
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();
		const afterFirst = (await publicCase((await SubmissionsEntity.get(CASE))!))!;
		expect(afterFirst.data.kind === "website" ? afterFirst.data.website.routes![0]!.siteAssessments![0]!.finding : undefined).toBe("insufficient_evidence");

		// Passing block on the previously unverified site must be refused without blocking it.
		await expect(retractSubmission({
			submissionId: CASE,
			reason: "hostsync.pro belongs to HostSync.",
			sites: ["trylevo.app", "hostsync.pro"],
			block: ["trylevo.app"],
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();

		// Overlapping site withdrawal with default verified ownership must only certify newly withdrawn hostsync.pro.
		const dry = await retractSubmission({
			submissionId: CASE,
			reason: "hostsync.pro belongs to HostSync.",
			sites: ["trylevo.app", "hostsync.pro"],
			dryRun: true,
		}, deps);
		const dryHostsyncNotice = dry.routes.find((route) => route.target === "hostsync.pro" && route.text)?.text ?? "";
		expect(dryHostsyncNotice).toContain("hostsync.pro belongs to the legitimate brand.");
		expect(dryHostsyncNotice).not.toContain("trylevo.app, which belongs to the legitimate brand");

		const second = await retractSubmission({
			submissionId: CASE,
			reason: "hostsync.pro belongs to HostSync.",
			sites: ["trylevo.app", "hostsync.pro"],
		}, deps);
		const manualHostsync = second.routes.find((route) => route.target === "hostsync.pro" && route.text)?.text ?? "";
		expect(manualHostsync).toContain("hostsync.pro belongs to the legitimate brand.");
		expect(manualHostsync).not.toContain("trylevo.app, which belongs to the legitimate brand");
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();

		const shown = (await publicCase((await SubmissionsEntity.get(CASE))!))!;
		const assessments = shown.data.kind === "website" ? shown.data.website.routes![0]!.siteAssessments! : [];
		expect(assessments[0]!.finding).toBe("insufficient_evidence");
		expect(assessments[1]!.finding).toBe("benign");
		expect(await siteCorrections(CASE)).toMatchObject([
			{ site: "trylevo.app", sites: ["trylevo.app"], ownership: "unverified" },
			{ site: "hostsync.pro", sites: ["hostsync.pro"], ownership: "verified" },
		]);
	});

	test("a superseded non-retraction canceled report does not poison previouslyWithdrawn when blocking and recording a site", async () => {
		const { site, payloadHost } = await seedCase();
		await SubmissionsEntity.update(CASE, {
			data: {
				kind: "website",
				website: {
					url: "https://trylevo.app/",
					routes: [{
						hops: [
							{ index: 0, url: "https://trylevo.app/", hostname: "trylevo.app", status: 200, contentCaptured: true },
							{ index: 1, url: "https://hostsync.pro/hgp03m/LNcf8Kpm6qWr", hostname: "hostsync.pro", status: 200, contentCaptured: true },
						],
						analyzedHopIndex: 0,
						siteAssessments: [
							{ hopIndex: 0, judgedHopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to Levo" },
							{ hopIndex: 1, judgedHopIndex: 1, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "HostSync payload" },
						],
					}],
				},
			},
		});
		const db = await getDb();
		// Simulate a superseded canceled report (no report.retracted event) for trylevo.app.
		db.update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, site.reportId)).run();
		db.update(abuseProviderRoutes).set({ status: "canceled" }).where(eq(abuseProviderRoutes.reportId, site.reportId)).run();

		// Case joins a surviving open report for trylevo.app owned by another case.
		const otherCase = 382288122546757010n;
		await SubmissionsEntity.create({ id: otherCase, kind: "website", data: { kind: "website", website: { url: "https://www.trylevo.app/" } }, dedupeKey: "website-www.trylevo.app-surviving", status: "reported", siteGroup: "trylevo.app" });
		const surviving = await AbuseRepository.createReport({
			submissionId: otherCase,
			request: await validateAbuseReportRequest({
				targets: ["trylevo.app"],
				allegationCategory: "phishing",
				description: "Surviving trylevo report.",
				observedUrls: [{ target: "trylevo.app", urls: ["https://trylevo.app/"] }],
			}),
			reporter: {},
		});
		db.insert(abuseReportCases).values({ id: generateId(), reportId: surviving.reportId, submissionId: CASE }).run();

		const deps = { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT };
		const outcome = await retractSubmission({
			submissionId: CASE,
			reason: REASON,
			sites: ["trylevo.app", "hostsync.pro"],
			block: ["trylevo.app"],
		}, deps);

		expect(outcome.siteGroups).toEqual(["trylevo.app"]);
		expect(outcome.leftReports).toEqual([surviving.reportId.toString()]);
		expect((await AbuseRepository.getReport(payloadHost.reportId))!.status).toBe("canceled");
		expect(await retractedSiteGroup("https://trylevo.app/")).toMatchObject({ siteGroup: "trylevo.app", reason: REASON });
		expect(await siteCorrections(CASE)).toMatchObject([
			{ site: "trylevo.app", sites: ["trylevo.app", "hostsync.pro"], blocked: ["trylevo.app"], ownership: "verified" },
			{ site: "trylevo.app", sites: ["trylevo.app", "hostsync.pro"], blocked: ["trylevo.app"], ownership: "verified" },
		]);

		const shown = (await publicCase((await SubmissionsEntity.get(CASE))!))!;
		const assessments = shown.data.kind === "website" ? shown.data.website.routes![0]!.siteAssessments! : [];
		expect(assessments[0]!.finding).toBe("benign");
		expect(assessments[1]!.finding).toBe("insufficient_evidence");
	});

	test("refuses an overlapping verified call when an open subdomain report exists in a previously unverified site group", async () => {
		await seedCase();
		const { issues, providerFor } = providers();
		const sent = recordingSend();
		const deps = { send: sent.send, providerFor, now: () => AT };

		await retractSubmission({
			submissionId: CASE,
			reason: "trylevo.app collects nothing; owner unverified.",
			sites: ["trylevo.app"],
			notLegitimate: true,
		}, deps);

		// An open report for a subdomain of trylevo.app with a delivered route remains open.
		const apiReport = await AbuseRepository.createReport({
			submissionId: CASE,
			request: await validateAbuseReportRequest({
				idempotencyKey: `exfil:${CASE}:api.trylevo.app`,
				targets: ["api.trylevo.app"],
				allegationCategory: "phishing",
				description: "API collector on trylevo subdomain.",
				observedUrls: [{ target: "api.trylevo.app", urls: ["https://api.trylevo.app/collect"] }],
			}),
			reporter: {},
		});
		expect(apiReport.created).toBeTrue();
		const [apiTarget] = await AbuseRepository.listTargets(apiReport.reportId);
		const apiRoute = await insertRoute({ reportId: apiReport.reportId, targetId: apiTarget!.id }, "api-host", "awaiting_provider_reply");
		(await getDb()).insert(abuseProviderRuns).values({
			id: generateId(),
			reportId: apiReport.reportId,
			routeId: apiRoute,
			providerPayload: {},
			payloadHash: "h-api",
			correlationKey: `run:${apiRoute}`,
			executionStatus: "delivered",
		}).run();

		const sentBefore = sent.sent.length;
		const issuesBefore = issues.length;

		await expect(retractSubmission({
			submissionId: CASE,
			reason: "hostsync.pro belongs to HostSync.",
			sites: ["trylevo.app", "hostsync.pro"],
			dryRun: true,
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);

		await expect(retractSubmission({
			submissionId: CASE,
			reason: "hostsync.pro belongs to HostSync.",
			sites: ["trylevo.app", "hostsync.pro"],
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);

		expect(sent.sent).toHaveLength(sentBefore);
		expect(issues).toHaveLength(issuesBefore);
		expect((await AbuseRepository.getReport(apiReport.reportId))!.status).not.toBe("canceled");
	});

	test("refuses a mismatched sites union containing only already-withdrawn sites while preserving exact retries", async () => {
		await seedCase();
		const { providerFor } = providers();
		const sent = recordingSend();
		const deps = { send: sent.send, providerFor, now: () => AT };

		const unverifiedReason = "trylevo.app collects nothing; owner unverified.";
		const verifiedReason = "hostsync.pro belongs to HostSync.";
		await retractSubmission({ submissionId: CASE, reason: unverifiedReason, sites: ["trylevo.app"], notLegitimate: true }, deps);
		await retractSubmission({ submissionId: CASE, reason: verifiedReason, sites: ["hostsync.pro"] }, deps);

		// A mismatched union covering only already-withdrawn sites must be refused.
		await expect(retractSubmission({
			submissionId: CASE,
			reason: "Combined follow-up.",
			sites: ["trylevo.app", "hostsync.pro"],
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);
		await expect(retractSubmission({
			submissionId: CASE,
			reason: "Combined follow-up.",
			sites: ["trylevo.app", "hostsync.pro"],
			dryRun: true,
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);

		// Exact retry of a single prior scope still works cleanly and preserves its recorded verdict.
		const retryUnverified = await retractSubmission({
			submissionId: CASE,
			reason: "Different text should be ignored on exact retry.",
			sites: ["trylevo.app"],
		}, deps);
		expect(retryUnverified.verdict).toEqual({
			verdict: "insufficient_evidence",
			ownership: "unverified",
			reason: unverifiedReason,
			at: AT.toISOString(),
		});
		expect(retryUnverified.siteGroups).toEqual([]);

		const retryVerified = await retractSubmission({
			submissionId: CASE,
			reason: "Different text should be ignored on exact retry.",
			sites: ["hostsync.pro"],
		}, deps);
		expect(retryVerified.verdict).toEqual({
			verdict: "benign",
			ownership: "verified",
			reason: verifiedReason,
			at: AT.toISOString(),
		});
	});

	test("wholeCase: true refuses to endorse an open subdomain report in a support-infrastructure site previously withdrawn unblocked", async () => {
		await seedCase();
		const { issues, providerFor } = providers();
		const sent = recordingSend();
		const deps = { send: sent.send, providerFor, now: () => AT };

		// Withdraw trylevo.app (verified + blocked) alongside support-infrastructure hostsync.pro (unblocked).
		await retractSubmission({
			submissionId: CASE,
			reason: REASON,
			sites: ["trylevo.app", "hostsync.pro"],
			block: ["trylevo.app"],
		}, deps);

		// A separate open report for cdn.hostsync.pro remains open on the case.
		const cdnReport = await AbuseRepository.createReport({
			submissionId: CASE,
			request: await validateAbuseReportRequest({
				idempotencyKey: `exfil:${CASE}:cdn.hostsync.pro`,
				targets: ["cdn.hostsync.pro"],
				allegationCategory: "phishing",
				description: "CDN asset host on hostsync.pro.",
				observedUrls: [{ target: "cdn.hostsync.pro", urls: ["https://cdn.hostsync.pro/bundle.js"] }],
			}),
			reporter: {},
		});
		expect(cdnReport.created).toBeTrue();
		const [cdnTarget] = await AbuseRepository.listTargets(cdnReport.reportId);
		await insertRoute({ reportId: cdnReport.reportId, targetId: cdnTarget!.id }, "cdn-host", "awaiting_provider_reply");

		const sentBefore = sent.sent.length;
		const issuesBefore = issues.length;

		await expect(retractSubmission({
			submissionId: CASE,
			reason: REASON,
			wholeCase: true,
			dryRun: true,
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);

		await expect(retractSubmission({
			submissionId: CASE,
			reason: REASON,
			wholeCase: true,
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);

		expect(sent.sent).toHaveLength(sentBefore);
		expect(issues).toHaveLength(issuesBefore);
		expect((await AbuseRepository.getReport(cdnReport.reportId))!.status).not.toBe("canceled");
		expect((await SubmissionsEntity.get(CASE))!.status).toBe("reported");
	});

	test("wholeCase: true refuses to endorse or block an open primary report in a site group previously left with notLegitimate", async () => {
		const otherOwner = 382288122546757020n;
		await SubmissionsEntity.create({
			id: otherOwner,
			kind: "website",
			data: { kind: "website", website: { url: "https://trylevo.app/" } },
			dedupeKey: "website-trylevo.app-other-owner",
			status: "reported",
			siteGroup: "trylevo.app",
		});
		const sharedReport = await AbuseRepository.createReport({
			submissionId: otherOwner,
			request: await validateAbuseReportRequest({
				targets: ["trylevo.app"],
				allegationCategory: "phishing",
				description: "Shared trylevo.app report.",
				observedUrls: [{ target: "trylevo.app", urls: ["https://trylevo.app/"] }],
			}),
			reporter: {},
		});

		await SubmissionsEntity.create({
			id: CASE,
			kind: "website",
			data: { kind: "website", website: { url: "https://trylevo.app/login" } },
			dedupeKey: "website-trylevo.app-joiner-case",
			status: "reported",
			siteGroup: "trylevo.app",
		});
		(await getDb()).insert(abuseReportCases).values({ id: generateId(), reportId: sharedReport.reportId, submissionId: CASE }).run();

		const { issues, providerFor } = providers();
		const sent = recordingSend();
		const deps = { send: sent.send, providerFor, now: () => AT };

		// Case leaves the joined trylevo.app report with notLegitimate: true (records CASE_LEFT_REPORT_EVENT on the other case's report).
		const left = await retractSubmission({
			submissionId: CASE,
			reason: "trylevo.app collects nothing; owner unverified.",
			sites: ["trylevo.app"],
			notLegitimate: true,
		}, deps);
		expect(left.leftReports).toEqual([sharedReport.reportId.toString()]);
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();

		// Case now owns an open primary report for api.trylevo.app (same site group trylevo.app).
		const apiPrimary = await AbuseRepository.createReport({
			submissionId: CASE,
			request: await validateAbuseReportRequest({
				targets: ["api.trylevo.app"],
				allegationCategory: "phishing",
				description: "Primary report for api.trylevo.app.",
				observedUrls: [{ target: "api.trylevo.app", urls: ["https://api.trylevo.app/auth"] }],
			}),
			reporter: {},
		});
		expect(apiPrimary.created).toBeTrue();
		const [apiTarget] = await AbuseRepository.listTargets(apiPrimary.reportId);
		await insertRoute({ reportId: apiPrimary.reportId, targetId: apiTarget!.id }, "api-primary-host", "awaiting_provider_reply");

		const sentBefore = sent.sent.length;
		const issuesBefore = issues.length;

		await expect(retractSubmission({
			submissionId: CASE,
			reason: REASON,
			wholeCase: true,
			dryRun: true,
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);

		await expect(retractSubmission({
			submissionId: CASE,
			reason: REASON,
			wholeCase: true,
		}, deps)).rejects.toBeInstanceOf(OperatorActionError);

		expect(sent.sent).toHaveLength(sentBefore);
		expect(issues).toHaveLength(issuesBefore);
		expect((await AbuseRepository.getReport(apiPrimary.reportId))!.status).not.toBe("canceled");
		expect((await SubmissionsEntity.get(CASE))!.status).toBe("reported");
		expect(await retractedSiteGroup("https://trylevo.app/")).toBeUndefined();
		expect(await retractedSiteGroup("https://api.trylevo.app/")).toBeUndefined();
	});
});

describe("a Netcraft submission several routes share", () => {
	test("an interrupted correction with an unknown receipt covers no route and cannot be sent again", async () => {
		const { payloadHost } = await seedCase();
		const payloadRoute = await netcraftRoute(payloadHost.reportId);
		await shareSubmission(payloadRoute, SITE_RECEIPT);
		let attempts = 0;
		const { providerFor } = providers(() => { attempts++; return new Error("lost receipt"); });
		const deps = { send: recordingSend().send, providerFor, now: () => AT };
		for (const dryRun of [false, true, false]) {
			const outcome = await retractSubmission({ submissionId: CASE, reason: REASON, dryRun }, deps);
			expect(outcome.routes.filter((route) => route.provider === "Netcraft").map(({ action }) => action)).toEqual(["in_flight", "in_flight"]);
			expect((await correctionProgress(CASE)).filter(({ provider }) => provider === "Netcraft").map(({ status }) => status)).toEqual(["in_flight", "in_flight"]);
		}
		expect(attempts).toBe(1);
		expect((await eventsOfType(RETRACTION_SENT_EVENT)).some((event) => event.routeId === payloadRoute)).toBeFalse();
	});

	// Netcraft takes one issue report per submission; reports it answered as duplicates share the earlier one's
	// (SpinPanda: 8 of 14 retractions refused with "Only one issue report per submission is permitted.").
	const SITE_RECEIPT = "B7nnhdCJv4yA4vbQKULKY9Uyns6TakMs";

	test("its routes are told in one issue report about all their URLs; the others are covered by it, once", async () => {
		const { site, payloadHost } = await seedCase();
		const [siteRoute, payloadRoute] = [await netcraftRoute(site.reportId), await netcraftRoute(payloadHost.reportId)];
		await shareSubmission(payloadRoute, SITE_RECEIPT);
		const { issues, providerFor } = providers();
		const deps = { send: recordingSend().send, providerFor, now: () => AT };

		const dry = await retractSubmission({ submissionId: CASE, reason: REASON, dryRun: true }, deps);
		expect(dry.routes.filter((route) => route.provider === "Netcraft").map(({ routeId, action, coveredBy }) => ({ routeId, action, coveredBy }))).toEqual([
			{ routeId: siteRoute.toString(), action: "would_send", coveredBy: undefined },
			{ routeId: payloadRoute.toString(), action: "covered", coveredBy: siteRoute.toString() },
		]);

		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON }, deps);
		expect(issues.map((issue) => ({ receipt: issue.confirmationId, urls: issue.reportedUrls }))).toEqual([
			{ receipt: SITE_RECEIPT, urls: ["https://trylevo.app/", "https://hostsync.pro/hgp03m/LNcf8Kpm6qWr"] },
		]);
		const told = outcome.routes.find((route) => route.routeId === siteRoute.toString())!;
		expect(told).toMatchObject({ action: "retraction_sent", messageId: expect.any(String) });
		expect(outcome.routes.find((route) => route.routeId === payloadRoute.toString())).toMatchObject({ action: "covered", coveredBy: siteRoute.toString(), messageId: told.messageId });
		const covered = (await eventsOfType(RETRACTION_SENT_EVENT)).filter((event) => event.routeId === payloadRoute);
		expect(covered.map((event) => event.data)).toEqual([{ to: "Netcraft", coveredBy: { routeId: siteRoute.toString(), messageId: told.messageId } }]);

		const again = await retractSubmission({ submissionId: CASE, reason: REASON }, deps);
		expect(issues).toHaveLength(1);
		expect(again.routes.find((route) => route.routeId === payloadRoute.toString())).toMatchObject({ action: "already_retracted", coveredBy: siteRoute.toString() });
		expect((await eventsOfType(RETRACTION_SENT_EVENT)).filter((event) => event.routeId === payloadRoute)).toHaveLength(1);
	});

	test("a route whose submission an earlier run already told, through another case's route, is covered: nothing is sent, its failure is settled", async () => {
		const { site, payloadHost } = await seedCase();
		const [siteRoute, payloadRoute] = [await netcraftRoute(site.reportId), await netcraftRoute(payloadHost.reportId)];
		const { issues, providerFor } = providers();
		const deps = { send: recordingSend().send, providerFor, now: () => AT };
		// The payload host's report is withdrawn first, and Netcraft is told about its submission.
		await retractSubmission({ submissionId: CASE, reason: REASON, sites: ["hostsync.pro"] }, deps);
		expect(issues.map((issue) => issue.confirmationId)).toEqual(["bBcsuHcDjgHGckx13NQPQQkvWGAyfzB6"]);
		// The site's route turns out to share that submission; its own earlier attempt was refused.
		await shareSubmission(siteRoute, "bBcsuHcDjgHGckx13NQPQQkvWGAyfzB6");

		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON, wholeCase: true }, deps);
		expect(issues).toHaveLength(1);
		expect(outcome.routes.find((route) => route.routeId === siteRoute.toString())).toMatchObject({ action: "covered", coveredBy: payloadRoute.toString() });
	});

	test("Netcraft's answer that the submission has its issue report, when none is ours, is a step for the operator, never a failure retried forever", async () => {
		const { site } = await seedCase();
		const siteRoute = await netcraftRoute(site.reportId);
		const used = () => new ProviderNoticeChannelUsedError("Netcraft refused the issue report: HTTP 400 {\"details\":[{\"message\":\"Invalid issue report. Only one issue report per submission is permitted.\"}]}");
		const outcome = await retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor: providers(used).providerFor, now: () => AT });
		expect(outcome.routes.find((route) => route.routeId === siteRoute.toString())).toMatchObject({ action: "manual_step" });
		expect((await eventsOfType(RETRACTION_FAILED_EVENT)).filter((event) => event.routeId === siteRoute)).toEqual([]);
		expect((await eventsOfType(RETRACTION_MANUAL_EVENT)).filter((event) => event.routeId === siteRoute)).toHaveLength(1);
	});
});

describe("the operator API", () => {
	const PASSWORD = "retraction-test-password-0123456789";
	const call = (id: bigint, body: unknown) => POST(new Request(`http://localhost/api/operator/submissions/${id}/retraction`, {
		method: "POST",
		headers: { authorization: `Basic ${Buffer.from(`operator:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	}), { params: Promise.resolve({ id: id.toString() }) });

	test("dry-runs and refuses a reason over the one shared limit, as the script does", async () => {
		const before = process.env.OPERATOR_PASSWORD;
		process.env.OPERATOR_PASSWORD = PASSWORD;
		try {
			await SubmissionsEntity.create({ id: 8n, kind: "website", data: { kind: "website", website: { url: "https://done.example/" } }, dedupeKey: "website-done", status: "reported" });
			const tooLong = await call(8n, { reason: "x".repeat(MAX_RETRACTION_REASON + 1) });
			expect(tooLong.status).toBe(409);
			expect(((await tooLong.json()) as { error: string }).error).toContain(`keep it under ${MAX_RETRACTION_REASON}`);
			const dry = await call(8n, { reason: "x".repeat(MAX_RETRACTION_REASON), dryRun: true });
			expect(dry.status).toBe(200);
			expect(((await dry.json()) as RetractionOutcome).dryRun).toBeTrue();
			const unvouched = await call(8n, { reason: "It collects nothing.", dryRun: true, notLegitimate: true });
			expect(unvouched.status).toBe(200);
			expect(((await unvouched.json()) as RetractionOutcome).siteGroups).toEqual([]);
			expect((await call(8n, { reason: "It collects nothing.", notLegitimate: "yes" })).status).toBe(400);
			expect((await SubmissionsEntity.get(8n))!.status).toBe("reported");
			expect((await call(8n, {})).status).toBe(400);
			// A recipient retry uses the recorded decision, never replacement text.
			const { busy } = await seedCase();
			expect((await call(CASE, { retryRouteId: "not-an-id" })).status).toBe(400);
			expect((await call(CASE, { retryRouteId: busy.toString(), reason: REASON })).status).toBe(400);
			expect((await call(CASE, { retryRouteId: busy.toString() })).status).toBe(409);
			await retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor: providers().providerFor });
			const check = await call(CASE, { retryRouteId: busy.toString() });
			expect(check.status).toBe(200);
			expect(await check.json()).toMatchObject({ ok: true, action: "in_flight", routeId: busy.toString() });
		} finally {
			if (before === undefined) delete process.env.OPERATOR_PASSWORD;
			else process.env.OPERATOR_PASSWORD = before;
		}
	});
});

describe("a retracted case's campaigns", () => {
	const collector = (value: string) => ({ kind: "operator_server" as const, value, links: true, evidence: {} });

	test("it leaves its campaign, sites linked only through it part, and no rebuild or link brings it back", async () => {
		const [retracted] = await confirmedCase(101n, { url: "https://dialogpay-test.net/register" });
		const [viaCollector] = await confirmedCase(102n, { url: "https://first-kit-test.com/" });
		const [viaPayment] = await confirmedCase(103n, { url: "https://second-kit-test.com/" });
		await CampaignRepository.recordIndicators(retracted!, [collector("collector:dialog-pay-test.com"), collector("payment:acct-1")]);
		await CampaignRepository.recordIndicators(viaCollector!, [collector("collector:dialog-pay-test.com")]);
		const campaign = (await CampaignRepository.recordIndicators(viaPayment!, [collector("payment:acct-1")]))!;
		await CampaignRepository.saveSiteFacts(retracted!, { language: "en", thumbnailArtifactId: null, blankCapture: false });
		expect(await CampaignRepository.memberCount(campaign)).toBe(3);

		const outcome = await retractSubmission({ submissionId: 101n, reason: "dialogpay-test.net is the real DialogPay's registration site." });
		expect(outcome.campaigns).toEqual([campaign.toString()]);
		const db = await getDb();
		expect(db.select().from(campaignMembers).where(eq(campaignMembers.submissionId, 101n)).all()).toEqual([]);
		expect(db.select().from(campaignIndicators).where(eq(campaignIndicators.submissionId, 101n)).all()).toEqual([]);
		expect(db.select().from(campaignSiteFacts).where(eq(campaignSiteFacts.submissionId, 101n)).all()).toEqual([]);
		const collectorCampaign = await CampaignRepository.campaignForMember(viaCollector!);
		const paymentCampaign = await CampaignRepository.campaignForMember(viaPayment!);
		expect(collectorCampaign).toBeDefined();
		expect(paymentCampaign).toBeDefined();
		expect(collectorCampaign).not.toBe(paymentCampaign);
		// One of the two keeps the id its referrals were filed under.
		expect([collectorCampaign, paymentCampaign]).toContain(campaign);
		expect((await db.select().from(jobs).where(and(eq(jobs.jobType, "describe_campaign"), eq(jobs.dedupeKey, `campaign-describe:${campaign}`))).all())).toHaveLength(1);

		// A rebuild links every confirmed site but the retracted one.
		await enqueueCampaignSweep("after-retraction");
		const linked = db.select().from(jobs).where(eq(jobs.jobType, "link_campaign")).all().map((job) => job.payload?.submissionId);
		expect(linked).not.toContain("101");
		expect(linked.sort()).toEqual(["102", "103"]);
		// A link that slipped through records its indicators, which link nothing and make it no member.
		await CampaignRepository.recordIndicators(retracted!, [collector("collector:dialog-pay-test.com"), collector("payment:acct-1")]);
		expect(await CampaignRepository.campaignForMember(retracted!)).toBeUndefined();
		expect(await CampaignRepository.campaignForMember(viaCollector!)).toBe(collectorCampaign);
		expect(await CampaignRepository.campaignForMember(viaPayment!)).toBe(paymentCampaign);
	});

	test("a retraction of one of its sites takes that site, and only it, out of the campaign at once; public renderings are told", async () => {
		const [kept, withdrawn] = await confirmedCase(201n, { url: "https://kept-kit-test.com/" }, { sites: ["https://kept-kit-test.com/", "https://withdrawn-test.net/login"] });
		const [other] = await confirmedCase(202n, { url: "https://other-kit-test.com/" });
		for (const member of [kept!, withdrawn!, other!]) await CampaignRepository.recordIndicators(member, [collector("collector:shared-test.com")]);
		await CampaignRepository.saveSiteFacts(withdrawn!, { language: "en", thumbnailArtifactId: null, blankCapture: false });
		const campaign = (await CampaignRepository.campaignForMember(kept!))!;
		expect(await CampaignRepository.memberCount(campaign)).toBe(3);
		let told = 0;
		onPublicWithdrawal(() => (told += 1));

		await retractSubmission({ submissionId: 201n, reason: "withdrawn-test.net is the brand's own site.", sites: ["withdrawn-test.net"] });
		expect((await AbuseRepository.getReport(withdrawn!.reportId))!.status).toBe("canceled");
		expect((await SubmissionsEntity.get(201n))!.status).toBe("reported");
		expect((await CampaignRepository.listMembers(campaign)).map((member) => member.url)).toEqual(["https://kept-kit-test.com/", "https://other-kit-test.com/"]);
		const db = await getDb();
		expect(db.select().from(campaignIndicators).where(eq(campaignIndicators.reportId, withdrawn!.reportId)).all()).toEqual([]);
		expect(db.select().from(campaignSiteFacts).where(eq(campaignSiteFacts.reportId, withdrawn!.reportId)).all()).toEqual([]);
		expect(told).toBe(1);
		// A later link of the case records the withdrawn site's indicators again: a canceled report confirms no site.
		await CampaignRepository.recordIndicators(withdrawn!, [collector("collector:shared-test.com")]);
		expect(await CampaignRepository.campaignForMember(withdrawn!)).toBeUndefined();
		expect((await CampaignRepository.listConfirmedSites()).map((member) => member.reportId)).not.toContain(withdrawn!.reportId);
	});

	test("a report canceled any other way (a dismissed malware report) leaves its campaign at the next regroup", async () => {
		const [dismissed] = await confirmedCase(301n, { url: "https://dismissed-test.com/" });
		const [standing] = await confirmedCase(302n, { url: "https://standing-test.com/" });
		await CampaignRepository.recordIndicators(dismissed!, [collector("collector:pair-test.com")]);
		const campaign = (await CampaignRepository.recordIndicators(standing!, [collector("collector:pair-test.com")]))!;
		expect(await CampaignRepository.memberCount(campaign)).toBe(2);
		(await getDb()).update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, dismissed!.reportId)).run();
		await CampaignRepository.recordIndicators(standing!, [collector("collector:pair-test.com")]);
		expect(await CampaignRepository.campaignForMember(dismissed!)).toBeUndefined();
		expect(await CampaignRepository.campaignForMember(standing!)).toBe(campaign);
	});
});

describe("how a retracted case is shown", () => {
	test("its page, card and list say it was retracted and why, and search engines are kept away", async () => {
		await seedCase();
		await retractSubmission({ submissionId: CASE, reason: REASON }, { send: recordingSend().send, providerFor: providers().providerFor, now: () => AT });
		const retracted = (await SubmissionsEntity.get(CASE))!;
		const seo = submissionSeo(retracted);
		expect(seo).toEqual({
			subject: "trylevo.app",
			verdict: "Report withdrawn · ownership verified",
			tone: "safe",
			title: "trylevo.app – Report withdrawn · ownership verified",
			description: expect.stringMatching(/^trylevo\.app was reported in error\. We verified ownership\. trylevo\.app is operated by Levo itself/),
			indexable: false,
		});
		expect(seo.title).not.toContain("scam");
		expect(seo.description.length).toBeLessThanOrEqual(160);
		expect(submissionStatusLabel(retracted.status, "phishing")).toBe("False positive");
		expect(submissionFilterOf("retracted")).toBe("no_threat");

		expect((await SubmissionsEntity.listSitemapEntries(100)).map((entry) => entry.id)).not.toContain(CASE);
		const tiles = await SubmissionsEntity.listTiles({ limit: 10, statuses: ["invalid", "retracted"] });
		expect(tiles.map((tile) => [tile.id, tile.status])).toEqual([[CASE, "retracted"]]);
		expect(await SubmissionsEntity.listTiles({ limit: 10, statuses: ["reported", "collected"] })).toEqual([]);
		// The public report list no longer lists its withdrawn reports.
		const { loadReportSummaries } = await import("@/lib/provider_stats/repository");
		expect((await loadReportSummaries()).map((summary) => summary.submissionId)).not.toContain(CASE);
		expect((await getDb()).select().from(abuseReports).where(eq(abuseReports.submissionId, CASE)).all()).toHaveLength(2);
	});
});
