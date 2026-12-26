import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../db";
import { useTemporaryDatabase } from "../db/test_helpers";
import { approveDraftedMail, discardDraftedMail, listDraftedMails, saveDraftedMail } from "../abuse/approval/drafted_mail";
import { certDraft, plannedFacts } from "../abuse/escalation/notice";
import { abuseCaseTag } from "../abuse/mail/correlation";
import { approvalDraftOf } from "../abuse/persistence/approvals";
import { AbuseRepository } from "../abuse/repository";
import { jobs, type AbuseMailClassification, type AbuseProviderRoute } from "../abuse/schema";
import { classifyReply } from "../abuse/worker/mail";
import type { ExtractedIndicator } from "../campaign/indicators";
import { campaignFixtures, deliver, kit, sendJobs, telegram, TOKEN_SECRET } from "../campaign/mail_testing";
import { getPublicCampaign } from "../campaign/public_view";
import { CampaignRepository } from "../campaign/repository";
import { ingestFetchedMail } from "../imap/ingest";
import { loadProviderRouteRecords } from "../provider_stats/repository";
import { buildDossier } from "../referral/dossier";
import { getCampaignOverview } from "../referral/overview";
import { prepareComplaint } from "../referral/service";
import { CERT_BUND_SUPPLEMENT_INTERVAL_MS, draftCertBundMail, queueCampaignSharing, shareCampaignAutomatically, sharedSiteMail } from "./certbund";
import { MAX_SITES_IN_MAIL } from "./certbund_draft";

useTemporaryDatabase();

const environmentNames = ["SMTP_FROM", "REPLY_DOMAIN", "OPENAI_API_KEY", "OPENAI_API_BASE_URL", "CERT_BUND_SHARING_ENABLED"] as const;
const originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));
const originalFetch = globalThis.fetch;
const MODEL_BASE = "https://model.invalid/v1";

/**
 * What the reply classifier reads in the next reply. The model is a fake
 * endpoint answering with this classification; any other request fails, so
 * nothing leaves the test.
 */
let nextClassification: AbuseMailClassification = "acknowledged";

