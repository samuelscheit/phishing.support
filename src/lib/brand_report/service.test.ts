import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { validateAbuseReportRequest } from "../abuse/contracts";
import { abuseCaseTag } from "../abuse/mail/correlation";
import { sendAbuseEmailRoute } from "../abuse/mail/send";
import { AbuseRepository } from "../abuse/repository";
import { jobs } from "../abuse/schema";
import { sendEmail } from "../abuse/worker/email";
import { classifyReply } from "../abuse/worker/mail";
import type { CampaignMember } from "../campaign/members";
import { CampaignRepository } from "../campaign/repository";
import type { ExtractedIndicator } from "../campaign/indicators";
import { ingestFetchedMail } from "../imap/ingest";
import { DAY_MS } from "../util/date_time";
import { disableBrandAfterBounces } from "./bounces";
import { listBrandOwnerChanges, loadDirectory } from "./directory";
import { brandReportsJobKey, enqueueBrandReportSweep, runBrandReportsJob } from "./job";
import { sendBrandReportNow, sendBrandReports, type BrandReportDependencies } from "./service";

useTemporaryDatabase();

const environmentNames = ["SMTP_FROM", "REPLY_DOMAIN", "OPENAI_API_KEY"] as const;
const originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));

beforeEach(() => {
	process.env.SMTP_FROM = "support@phishing.support";
	process.env.REPLY_DOMAIN = "phishing.support";
	// Reply classification must not depend on a model.
	delete process.env.OPENAI_API_KEY;
	members.clear();
});