beforeEach(() => {
	process.env.SMTP_FROM = "support@phishing.support";
	process.env.REPLY_DOMAIN = "phishing.support";
	process.env.OPENAI_API_KEY = "test-key";
	process.env.OPENAI_API_BASE_URL = MODEL_BASE;
	process.env.CERT_BUND_SHARING_ENABLED = "true";
	nextClassification = "acknowledged";
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = input instanceof Request ? input.url : input.toString();
		if (!url.startsWith(`${MODEL_BASE}/responses`)) throw new Error(`Unexpected request to ${url}`);
		const text = JSON.stringify({ classification: nextClassification, confidence: 0.99, rationale: "test" });
		return Response.json({ id: "resp_test", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

afterAll(() => {
	for (const name of environmentNames) {
		const value = originalEnvironment[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const { memberOf, reportedSite, campaignOf } = campaignFixtures();
const DAY = 24 * 60 * 60_000;
const later = (ms: number) => new Date(Date.now() + ms);
const keyOf = (id: bigint) => `${memberOf(id).submissionId}:${memberOf(id).reportId}`;
const server = (ip: string, country: string): ExtractedIndicator => ({ kind: "origin_ip", value: ip, links: false, evidence: { network: "EXAMPLE-NET", country, asns: [{ asn: 64500, name: "EXAMPLE" }] } });
const draftOf = (route: AbuseProviderRoute) => approvalDraftOf(route)!;

/** Three sites, two sharing a Telegram bot whose token the kit published, two sharing a kit file. */
async function campaignWithThreeSites() {
	await reportedSite(11n, "dhl-paket-zustellung.com", "abuse@hostinger.com");
	await reportedSite(12n, "dhl-sendung-pruefen.net", "abuse@hostinger.com");
	await reportedSite(13n, "paket-dhl-info.org");
	await CampaignRepository.recordIndicators(memberOf(11n), [telegram("7001")]);
	await CampaignRepository.recordIndicators(memberOf(12n), [telegram("7001"), kit("a".repeat(64))]);
	await CampaignRepository.recordIndicators(memberOf(13n), [kit("a".repeat(64))]);
	return campaignOf(11n);
}

/** One site with only its server on record: below every threshold unless facts say otherwise. */
async function singleSite(id: bigint, host: string, country = "US") {
	await reportedSite(id, host);
	await CampaignRepository.recordIndicators(memberOf(id), [server(`198.51.100.${Number(id % 200n)}`, country)]);
	return campaignOf(id);
}

async function sendShared(route: AbuseProviderRoute): Promise<string> {
	await approveDraftedMail(route.id, { revision: route.draftRevision });
	return deliver(route.id);
}

async function drafted(campaignId: bigint, now?: Date): Promise<AbuseProviderRoute> {
	const outcome = await shareCampaignAutomatically(campaignId, now ? { now } : {});
	if (outcome.action !== "drafted") throw new Error(`Expected a draft, got ${outcome.action}.`);
	return outcome.route;
}

describe("sharing a campaign with CERT-Bund", () => {
	test("a campaign of three sites is drafted automatically for approval, with the tokens only in the TLP:AMBER section", async () => {
		const campaignId = await campaignWithThreeSites();
		const outcome = await shareCampaignAutomatically(campaignId);
		expect(outcome).toMatchObject({ action: "drafted", reasons: ["3 sites", "a backend receives the entered data"] });
		const route = (outcome as { route: AbuseProviderRoute }).route;
		expect(route).toMatchObject({ status: "awaiting_approval", providerRegistryKey: "share:certbund", routeKey: "share:certbund:1", verifiedEmail: "certbund@bsi.bund.de", providerDisplayName: "CERT-Bund" });
		expect(route.resolutionSnapshot).toMatchObject({ sharingMailKind: "sharing_report", memberKeys: [keyOf(11n), keyOf(12n), keyOf(13n)] });
		expect(route.resolverProvenance).toEqual({ source: "campaign_sharing", recipient: "certbund", recipientSource: "https://www.bsi.bund.de/EN/Themen/Unternehmen-und-Organisationen/Cyber-Sicherheitslage/Reaktion/CERT-Bund/Kontakt/kontakt.html" });
		// The route is on the campaign report, never on a site's report; nothing is queued to send it.
		expect((await AbuseRepository.getCampaignReport(campaignId))?.id).toBe(route.reportId);
		expect(await sendJobs(route.id)).toEqual([]);

		const { subject, body } = draftOf(route);
		expect(subject).toBe(`[TLP:AMBER] Phishing campaign ${campaignId} impersonating www.dhl.de: 3 sites [${abuseCaseTag(route.reportId)}]`);
		expect(body).toStartWith("This message contains TLP:GREEN and TLP:AMBER information; each section is marked (TLP 2.0, https://www.first.org/tlp/).");
		for (const heading of ["TLP:GREEN | Who we are and why we write", "TLP:GREEN | Campaign", "TLP:GREEN | What links the sites", "TLP:GREEN | Sites", "TLP:AMBER | Tokens the pages published"]) expect(body).toContain(heading);
		expect(body).toContain("confirms each site by entering synthetic data only");
		expect(body).toContain("A German public prosecutor's office told us it has no jurisdiction");
		expect(body).toContain("Please use this for warnings, pass it to partner CERTs where the infrastructure is, or help get the sites taken down.");
		expect(body).toContain(`Public campaign page, updated as sites go down: https://phishing.support/campaigns/${campaignId}`);
		expect(body).toContain(`https://phishing.support/campaigns/${campaignId}/evidence.zip`);
		expect(body).toContain("- Telegram bot 7001 (@dhl_paket_bot) receives what visitors enter (2 sites)");
		expect(body).toMatch(/1\. https:\/\/dhl-paket-zustellung\.com\/login\n {3}first seen .+\n {3}takedown reports: Hostinger International Ltd\. <abuse@hostinger\.com>: reported .+, sent, no answer yet/);
		expect(body).toContain("3. https://paket-dhl-info.org/login");
		expect(body).toContain("We have never used these tokens; using them may itself be an offence (Section 202a StGB).");
		expect(body).toContain(`- Telegram bot 7001: bot token 7001:${TOKEN_SECRET}, chat ID -100200300`);
		expect(body).toContain("Attachments (TLP:AMBER): sites.csv");
		// The token and the chat ID appear in the AMBER section and nowhere before it.
		const amber = body.indexOf("TLP:AMBER | Tokens the pages published");
		expect(body.indexOf(TOKEN_SECRET)).toBeGreaterThan(amber);
		expect(body.indexOf("-100200300")).toBeGreaterThan(amber);
		expect(body.slice(amber)).toContain("End of TLP:AMBER.");
		// The approvals page names it and points to the campaign.
		const [waiting] = (await listDraftedMails()).filter((mail) => mail.routeId === route.id.toString());
		expect(waiting).toMatchObject({ kind: "sharing_report", recipient: "certbund@bsi.bund.de", context: { label: "campaign", href: `/operator/campaigns/${campaignId}` } });
		const attachments = await AbuseRepository.listRouteArtifacts(route.id, ["referral_attachment"]);
		expect(attachments.map((artifact) => artifact.name).sort()).toEqual(["indicators.csv", "misp-event.json", "sites.csv"]);
		// The MISP event is the public feed's document: every site, the bot by its ID, never its token or chat.
		const misp = attachments.find((artifact) => artifact.name === "misp-event.json")!;
		expect(misp.mimeType).toBe("application/json");
		const event = JSON.parse(misp.blob.toString("utf8")).Event as { uuid: string; Attribute: Array<{ type: string; value: string }> };
		expect(event.Attribute.filter((attribute) => attribute.type === "url").map((attribute) => attribute.value).sort()).toEqual(["https://dhl-paket-zustellung.com/login", "https://dhl-sendung-pruefen.net/login", "https://paket-dhl-info.org/login"]);
		expect(misp.blob.toString("utf8")).not.toContain(TOKEN_SECRET);
		expect(misp.blob.toString("utf8")).not.toContain("-100200300");
		expect(body).toContain("Attachment (TLP:CLEAR): misp-event.json");

		// At most one mail per campaign waits for approval, whoever asks.
		expect(await shareCampaignAutomatically(campaignId)).toEqual({ action: "awaiting_approval" });
		await expect(draftCertBundMail(campaignId)).rejects.toThrow("still waits for approval");
	});

	test("without tokens the whole mail is TLP:GREEN", async () => {
		await reportedSite(21n, "kit-a.com");
		await reportedSite(22n, "kit-b.com");
		await reportedSite(23n, "kit-c.com");
		for (const id of [21n, 22n, 23n]) await CampaignRepository.recordIndicators(memberOf(id), [kit("b".repeat(64))]);
		const route = await drafted(await campaignOf(21n));
		const { subject, body } = draftOf(route);
		expect(subject).toStartWith("[TLP:GREEN] Phishing campaign ");
		expect(body).toStartWith("This message is TLP:GREEN (TLP 2.0, https://www.first.org/tlp/).");
		expect(body).not.toContain("TLP:AMBER");
		expect(body).not.toContain("Tokens the pages published");
		expect(body).not.toContain("they contain the tokens");
		expect(body).toContain("Attachments (TLP:GREEN): sites.csv");
	});

	test("the threshold: a single site is drafted only for a data backend, a German page or German hosting", async () => {
		const plain = await singleSite(31n, "plain.com");
		expect(await shareCampaignAutomatically(plain)).toEqual({ action: "below_threshold" });
		expect(await AbuseRepository.getCampaignReport(plain)).toBeUndefined();
		// The operator can still share it by hand.
		expect((await draftCertBundMail(plain)).status).toBe("awaiting_approval");

		const german = await singleSite(32n, "german-page.com");
		await CampaignRepository.saveSiteFacts(memberOf(32n), { language: "de", thumbnailArtifactId: null, blankCapture: false });
		expect(await shareCampaignAutomatically(german)).toMatchObject({ action: "drafted", reasons: ["German-language pages"] });

		const hosted = await singleSite(33n, "hosted-in-de.com", "de");
		expect(await shareCampaignAutomatically(hosted)).toMatchObject({ action: "drafted", reasons: ["hosted in Germany"] });

		await reportedSite(34n, "bot.com");
		await CampaignRepository.recordIndicators(memberOf(34n), [telegram("7002")]);
		expect(await shareCampaignAutomatically(await campaignOf(34n))).toMatchObject({ action: "drafted", reasons: ["a backend receives the entered data"] });

		// Two sites with a shared kit file and nothing else stay below it.
		await reportedSite(35n, "pair-a.com");
		await reportedSite(36n, "pair-b.com");
		for (const id of [35n, 36n]) await CampaignRepository.recordIndicators(memberOf(id), [kit("c".repeat(64))]);
		expect(await shareCampaignAutomatically(await campaignOf(35n))).toEqual({ action: "below_threshold" });
	});

	test("nothing is queued or drafted automatically while sharing is off; the button still works", async () => {
		const campaignId = await campaignWithThreeSites();
		const shareJobs = async () => (await getDb()).select().from(jobs).where(eq(jobs.jobType, "share_campaign")).all();
		delete process.env.CERT_BUND_SHARING_ENABLED;
		await queueCampaignSharing(campaignId);
		expect(await shareJobs()).toEqual([]);
		expect(await shareCampaignAutomatically(campaignId)).toEqual({ action: "disabled" });
		process.env.CERT_BUND_SHARING_ENABLED = "1";
		expect(await shareCampaignAutomatically(campaignId)).toEqual({ action: "disabled" });
		expect(await AbuseRepository.getCampaignReport(campaignId)).toBeUndefined();
		expect((await draftCertBundMail(campaignId)).status).toBe("awaiting_approval");

		// Once on, linking queues one delayed check per campaign.
		process.env.CERT_BUND_SHARING_ENABLED = "true";
		const now = new Date("2026-12-01T10:00:00Z");
		await queueCampaignSharing(campaignId, now);
		await queueCampaignSharing(campaignId, now);
		const queued = await shareJobs();
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({ status: "queued", dedupeKey: `campaign-share:${campaignId}`, payload: { campaignId: campaignId.toString() }, nextAttemptAt: new Date("2026-12-01T10:15:00Z") });
	});

	test("approval sends exactly the approved text with both CSVs, and a reply naming the case tag acknowledges the mail it answers", async () => {
		const campaignId = await campaignWithThreeSites();
		const route = await drafted(campaignId);
		const { subject, body } = draftOf(route);
		const edited = body.replace("Hello CERT-Bund team,", "Hello CERT-Bund team,\n\nAs announced by phone.");
		const saved = await saveDraftedMail(route.id, { subject, body: edited, revision: route.draftRevision });
		await approveDraftedMail(route.id, { revision: saved.revision });
		expect(await sendJobs(route.id)).toHaveLength(1);
		const raw = await deliver(route.id);
		expect(raw).toContain("To: certbund@bsi.bund.de");
		expect(raw).toContain("As announced by phone.");
		expect(raw).toContain("filename=sites.csv");
		expect(raw).toContain("filename=indicators.csv");
		expect(raw).toContain("filename=misp-event.json");
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("awaiting_provider_reply");

		// A week on, a fourth site is shared as a supplement; both mails went to the same mailbox on the same report.
		await reportedSite(14n, "dhl-zoll-gebuehr.com");
		await CampaignRepository.recordIndicators(memberOf(14n), [kit("a".repeat(64))]);
		const supplement = await drafted(campaignId, later(CERT_BUND_SUPPLEMENT_INTERVAL_MS + DAY));
		await sendShared(supplement);

		// CERT-Bund's ticket system answers the supplement without threading headers, naming our case tag and quoting the subject.
		const sent = (await AbuseRepository.listMailForReport(route.reportId)).filter((message) => message.direction === "outbound");
		const supplementMail = sent.find((message) => message.routeId === supplement.id)!;
		const result = await ingestFetchedMail({
			uid: 902,
			source: Buffer.from([
				"Return-path: <certbund@bsi.bund.de>",
				"Received: from mx.icloud.com by p00-icloudmta-asmtp; Mon, 07 Dec 2026 12:43:26 +0000",
				"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=bsi.bund.de",
				"Received-SPF: pass (spf.icloud.com: domain of certbund@bsi.bund.de)",
				"Authentication-Results: spf.icloud.com; spf=pass smtp.mailfrom=certbund@bsi.bund.de",
				"Received: from mail.bsi.bund.de by mx.icloud.com",
				"From: CERT-Bund <certbund@bsi.bund.de>",
				"To: support@phishing.support",
				`Subject: [CERT-Bund#2026120712000123] Re: ${supplementMail.subject}`,
				"Message-Id: <certbund-reply-1@bsi.bund.de>",
				"",
				`Thank you, we received your report ${abuseCaseTag(route.reportId)} and are forwarding it to the responsible teams.`,
			].join("\r\n")),
		}, { mailbox: "phishing.support", uidValidity: 1700000000, intakeAddress: "report@phishing.support" }, { createIntakeSubmission: async () => { throw new Error("no intake"); } });
		expect(result).toMatchObject({ route: "reply" });
		const reply = (await AbuseRepository.listMailForReport(route.reportId)).find((message) => message.direction === "inbound")!;
		expect(reply.routeId).toBe(supplement.id);
		await classifyReply(reply.id);
		expect((await AbuseRepository.getRoute(supplement.id))?.status).toBe("acknowledged");
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("awaiting_provider_reply");
		// The generic branch: no authority file number and no referral event.
		const events = await AbuseRepository.listEvents(route.reportId);
		expect(events.some((event) => event.eventType === "referral.reply_received")).toBe(false);
		expect((await AbuseRepository.getRoute(supplement.id))?.caseReference).toBeNull();
	});

	test("a refusal from CERT-Bund marks the mail rejected", async () => {
		const route = await drafted(await campaignWithThreeSites());
		await sendShared(route);
		const [outbound] = (await AbuseRepository.listMailForReport(route.reportId)).filter((message) => message.direction === "outbound");
		await ingestFetchedMail({
			uid: 903,
			source: Buffer.from([
				"From: CERT-Bund <certbund@bsi.bund.de>",
				`To: ${outbound!.replyAddress}`,
				`Subject: Re: ${outbound!.subject}`,
				`In-Reply-To: ${outbound!.messageId}`,
				"Message-Id: <certbund-reply-2@bsi.bund.de>",
				"",
				"We do not handle phishing reports for sites hosted outside Germany.",
			].join("\r\n")),
		}, { mailbox: "phishing.support", uidValidity: 1700000000, intakeAddress: "report@phishing.support" }, { createIntakeSubmission: async () => { throw new Error("no intake"); } });
		nextClassification = "rejected";
		const reply = (await AbuseRepository.listMailForReport(route.reportId)).find((message) => message.direction === "inbound")!;
		await classifyReply(reply.id);
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("provider_rejected");
	});

	test("a supplement carries only the new sites, at most once a week when drafted automatically", async () => {
		const campaignId = await campaignWithThreeSites();
		const first = await drafted(campaignId);
		await sendShared(first);
		expect(await shareCampaignAutomatically(campaignId, { now: later(CERT_BUND_SUPPLEMENT_INTERVAL_MS + DAY) })).toEqual({ action: "nothing_new" });
		await expect(draftCertBundMail(campaignId)).rejects.toThrow("CERT-Bund has received every site of this campaign.");

		await reportedSite(14n, "dhl-zoll-gebuehr.com", "abuse@other-host.com");
		await CampaignRepository.recordIndicators(memberOf(14n), [telegram("7001")]);
		// A day after the first mail: held back, and checked again when the week is over.
		const held = await shareCampaignAutomatically(campaignId, { now: later(DAY) });
		expect(held.action).toBe("too_soon");
		// The week counts from when the last mail was drafted, as for brand mails.
		const sentAt = first.createdAt.getTime();
		expect(held).toEqual({ action: "too_soon", retryAt: new Date(sentAt + CERT_BUND_SUPPLEMENT_INTERVAL_MS).toISOString() });
		const [retry] = (await getDb()).select().from(jobs).where(eq(jobs.dedupeKey, `campaign-share:${campaignId}`)).all();
		expect(retry?.nextAttemptAt).toEqual(new Date(sentAt + CERT_BUND_SUPPLEMENT_INTERVAL_MS));
		expect((await getCampaignOverview(campaignId))?.sharing[0]).toMatchObject({ hasDraftAwaitingApproval: false, unsharedSiteCount: 1 });

		const supplement = await drafted(campaignId, later(CERT_BUND_SUPPLEMENT_INTERVAL_MS + DAY));
		expect(supplement.routeKey).toBe("share:certbund:2");
		expect(supplement.resolutionSnapshot).toMatchObject({ sharingMailKind: "sharing_supplement", memberKeys: [keyOf(14n)] });
		const { subject, body } = draftOf(supplement);
		expect(subject).toBe(`[TLP:AMBER] Update on phishing campaign ${campaignId}: 1 new site [${abuseCaseTag(supplement.reportId)}]`);
		expect(body).toMatch(new RegExp(`This updates our earlier mail about this operator's sites, \\[${abuseCaseTag(first.reportId)}\\] of .+ UTC \\(3 sites\\), with the sites found since`));
		expect(body).toContain("TLP:GREEN | What links the new sites to the campaign");
		expect(body).toContain("The campaign now has 4 sites.");
		expect(body).toContain("TLP:GREEN | New sites\n1. https://dhl-zoll-gebuehr.com/login");
		expect(body).not.toContain("https://dhl-paket-zustellung.com/login");
		// The new site's token is in it: the bot links the new site.
		expect(body).toContain(`bot token 7001:${TOKEN_SECRET}`);

		// The operator page offers the supplement only once nothing waits.
		const overview = await getCampaignOverview(campaignId);
		expect(overview?.sharing).toEqual([expect.objectContaining({ id: "certbund", hasSent: true, hasDraftAwaitingApproval: true, unsharedSiteCount: 0, automaticBecause: ["4 sites", "a backend receives the entered data"] })]);
		expect(overview?.mails.map((mail) => `${mail.kind} ${mail.status} ${mail.siteCount}`).sort()).toEqual(["sharing_report awaiting_provider_reply 3", "sharing_supplement awaiting_approval 1"]);
	});

	test("the operator's button is not held back by the week", async () => {
		const campaignId = await campaignWithThreeSites();
		await sendShared(await drafted(campaignId));
		await reportedSite(14n, "dhl-zoll-gebuehr.com");
		await CampaignRepository.recordIndicators(memberOf(14n), [kit("a".repeat(64))]);
		const overview = await getCampaignOverview(campaignId);
		expect(overview?.sharing[0]).toMatchObject({ hasSent: true, hasDraftAwaitingApproval: false, unsharedSiteCount: 1 });
		const supplement = await draftCertBundMail(campaignId);
		expect(supplement.resolutionSnapshot.memberKeys).toEqual([keyOf(14n)]);
	});

	test("a discarded draft shares nothing: the next draft is a first mail with every site again", async () => {
		const campaignId = await campaignWithThreeSites();
		const discarded = await drafted(campaignId);
		await discardDraftedMail(discarded.id, discarded.draftRevision);
		const again = await drafted(campaignId);
		expect(again.id).not.toBe(discarded.id);
		expect(again.routeKey).toBe("share:certbund:2");
		expect(again.resolutionSnapshot).toMatchObject({ sharingMailKind: "sharing_report", memberKeys: [keyOf(11n), keyOf(12n), keyOf(13n)] });
		expect(await sharedSiteMail("certbund@bsi.bund.de", memberOf(11n).reportId)).toBeUndefined();
	});

	test("after a merge, only the absorbed campaign's sites CERT-Bund has not got are shared, citing the earlier mail", async () => {
		await reportedSite(41n, "merge-a1.com");
		await reportedSite(42n, "merge-a2.com");
		await reportedSite(43n, "merge-b1.com");
		await reportedSite(44n, "merge-b2.com");
		await reportedSite(45n, "merge-b3.com");
		for (const id of [41n, 42n]) await CampaignRepository.recordIndicators(memberOf(id), [kit("d".repeat(64))]);
		for (const id of [43n, 44n, 45n]) await CampaignRepository.recordIndicators(memberOf(id), [kit("e".repeat(64))]);
		const a = await campaignOf(41n);
		const b = await campaignOf(43n);
		expect(a).not.toBe(b);
		const sharedA = await draftCertBundMail(a);
		await sendShared(sharedA);
		const sharedB = await drafted(b);
		await sendShared(sharedB);

		// A sixth site links both: the campaigns merge.
		await reportedSite(46n, "merge-bridge.com");
		await CampaignRepository.recordIndicators(memberOf(46n), [kit("d".repeat(64)), kit("e".repeat(64))]);
		const merged = await campaignOf(46n);
		expect(await CampaignRepository.currentCampaignId(a)).toBe(merged);
		expect(await CampaignRepository.currentCampaignId(b)).toBe(merged);
		expect((await getCampaignOverview(merged))?.sharing[0]).toMatchObject({ hasSent: true, unsharedSiteCount: 1 });
		const next = await draftCertBundMail(b);
		expect(next.resolutionSnapshot.memberKeys).toEqual([keyOf(46n)]);
		const { body } = draftOf(next);
		expect(body).toContain("https://merge-bridge.com/login");
		expect(body).not.toContain("https://merge-a1.com/login");
		expect(body).not.toContain("https://merge-b1.com/login");
		// It names the mail that covered the other campaign's sites.
		const other = merged === a ? sharedB : sharedA;
		expect(body).toContain(`[${abuseCaseTag(other.reportId)}]`);
		// A merged-away campaign offers nothing to share on its own page.
		const away = merged === a ? b : a;
		expect((await getCampaignOverview(away))?.sharing).toEqual([]);
	});

	test("after a split, neither part shares its sites again; a new site of one part is shared alone", async () => {
		await reportedSite(51n, "split-1.com");
		await reportedSite(52n, "split-2.com");
		await reportedSite(53n, "split-3.com");
		await reportedSite(54n, "split-4.com");
		await CampaignRepository.recordIndicators(memberOf(51n), [kit("1".repeat(64))]);
		await CampaignRepository.recordIndicators(memberOf(52n), [kit("1".repeat(64)), kit("2".repeat(64))]);
		await CampaignRepository.recordIndicators(memberOf(53n), [kit("2".repeat(64)), kit("3".repeat(64))]);
		await CampaignRepository.recordIndicators(memberOf(54n), [kit("3".repeat(64))]);
		const whole = await campaignOf(51n);
		const first = await drafted(whole);
		expect(first.resolutionSnapshot.memberKeys).toHaveLength(4);
		await sendShared(first);

		// The link between the second and third site goes away: two campaigns of two.
		await CampaignRepository.recordIndicators(memberOf(52n), [kit("1".repeat(64))]);
		const left = await campaignOf(51n);
		const right = await campaignOf(54n);
		expect(left).not.toBe(right);
		for (const part of [left, right]) {
			expect((await getCampaignOverview(part))?.sharing[0]).toMatchObject({ unsharedSiteCount: 0 });
			expect(await shareCampaignAutomatically(part)).toEqual({ action: "below_threshold" });
			await expect(draftCertBundMail(part)).rejects.toThrow("has received every site");
		}

		await reportedSite(55n, "split-5.com");
		await CampaignRepository.recordIndicators(memberOf(55n), [kit("3".repeat(64))]);
		const grown = await campaignOf(55n);
		const next = await draftCertBundMail(grown);
		expect(next.resolutionSnapshot.memberKeys).toEqual([keyOf(55n)]);
		expect(draftOf(next).body).toContain(`[${abuseCaseTag(first.reportId)}]`);
	});

	test("the share is not a takedown report of any site, in the dossier, the public page or the stats", async () => {
		const campaignId = await campaignWithThreeSites();
		await prepareComplaint(campaignId, "by-zcb", { complainant: () => ({ name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] }) });
		const route = await drafted(campaignId);
		await sendShared(route);

		const dossier = await buildDossier(campaignId);
		expect(dossier.sites.flatMap((site) => site.reports.map((report) => report.provider))).toEqual(["Hostinger International Ltd.", "Hostinger International Ltd."]);
		expect(dossier.sites.flatMap((site) => site.correspondence.map((mail) => mail.provider)).every((provider) => provider !== "CERT-Bund")).toBe(true);
		const page = await getPublicCampaign(campaignId);
		const shown = JSON.stringify(page);
		expect(shown).not.toContain("CERT-Bund");
		expect(shown).not.toContain("certbund@bsi.bund.de");
		expect(page?.sites.flatMap((site) => site.reports.map((report) => report.organisation))).not.toContain("bsi.bund.de");

		// Provider statistics count it as an authority's, not a site's provider.
		const record = (await loadProviderRouteRecords()).find((candidate) => candidate.routeId === route.id)!;
		expect(record).toMatchObject({ role: "authority", targetType: "campaign", submissionId: null });

		// The campaign page lists the referral and the share side by side, each with its own kind.
		const overview = await getCampaignOverview(campaignId);
		expect(overview?.mails.map((mail) => mail.kind).sort()).toEqual(["complaint", "sharing_report"]);
		expect(overview?.authorities.find((authority) => authority.id === "by-zcb")).toMatchObject({ hasComplaint: true, unreportedSiteCount: 0 });
	});

	test("a site CERT-Bund got with its campaign is cited by that mail's case tag in the per-site CERT escalation", async () => {
		const campaignId = await campaignWithThreeSites();
		const route = await drafted(campaignId);
		// Awaiting approval is not sent: nothing to cite yet.
		expect(await sharedSiteMail("certbund@bsi.bund.de", memberOf(12n).reportId)).toBeUndefined();
		await sendShared(route);
		const shared = await sharedSiteMail("CERTBUND@bsi.bund.de", memberOf(12n).reportId);
		expect(shared).toEqual({ caseTag: abuseCaseTag(route.reportId), sentAt: (await AbuseRepository.getRoute(route.id))!.resolutionSnapshot.approvedAt as string });
		// Another CERT's mailbox, or a site the mail did not carry, has nothing to cite.
		expect(await sharedSiteMail("cert@ncsc.nl", memberOf(12n).reportId)).toBeUndefined();
		await reportedSite(14n, "unshared.com");
		expect(await sharedSiteMail("certbund@bsi.bund.de", memberOf(14n).reportId)).toBeUndefined();

		const url = "https://dhl-sendung-pruefen.net/login";
		const facts = {
			...plannedFacts({ domain: "dhl-sendung-pruefen.net", url, allegation: "phishing", reportedAt: new Date("2026-11-20T10:00:00Z") }),
			verification: { url, checkedAt: "2026-12-02T16:00:00.000Z", state: "online" as const, detail: null, verdict: "served" as const, tier: "fetch" as const, matches: [{ kind: "page_body" as const, url, sha256: "a".repeat(64) }] },
		};
		const cert = { name: "CERT-Bund", email: "certbund@bsi.bund.de", source: "https://example.org" };
		const cited = certDraft({ cert, country: "DE", facts, unacted: [], sharedIn: shared! });
		expect(cited.body).toContain(`as part of the phishing campaign it belongs to, in our mail [${abuseCaseTag(route.reportId)}]`);
		expect(certDraft({ cert, country: "DE", facts, unacted: [] }).body).not.toContain("We already shared this site");
	});

	test(`a large campaign lists ${MAX_SITES_IN_MAIL} sites in the body and refers to sites.csv for the rest`, async () => {
		const ids = Array.from({ length: MAX_SITES_IN_MAIL + 2 }, (_, index) => 100n + BigInt(index));
		for (const id of ids) {
			await reportedSite(id, `bulk-${id}.com`);
			await CampaignRepository.recordIndicators(memberOf(id), [kit("f".repeat(64))]);
		}
		const route = await drafted(await campaignOf(ids[0]!));
		const { body } = draftOf(route);
		expect(route.resolutionSnapshot.memberKeys).toHaveLength(ids.length);
		expect(body).toContain(`${MAX_SITES_IN_MAIL}. https://`);
		expect(body).not.toContain(`${MAX_SITES_IN_MAIL + 1}. https://`);
		expect(body).toContain("… and 2 more in the attached sites.csv.");
		const sites = (await AbuseRepository.listRouteArtifacts(route.id, ["referral_attachment"])).find((artifact) => artifact.name === "sites.csv")!;
		expect(sites.blob.toString("utf8").trim().split("\r\n")).toHaveLength(ids.length + 1);
	});
});