afterAll(() => {
	for (const name of environmentNames) {
		const value = originalEnvironment[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const DHL = { name: "DHL", officialUrl: "https://www.dhl.de/" };
const MICROSOFT = { name: "Microsoft", officialUrl: "https://login.microsoftonline.com/" };
const UNKNOWN = { name: "Kleine Bank", officialUrl: "https://www.kleine-bank.de/" };

const members = new Map<bigint, CampaignMember>();
const memberOf = (id: bigint) => members.get(id)!;
const kit = (sha: string): ExtractedIndicator => ({ kind: "kit_fingerprint", value: sha, links: true, evidence: { fileKind: "script", url: "https://kit.example/app.js", size: 18_000 } });

/** A confirmed site imitating `brand`, linked into a campaign by `indicators`. */
async function confirmedSite(id: bigint, host: string, brand: { name: string; officialUrl: string } | undefined, indicators: ExtractedIndicator[]) {
	await SubmissionsEntity.create({
		id,
		kind: "website",
		data: {
			kind: "website",
			website: {
				url: `https://${host}/login`,
				routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Ihre Sendung wartet auf Sie.", ...(brand ? { impersonatedBrand: brand } : {}) }] }],
			},
		},
		dedupeKey: `website-${host}`,
		status: "reported",
	});
	const request = await validateAbuseReportRequest({
		targets: [host],
		allegationCategory: "phishing",
		description: "A credential-harvesting page.",
		observedUrls: [{ target: host, urls: [`https://${host}/login`] }],
	});
	const report = await AbuseRepository.createReport({ request, reporter: {}, submissionId: id });
	members.set(id, { submissionId: id, reportId: report.reportId });
	await CampaignRepository.recordIndicators(memberOf(id), indicators);
	return (await CampaignRepository.campaignForMember(memberOf(id)))!;
}

/** Send the queued mail through the real worker and MIME boundary; return what went over SMTP. */
async function deliver(routeId: bigint): Promise<string> {
	let raw = "";
	await sendEmail(routeId, {
		markUnknownExternal: async (params) => { throw new Error(params.error); },
		send: (params) => sendAbuseEmailRoute({ ...params, transport: { sendMail: async (message) => { raw = message.raw.toString("utf8"); return { messageId: "smtp-brand" }; } } }),
	});
	// The worker completes the job it ran; a queued send job would read as a resend still on its way.
	const db = await getDb();
	db.update(jobs).set({ status: "completed" }).where(and(eq(jobs.routeId, routeId), eq(jobs.jobType, "send_email"))).run();
	return raw;
}

async function jobsOf(type: string) {
	const db = await getDb();
	return db.select().from(jobs).all().filter((job) => job.jobType === type);
}

const inDays = (days: number) => () => new Date(Date.now() + days * DAY_MS);
const offline: BrandReportDependencies = { siteOnline: async () => false };

describe("brand reports", () => {
	test("a campaign imitating a brand is reported to it at once, sent exactly as composed, with its two tables", async () => {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		await confirmedSite(12n, "dhl-sendung-pruefen.net", DHL, [kit("a".repeat(64))]);
		const run = await sendBrandReports(campaignId, offline);
		expect(run.outcomes.map((outcome) => [outcome.brandId, outcome.kind])).toEqual([["dhl", "sent"]]);
		const route = (run.outcomes[0] as { route: { id: bigint; reportId: bigint; status: string; verifiedEmail: string | null; providerRegistryKey: string; resolutionSnapshot: Record<string, unknown> } }).route;
		expect(route).toMatchObject({ status: "verified", verifiedEmail: "phishing@dhl.com", providerRegistryKey: "brand:dhl" });
		expect(route.resolutionSnapshot.brandMailKind).toBe("brand_report");
		expect([...(route.resolutionSnapshot.memberKeys as string[])].sort()).toEqual([`11:${memberOf(11n).reportId}`, `12:${memberOf(12n).reportId}`].sort());
		expect((await AbuseRepository.getCampaignReport(campaignId))?.id).toBe(route.reportId);
		const events = await AbuseRepository.listEvents(route.reportId);
		expect(events.some((event) => event.routeId === route.id && event.eventType === "route.status_changed" && event.data.reason === "sent_automatically")).toBe(true);
		expect((await jobsOf("send_email")).filter((job) => job.routeId === route.id)).toHaveLength(1);

		const raw = await deliver(route.id);
		expect(raw).toContain("To: phishing@dhl.com");
		expect(raw).toContain(`[${abuseCaseTag(route.reportId)}]`);
		expect(raw).toContain("Hello DHL Group anti-phishing team,");
		expect(raw).toContain("https://dhl-paket-zustellung.com/login");
		expect(raw).toContain("filename=sites.csv");
		expect(raw).toContain("filename=indicators.csv");
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("awaiting_provider_reply");
	});

	test("nothing new is sent twice; a new site waits for the week since the last mail and then goes alone, as a supplement", async () => {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		const first = await sendBrandReports(campaignId, offline);
		const firstRoute = (first.outcomes[0] as { route: { id: bigint; createdAt: Date } }).route;
		await deliver(firstRoute.id);
		expect((await sendBrandReports(campaignId, offline)).outcomes).toEqual([{ brandId: "dhl", kind: "up_to_date" }]);

		await confirmedSite(13n, "dhl-zoll-gebuehr.com", DHL, [kit("a".repeat(64))]);
		const early = await sendBrandReports(campaignId, { ...offline, now: inDays(3) });
		expect(early.outcomes).toEqual([{ brandId: "dhl", kind: "waiting", reason: "weekly", until: new Date(firstRoute.createdAt.getTime() + 7 * DAY_MS) }]);
		expect(early.nextAt).toEqual(new Date(firstRoute.createdAt.getTime() + 7 * DAY_MS));

		await confirmedSite(14n, "dhl-paket-info.org", DHL, [kit("a".repeat(64))]);
		const late = await sendBrandReports(campaignId, { ...offline, now: inDays(8) });
		const supplement = (late.outcomes[0] as { kind: string; route: { id: bigint; resolutionSnapshot: Record<string, unknown> } });
		expect(supplement.kind).toBe("sent");
		expect(supplement.route.resolutionSnapshot.brandMailKind).toBe("brand_supplement");
		expect([...(supplement.route.resolutionSnapshot.memberKeys as string[])].sort()).toEqual([`13:${memberOf(13n).reportId}`, `14:${memberOf(14n).reportId}`].sort());
		const draft = supplement.route.resolutionSnapshot.approvalDraft as { subject: string; body: string };
		expect(draft.subject).toContain("Update to our report of");
		expect(draft.subject).toContain("2 more sites of the phishing campaign impersonating DHL Group");
		expect(draft.body).toContain("https://dhl-zoll-gebuehr.com/login");
		expect(draft.body).not.toContain("1. https://dhl-paket-zustellung.com/login");
	});

	test("the job schedules its own next run for when the week is over", async () => {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		await runBrandReportsJob({ campaignId }, offline);
		await confirmedSite(12n, "dhl-sendung-pruefen.net", DHL, [kit("a".repeat(64))]);
		const run = await runBrandReportsJob({ campaignId }, offline);
		const queued = (await jobsOf("send_brand_reports")).filter((job) => job.dedupeKey === brandReportsJobKey(campaignId));
		expect(queued).toHaveLength(1);
		expect(queued[0]!.nextAttemptAt).toEqual(run.nextAt!);
		expect(queued[0]!.serialKey).toBe(brandReportsJobKey(campaignId));
	});

	test("the operator's send-now skips the week; a brand with every site has nothing to send", async () => {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		await sendBrandReports(campaignId, offline);
		await expect(sendBrandReportNow(campaignId, "dhl", offline)).rejects.toThrow("has every site of this campaign already");
		await confirmedSite(12n, "dhl-sendung-pruefen.net", DHL, [kit("a".repeat(64))]);
		const supplement = await sendBrandReportNow(campaignId, "dhl", offline);
		expect(supplement.resolutionSnapshot.brandMailKind).toBe("brand_supplement");
		await expect(sendBrandReportNow(campaignId, "paypal", offline)).rejects.toThrow("No site of this campaign imitates paypal");
		await expect(sendBrandReportNow(999n, "dhl", offline)).rejects.toThrow("does not exist");
	});

	test("a brand gets at most its daily cap of mails; the rest wait for the oldest of the day to age out", async () => {
		const one = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		const two = await confirmedSite(12n, "dhl-ganz-anders.net", DHL, [kit("b".repeat(64))]);
		expect(one).not.toBe(two);
		const sent = await sendBrandReports(one, { ...offline, mailsPerDay: 1 });
		const sentAt = (sent.outcomes[0] as { route: { createdAt: Date } }).route.createdAt;
		const held = await sendBrandReports(two, { ...offline, mailsPerDay: 1 });
		expect(held.outcomes).toEqual([{ brandId: "dhl", kind: "waiting", reason: "daily_cap", until: new Date(sentAt.getTime() + DAY_MS) }]);
		const next = await sendBrandReports(two, { ...offline, mailsPerDay: 1, now: () => new Date(sentAt.getTime() + DAY_MS + 1) });
		expect(next.outcomes[0]?.kind).toBe("sent");
	});

	test("a campaign with no site seen in 30 days is not reported unless one is still online", async () => {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		expect(await sendBrandReports(campaignId, { ...offline, now: inDays(31) })).toMatchObject({ inactive: true, outcomes: [] });
		const online = await sendBrandReports(campaignId, { siteOnline: async () => true, now: inDays(31) });
		expect(online.outcomes[0]?.kind).toBe("sent");
	});

	test("a site of the campaign that was reported under a campaign merged into it is not sent again", async () => {
		const first = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		const second = await confirmedSite(12n, "dhl-ganz-anders.net", DHL, [kit("b".repeat(64))]);
		await sendBrandReports(first, offline);
		await sendBrandReports(second, offline);
		const merged = await confirmedSite(13n, "dhl-bruecke.org", DHL, [kit("a".repeat(64)), kit("b".repeat(64))]);
		const run = await sendBrandReports(merged, { ...offline, now: inDays(8) });
		const route = (run.outcomes[0] as { route: { resolutionSnapshot: Record<string, unknown> } }).route;
		expect(route.resolutionSnapshot.memberKeys).toEqual([`13:${memberOf(13n).reportId}`]);
		expect(route.resolutionSnapshot.brandMailKind).toBe("brand_supplement");
	});

	test("a brand reached only by a form gets no mail, and a brand the directory does not know is left for discovery", async () => {
		const campaignId = await confirmedSite(11n, "ms-login-verify.com", MICROSOFT, [kit("a".repeat(64))]);
		await confirmedSite(12n, "kleine-bank-login.com", UNKNOWN, [kit("a".repeat(64))]);
		await confirmedSite(13n, "kit-without-brand.com", undefined, [kit("a".repeat(64))]);
		const run = await sendBrandReports(campaignId, offline);
		expect(run.outcomes).toEqual([{ brandId: "microsoft", kind: "not_by_mail" }]);
		expect(run.unmatched.map((brand) => [brand.domain, brand.name])).toEqual([["kleine-bank.de", "Kleine Bank"]]);
		expect(await AbuseRepository.getCampaignReport(campaignId)).toBeUndefined();
	});

	test("two runs for one brand at once send one mail: the other waits for the brand's lock or finds nothing new", async () => {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		const runs = await Promise.all([sendBrandReports(campaignId, offline), sendBrandReports(campaignId, offline), sendBrandReportNow(campaignId, "dhl", offline).catch((error: Error) => error.message)]);
		const sent = runs.slice(0, 2).flatMap((run) => (run as Awaited<ReturnType<typeof sendBrandReports>>).outcomes).filter((outcome) => outcome.kind === "sent").length + (typeof runs[2] === "string" ? 0 : 1);
		expect(sent).toBe(1);
		const routes = await AbuseRepository.listCampaignRoutesByRegistryKey("brand:dhl");
		expect(routes).toHaveLength(1);
	});

	test("a bounced mail whose resend is queued still counts: its sites are not sent again", async () => {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		const route = ((await sendBrandReports(campaignId, offline)).outcomes[0] as { route: { id: bigint; reportId: bigint } }).route;
		await deliver(route.id);
		await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "awaiting_provider_reply", to: "delivery_failed" });
		// A temporary failure queued the resend.
		await AbuseRepository.enqueueJob({ jobType: "send_email", reportId: route.reportId, routeId: route.id, dedupeKey: `resend:${route.id}` });
		expect((await sendBrandReports(campaignId, { ...offline, now: inDays(8) })).outcomes).toEqual([{ brandId: "dhl", kind: "up_to_date" }]);
		// Its resend gave up: the site is sent again.
		const db = await getDb();
		db.update(jobs).set({ status: "failed" }).where(eq(jobs.dedupeKey, `resend:${route.id}`)).run();
		expect((await sendBrandReports(campaignId, { ...offline, now: inDays(8) })).outcomes[0]?.kind).toBe("sent");
	});

	test("a campaign summary carrying a link is repeated without it", async () => {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		await CampaignRepository.saveDescription(campaignId, { title: "Fake DHL", summary: "Fake DHL pages, see https://evil.example/more for details.", siteCount: 1 });
		const route = ((await sendBrandReports(campaignId, offline)).outcomes[0] as { route: { resolutionSnapshot: Record<string, unknown> } }).route;
		const body = (route.resolutionSnapshot.approvalDraft as { body: string }).body;
		expect(body).toContain("Fake DHL pages, see [link removed] for details.");
		expect(body).not.toContain("evil.example");
	});

	test("the startup sweep queues every current campaign once per version, serialised with its own job", async () => {
		const one = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		const two = await confirmedSite(12n, "dhl-ganz-anders.net", DHL, [kit("b".repeat(64))]);
		expect(await enqueueBrandReportSweep()).toBe(2);
		expect(await enqueueBrandReportSweep()).toBe(2);
		const queued = await jobsOf("send_brand_reports");
		expect(queued.map((job) => job.serialKey).sort()).toEqual([brandReportsJobKey(one), brandReportsJobKey(two)].sort());
	});
});

describe("answers to brand mails", () => {
	async function sentBrandMail() {
		const campaignId = await confirmedSite(11n, "dhl-paket-zustellung.com", DHL, [kit("a".repeat(64))]);
		const run = await sendBrandReports(campaignId, offline);
		const route = (run.outcomes[0] as { route: { id: bigint; reportId: bigint } }).route;
		await deliver(route.id);
		const outbound = (await AbuseRepository.listMailForReport(route.reportId)).find((message) => message.direction === "outbound" && message.routeId === route.id)!;
		return { campaignId, route, outbound };
	}

	async function reply(outbound: { messageId: string | null; replyAddress: string | null; subject: string | null }, uid: number, text: string) {
		await ingestFetchedMail({
			uid,
			source: Buffer.from([
				"From: DHL Anti-Abuse <phishing@dhl.com>",
				`To: ${outbound.replyAddress}`,
				`Subject: Re: ${outbound.subject}`,
				`In-Reply-To: ${outbound.messageId}`,
				`Message-Id: <dhl-${uid}@dhl.com>`,
				"",
				text,
			].join("\r\n")),
		}, { mailbox: "phishing.support", uidValidity: 1700000000, intakeAddress: "report@phishing.support" }, { createIntakeSubmission: async () => { throw new Error("no intake"); } });
	}

	test("a brand's answer correlates to its mail and is classified for the record, never starting a provider workflow", async () => {
		const { route, outbound } = await sentBrandMail();
		await reply(outbound, 901, "Thank you for your report. Please use our online form at https://www.dhl.com/report instead, this mailbox is not monitored.");
		const inbound = (await AbuseRepository.listMailForReport(route.reportId)).find((message) => message.direction === "inbound")!;
		expect(inbound.routeId).toBe(route.id);
		await classifyReply(inbound.id);
		expect((await AbuseRepository.getMailMessage(inbound.id))?.classification).toBeTruthy();
		// Without a model the classification is ambiguous: the mail keeps waiting, and no portal agent or follow-up is queued.
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("awaiting_provider_reply");
		const db = await getDb();
		const routeJobs = db.select().from(jobs).where(and(eq(jobs.routeId, route.id))).all().map((job): string => job.jobType);
		expect(routeJobs.filter((type) => !["classify_provider_reply", "monitor_provider_reply", "send_email"].includes(type))).toEqual([]);
	});

	test("a bounce notice from the mail server settles the brand mail, and the second in a row switches the brand off", async () => {
		const bounceOf = (outbound: { messageId: string | null; replyAddress: string | null }, uid: number) => ingestFetchedMail({
			uid,
			source: Buffer.from([
				"Return-path: <bounce@example.invalid>",
				"Received: from mx.icloud.com by p00-icloudmta-asmtp; Mon, 26 Oct 2026 12:43:26 +0000",
				'From: "Mail Delivery System" <mailer-daemon@icloud.com>',
				"To: support@phishing.support",
				"Subject: Undelivered Mail Returned to Sender",
				"Auto-Submitted: auto-replied",
				`Message-Id: <bounce-${uid}@outbound.qs.icloud.com>`,
				"MIME-Version: 1.0",
				'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
				"",
				"--b",
				"Content-Type: text/plain",
				"",
				"<phishing@dhl.com>: host mx.dhl.com said: 550 5.1.1 <phishing@dhl.com>: Recipient address rejected",
				"--b",
				"Content-Type: message/delivery-status",
				"",
				"Reporting-MTA: dns; outbound.qs.icloud.com",
				"",
				"Original-Recipient: rfc822;phishing@dhl.com",
				"Action: failed",
				"Status: 5.1.1",
				"Remote-MTA: dns; mx.dhl.com",
				"Diagnostic-Code: smtp; 550 5.1.1 <phishing@dhl.com>: Recipient address rejected",
				"--b",
				"Content-Type: text/rfc822-headers",
				"",
				"From: support@phishing.support",
				"To: phishing@dhl.com",
				`Reply-To: ${outbound.replyAddress}`,
				`Message-ID: ${outbound.messageId}`,
				"--b--",
				"",
			].join("\r\n")),
		}, { mailbox: "phishing.support", uidValidity: 1700000000, intakeAddress: "report@phishing.support" }, { createIntakeSubmission: async () => { throw new Error("no intake"); } });
		const classifyBounce = async (reportId: bigint, routeId: bigint) => {
			const bounce = (await AbuseRepository.listMailForReport(reportId)).find((message) => message.direction === "inbound" && message.routeId === routeId)!;
			expect(bounce.kind).toBe("bounce");
			await classifyReply(bounce.id);
		};

		const { route, outbound } = await sentBrandMail();
		await bounceOf(outbound, 950);
		await classifyBounce(route.reportId, route.id);
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("delivery_failed");
		expect((await loadDirectory()).byId("dhl")?.enabled).toBe(true);

		const second = await confirmedSite(12n, "dhl-ganz-anders.net", DHL, [kit("b".repeat(64))]);
		const next = ((await sendBrandReports(second, offline)).outcomes[0] as { route: { id: bigint; reportId: bigint } }).route;
		await deliver(next.id);
		const nextOutbound = (await AbuseRepository.listMailForReport(next.reportId)).find((message) => message.direction === "outbound" && message.routeId === next.id)!;
		await bounceOf(nextOutbound, 951);
		await classifyBounce(next.reportId, next.id);
		expect((await AbuseRepository.getRoute(next.id))?.status).toBe("delivery_failed");
		expect((await loadDirectory()).byId("dhl")?.enabled).toBe(false);
	});

	test("bounces count in the order they settled: mails still queued behind them do not keep a dead mailbox on, and final SMTP refusals count too", async () => {
		const routeOf = async (id: bigint, host: string, sha: string) => ((await sendBrandReports(await confirmedSite(id, host, DHL, [kit(sha)]), offline)).outcomes[0] as { route: { id: bigint } }).route;
		const first = await routeOf(11n, "dhl-eins.net", "a".repeat(64));
		const second = await routeOf(12n, "dhl-zwei.net", "b".repeat(64));
		await routeOf(13n, "dhl-drei.net", "c".repeat(64));
		for (const route of [first, second]) {
			await deliver(route.id);
			await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "awaiting_provider_reply", to: "delivery_failed" });
		}
		// The third is still queued: it says nothing about the mailbox yet.
		expect(await disableBrandAfterBounces({ providerRegistryKey: "brand:dhl" })).toBe(true);
		expect((await loadDirectory()).byId("dhl")?.enabled).toBe(false);
	});

	test("two final SMTP refusals switch the brand off before the next mail goes out", async () => {
		const routeOf = async (id: bigint, host: string, sha: string) => ((await sendBrandReports(await confirmedSite(id, host, DHL, [kit(sha)]), offline)).outcomes[0] as { route: { id: bigint } }).route;
		for (const route of [await routeOf(11n, "dhl-eins.net", "a".repeat(64)), await routeOf(12n, "dhl-zwei.net", "b".repeat(64))]) {
			await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "verified", to: "failed" });
		}
		const third = await confirmedSite(13n, "dhl-drei.net", DHL, [kit("c".repeat(64))]);
		expect((await sendBrandReports(third, offline)).outcomes).toEqual([{ brandId: "dhl", kind: "not_by_mail" }]);
		expect((await loadDirectory()).byId("dhl")?.enabled).toBe(false);
	});

	test("a bounce, a delivered mail and a bounce keep the brand on: the bounces were not in a row", async () => {
		const { route } = await sentBrandMail();
		await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "awaiting_provider_reply", to: "delivery_failed" });
		const delivered = ((await sendBrandReports(await confirmedSite(12n, "dhl-zwei.net", DHL, [kit("b".repeat(64))]), offline)).outcomes[0] as { route: { id: bigint } }).route;
		await deliver(delivered.id);
		const bounced = ((await sendBrandReports(await confirmedSite(13n, "dhl-drei.net", DHL, [kit("c".repeat(64))]), offline)).outcomes[0] as { route: { id: bigint } }).route;
		await deliver(bounced.id);
		await AbuseRepository.transitionRouteStatus({ routeId: bounced.id, from: "awaiting_provider_reply", to: "delivery_failed" });
		expect(await disableBrandAfterBounces((await AbuseRepository.getRoute(bounced.id))!)).toBe(false);
		expect((await loadDirectory()).byId("dhl")?.enabled).toBe(true);
	});

	test("one bounce keeps the brand on, the second in a row switches it off and logs it, and a switched-off brand gets nothing", async () => {
		const { route } = await sentBrandMail();
		expect(await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "awaiting_provider_reply", to: "delivery_failed" })).toBeTruthy();
		expect(await disableBrandAfterBounces(await AbuseRepository.getRoute(route.id) as never)).toBe(false);

		const second = await confirmedSite(12n, "dhl-ganz-anders.net", DHL, [kit("b".repeat(64))]);
		const run = await sendBrandReports(second, offline);
		const next = (run.outcomes[0] as { route: { id: bigint } }).route;
		await deliver(next.id);
		expect(await AbuseRepository.transitionRouteStatus({ routeId: next.id, from: "awaiting_provider_reply", to: "delivery_failed" })).toBeTruthy();
		expect(await disableBrandAfterBounces((await AbuseRepository.getRoute(next.id))!)).toBe(true);
		const directory = await loadDirectory();
		expect(directory.byId("dhl")?.enabled).toBe(false);
		expect((await listBrandOwnerChanges("dhl")).at(-1)).toMatchObject({ actor: "discovery", reason: "disabled after 2 bounces in a row" });

		// Switched off, the brand gets nothing more.
		const third = await confirmedSite(13n, "dhl-dritte.net", DHL, [kit("c".repeat(64))]);
		const after = await sendBrandReports(third, offline);
		expect(after.outcomes).toEqual([]);
		expect(after.unmatched).toEqual([]);
	});
});
