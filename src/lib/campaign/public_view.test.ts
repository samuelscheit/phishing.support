import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../db/test_helpers";
import { SubmissionsEntity } from "../db/entities/submissions";
import { getReportsForSubmission } from "../submissions/abuse_details";
import { seedTrylevoReports, trylevoAt } from "../submissions/trylevo_reports.fixtures";
import { AbuseRepository } from "../abuse/repository";
import { validateAbuseReportRequest } from "../abuse/contracts";
import { HOST_MOVED_EVENT, hostMoveText, type HostMove } from "../liveness/moves";
import { recordSiteCheck } from "../liveness/repository";
import { CONTENT_VERIFIED_EVENT } from "../liveness/content";
import type { WebsiteSiteAssessment } from "../website/types";
import type { ExtractedIndicator } from "./indicators";
import { getPublicCampaign, siteTakedown, type PublicSiteReport } from "./public_view";
import type { CampaignSite } from "./members";
import { CampaignRepository } from "./repository";
import { confirmedCase } from "./test_sites";

useTemporaryDatabase();

const GOOGLE = { name: "Google", officialUrl: "https://www.google.com/" };
/** The case whose real reports stand in for a campaign site's. */
const TRYLEVO = 384401854580134038n;
const bot: ExtractedIndicator = { kind: "operator_server", value: "telegram-bot:7001", links: true, evidence: { roles: ["receives_data"], backendKind: "telegram_bot", matchedFields: ["email"] } };

const members = new Map<bigint, CampaignSite>();
const memberOf = (id: bigint) => members.get(id)!;

/** A confirmed site whose analysis found the page impersonating `brand`, with the fields it labels. */
async function site(id: bigint, host: string, assessment: Partial<WebsiteSiteAssessment> = {}, indicators: ExtractedIndicator[] = [bot]) {
	const [member] = await confirmedCase(id, { url: `https://${host}/`, routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", ...assessment }] }] });
	members.set(id, member!);
	await CampaignRepository.recordIndicators(member!, indicators);
	await CampaignRepository.saveSiteFacts(member!, { language: null, thumbnailArtifactId: null, blankCapture: false });
	return (await CampaignRepository.campaignForMember(member!))!;
}

const field = (placeholder: string) => ({ ref: placeholder, control: "input[type=text]", placeholder });

describe("what the public page tells a campaign's visitors", () => {
	test("a closed site with an unchecked watched destination is only partially protected", async () => {
		const campaign = await site(1n, "watched-test.org");
		const { reportId } = memberOf(1n);
		const [target] = await AbuseRepository.listTargets(reportId);
		const url = "https://watched-test.org/";
		const next = "https://new-target.pages.dev/";
		await recordSiteCheck({ reportId, targetId: target!.id }, { url, state: "host_suspended", resolvedAddresses: [], domainStatuses: [], checkedAt: new Date() });
		await confirmedCase(2n, { url, routes: [{ hops: [
			{ index: 0, url, hostname: "watched-test.org", status: 302, contentCaptured: false },
			{ index: 1, url: next, hostname: "new-target.pages.dev", status: 200, contentCaptured: true },
		] }] }, { source: `redirector-watch:${reportId}`, sites: [next] });
		expect((await getPublicCampaign(campaign))!.sites[0]!.takedown).toBe("partial");
	});

	test("a reported site retains its first removal while a verified return has a separate time", async () => {
		const campaign = await site(1n, "return-test.org");
		const { reportId } = memberOf(1n);
		const [target] = await AbuseRepository.listTargets(reportId);
		const owner = { reportId, targetId: target!.id };
		const url = "https://return-test.org/";
		const removed = new Date();
		const returned = new Date(removed.getTime() + 60_000);
		await recordSiteCheck(owner, { url, state: "host_suspended", resolvedAddresses: [], domainStatuses: [], checkedAt: removed });
		await AbuseRepository.appendEvent({ ...owner, eventType: CONTENT_VERIFIED_EVENT, data: {
			url, verdict: "changed_malicious", tier: "analysis", finding: "phishing", state: "online", checkedAt: returned.toISOString(),
		} });
		expect((await getPublicCampaign(campaign))!.sites[0]).toMatchObject({
			firstDownAt: removed.toISOString(), takedown: "recurrence", latestCheck: { state: "online", checkedAt: returned.toISOString() },
		});
	});

	test("without guidance: the brand with its domain and no links, and what the pages ask for in page order", async () => {
		const campaign = await site(1n, "samtjo-test.com", { impersonatedBrand: GOOGLE, collectionFields: [field("Mật khẩu"), field("Email or phone")] });
		await site(2n, "other-test.com", { impersonatedBrand: GOOGLE, collectionFields: [field("Enter code")] });
		await CampaignRepository.saveSiteFacts(memberOf(1n), { language: null, thumbnailArtifactId: 7n, blankCapture: true });
		const view = (await getPublicCampaign(campaign))!;
		expect(view.visitor).toEqual({
			brand: { name: "Google", officialUrl: "https://www.google.com/", domain: "google.com", links: {} },
			kinds: ["email", "password", "code", "phone"],
		});
		expect(view.sites.map((entry) => [entry.host, entry.blankCapture, entry.thumbnailUrl])).toEqual([["samtjo-test.com", true, "/api/artifacts/7"], ["other-test.com", false, undefined]]);
	});

	test("with guidance for the brand: its sign-in host, its links and the kinds it adds; guidance for another brand is not shown", async () => {
		const campaign = await site(1n, "a-test.com", { impersonatedBrand: GOOGLE, collectionFields: [field("Password")] });
		const links = { recover: "https://accounts.google.com/signin/recovery", security: "https://myaccount.google.com/security" };
		await CampaignRepository.saveVisitorGuidance(campaign, { brand: { ...GOOGLE, domain: "google.com" }, signInHost: "accounts.google.com", kinds: ["phone"], links });
		expect((await getPublicCampaign(campaign))!.visitor).toEqual({
			brand: { ...GOOGLE, domain: "google.com", signInHost: "accounts.google.com", links },
			// The bot received an email address; the page labels a password; the guidance adds the phone.
			kinds: ["email", "password", "phone"],
		});

		await CampaignRepository.saveVisitorGuidance(campaign, { brand: { name: "Microsoft", officialUrl: "https://www.microsoft.com/", domain: "microsoft.com" }, signInHost: "login.live.com", kinds: ["card"], links: { recover: "https://account.live.com/password/reset" } });
		expect((await getPublicCampaign(campaign))!.visitor).toEqual({ brand: { ...GOOGLE, domain: "google.com", links: {} }, kinds: ["email", "password"] });
	});

	test("without a brand: no brand, and a payment page asks for a payment", async () => {
		const campaign = await site(1n, "pay-test.com", { phishingBasis: "payment_fraud" }, []);
		expect((await getPublicCampaign(campaign))!.visitor).toEqual({ kinds: ["payment"] });
	});

	test("a shared delivery command is shown as a defanged template and a reason; one that links nothing is not", async () => {
		const template = `echo "<url>"; echo '<base64>' | base64 -d | zsh\ncurl -sfL <url> | osascript -l JavaScript`;
		const delivery = (value: string, links: boolean): ExtractedIndicator => ({ kind: "delivery_command", value, links, evidence: { template, shown: "echo x", interpreters: ["osascript"] } });
		await site(1n, "one-test.app", {}, [delivery("a".repeat(64), true), delivery("b".repeat(64), false)]);
		const campaign = await site(2n, "two-test.app", {}, [delivery("a".repeat(64), true), delivery("b".repeat(64), false)]);
		const view = (await getPublicCampaign(campaign))!;
		expect(view.technical.deliveries).toEqual([{ template: `echo "<url>" [then] echo '<base64>' [pipe] base64 -d [pipe] zsh\ncurl -sfL <url> [pipe] osascript -l JavaScript`, siteCount: 2 }]);
	});

	test("a site's reports read as the case page reads them, the strongest first, and its takedown follows from them", async () => {
		const campaign = await site(1n, "trylevo-test.app");
		await SubmissionsEntity.create({ id: TRYLEVO, kind: "website", data: { kind: "website", website: { url: "https://trylevo.app/" } }, dedupeKey: "website-trylevo.app", status: "reported" });
		await seedTrylevoReports(TRYLEVO);
		const loadSiteReports = async () => (await getReportsForSubmission(TRYLEVO)).filter((report) => report.subject === "site");
		const [view] = (await getPublicCampaign(campaign, { loadSiteReports }))!.sites;
		// Cloudflare reported a restriction. No independent observation has verified it yet.
		expect(view!.takedown).toBe("pending");
		expect(view!.reports.map((report) => [report.organisation, report.role, report.bucket])).toEqual([
			["Cloudflare", "cdn", "action_taken"],
			["NameSilo", "registrar", "received"],
			["Netcraft", "blocklist", "declined"],
			["Sollutium-NL", "host", "waiting"],
		]);
		expect(view!.reports[0]).toMatchObject({ label: "Access restricted", quoted: true, ticket: "983629f3ca31bae5" });
		// What happens next is said for an open report only; no correspondence reaches the page.
		expect(view!.reports[0]!.next).toBeUndefined();
		expect(view!.reports[3]!.next).toBeDefined();
		expect(JSON.stringify(view!.reports)).not.toContain("subject");
		expect(view!.moved).toBeUndefined();
	});

	test("a site that left the CDN that acted on it and still serves: moved, in the case page's words, and only reported again", async () => {
		const campaign = await site(1n, "trylevo-test.app");
		await SubmissionsEntity.create({ id: TRYLEVO, kind: "website", data: { kind: "website", website: { url: "https://trylevo.app/" } }, dedupeKey: "website-trylevo.app", status: "reported" });
		const { site: owner } = await seedTrylevoReports(TRYLEVO);
		// What the liveness check recorded when trylevo.app left Cloudflare (liveness/host_move.ts).
		const move: HostMove = {
			key: `${owner.targetId}:routed:cdn:Cloudflare->as:43641`,
			targetId: owner.targetId.toString(),
			at: "2026-11-26T21:30:05.000Z",
			since: "2026-11-26T18:50:04.000Z",
			kind: "left_cdn",
			from: { name: "Cloudflare", cdn: "Cloudflare", asn: 13335, holder: "Cloudflare, Inc.", addresses: ["188.114.96.2", "188.114.97.2"] },
			to: { name: "Sollutium-NL", asn: 43641, holder: "Sollutium-NL SOLLUTIUM EU Sp z.o.o.", addresses: ["85.137.52.128"] },
			content: "served",
			evidence: { url: "https://trylevo.app/", state: "online", httpStatus: 200, server: "nginx/1.30.0", kitFiles: [{ url: "https://trylevo.app/js/demo.js", sha256: "d76e0b31a267064a315158b8e2937ed6de2871f842edb45b60b9107f411a0a8e" }] },
		};
		await AbuseRepository.appendEvent({ reportId: owner.reportId, targetId: owner.targetId, eventType: HOST_MOVED_EVENT, data: move });
		const loadSiteReports = async () => (await getReportsForSubmission(TRYLEVO)).filter((report) => report.subject === "site");

		const [view] = (await getPublicCampaign(campaign, { loadSiteReports }))!.sites;
		expect(view!.moved).toEqual({ at: "2026-11-26T21:30:05.000Z", kind: "left_cdn", content: "served", to: { name: "Sollutium-NL", asn: 43641 }, allegation: "malware" });
		expect(hostMoveText(view!.moved!, view!.moved!.allegation)).toBe("Moved to Sollutium-NL (AS43641) at 26 Nov 21:30 UTC — still serving malware");
		expect(hostMoveText(view!.moved!, view!.moved!.allegation, "de")).toBe("Umgezogen zu Sollutium-NL (AS43641) am 26. Nov. 21:30 UTC – verbreitet weiter Schadsoftware");
		// Cloudflare's restriction no longer stands for the site: bypassed, and the site is only reported.
		expect(view!.reports[0]).toMatchObject({ organisation: "Cloudflare", bucket: "bypassed", label: "Block bypassed" });
		expect(view!.takedown).toBe("reported");
		// No evidence of the check leaves the server.
		expect(JSON.stringify(view!.moved)).not.toContain("85.137.52.128");

		// With an earlier verified suspension on record, the same recorded match is evidence of recurrence.
		await recordSiteCheck(owner, { url: "https://trylevo.app/", state: "host_suspended", resolvedAddresses: [], domainStatuses: [], checkedAt: trylevoAt("20:30:00") });
		const [recurred] = (await getPublicCampaign(campaign, { loadSiteReports }))!.sites;
		expect(recurred!.takedown).toBe("recurrence");
		expect(recurred!.latestCheck).toEqual({ state: "online", checkedAt: move.at });
		await AbuseRepository.appendEvent({ ...owner, eventType: CONTENT_VERIFIED_EVENT, data: {
			url: "https://trylevo.app/", verdict: "not_malicious", tier: "analysis", state: "online", checkedAt: trylevoAt("22:30:00").toISOString(),
		} });
		const [replaced] = (await getPublicCampaign(campaign, { loadSiteReports }))!.sites;
		expect(replaced!.takedown).toBe("replaced");
		expect(replaced!.moved).toBeUndefined();

		// A later check found the new host took it down: the move is settled.
		await recordSiteCheck(owner, { url: "https://trylevo.app/", state: "host_suspended", resolvedAddresses: ["85.137.52.128"], domainStatuses: [], checkedAt: trylevoAt("23:30:00") });
		const [after] = (await getPublicCampaign(campaign, { loadSiteReports }))!.sites;
		expect(after!.moved).toBeUndefined();
		expect(after!.takedown).toBe("taken_down");
		expect(after!.latestCheck).toEqual({ state: "host_suspended", checkedAt: trylevoAt("23:30:00").toISOString() });
	});

	test("a silent takedown confirmed by liveness marks the campaign site taken_down even when only a blocklist replied", async () => {
		const campaign = await site(1n, "silent-down.vip");
		await SubmissionsEntity.create({ id: TRYLEVO, kind: "website", data: { kind: "website", website: { url: "https://silent-down.vip/" } }, dedupeKey: "website-silent-down.vip", status: "reported" });
		const { site: owner } = await seedTrylevoReports(TRYLEVO);
		const loadSiteReports = async () => (await getReportsForSubmission(TRYLEVO)).filter((report) => report.subject === "site").map((report) => ({
			...report,
			// Simulate only a blocklist acting while host/registrar stay waiting.
			routes: report.routes.filter((route) => route.role !== "cdn").map((route) => route.role === "blocklist" ? { ...route, messages: [{ ...route.messages[0]!, decision: { outcome: "action_taken" as const, label: "Blocklisted" } }] } : route),
		}));

		const [before] = (await getPublicCampaign(campaign, { loadSiteReports }))!.sites;
		expect(before!.takedown).toBe("blocklisted");

		await recordSiteCheck(owner, { url: "https://silent-down.vip/", state: "domain_suspended", resolvedAddresses: [], domainStatuses: ["client hold"], checkedAt: trylevoAt("22:00:00") });
		const [after] = (await getPublicCampaign(campaign, { loadSiteReports }))!.sites;
		expect(after!.takedown).toBe("taken_down");
		expect(after!.latestCheck).toEqual({ state: "domain_suspended", checkedAt: trylevoAt("22:00:00").toISOString() });
	});

	test("multiple reports of the exact same site collapse to one entry using the latest report's status and earliest firstSeenAt, while distinct path tenants stay separate", async () => {
		const url = "https://revived-test.pw/";
		const createSeparateSiteReport = async (submissionId: bigint, targetUrl: string, createdAt: Date) => {
			await SubmissionsEntity.create({
				id: submissionId,
				kind: "website",
				data: { kind: "website", website: { url: targetUrl, routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft" }] }] } },
				dedupeKey: `website-${submissionId.toString()}`,
				status: "reported",
			});
			const request = await validateAbuseReportRequest({
				targets: [new URL(targetUrl).hostname],
				allegationCategory: "phishing",
				description: "Phishing site.",
				observedUrls: [{ target: new URL(targetUrl).hostname, urls: [targetUrl] }],
			});
			const { reportId } = await AbuseRepository.createReport({ request, reporter: {}, submissionId });
			const member: CampaignSite = { submissionId, reportId, site: new URL(targetUrl).hostname };
			await CampaignRepository.recordIndicators(member, [bot]);
			await CampaignRepository.saveSiteFacts(member, { language: "en", thumbnailArtifactId: null, blankCapture: false });
			return { member, createdAt };
		};

		const first = await createSeparateSiteReport(101n, url, new Date("2026-12-01T00:00:00Z"));
		const second = await createSeparateSiteReport(102n, url, new Date("2026-12-10T00:00:00Z"));
		// Two distinct Apps Script deployments on script.google.com must remain separate sites.
		const scriptA = await createSeparateSiteReport(103n, "https://script.google.com/macros/s/DEPLOY_A/exec", new Date("2026-12-02T00:00:00Z"));
		const scriptB = await createSeparateSiteReport(104n, "https://script.google.com/macros/s/DEPLOY_B/exec", new Date("2026-12-03T00:00:00Z"));
		const campaignId = (await CampaignRepository.campaignForMember(first.member))!;

		const loadedReportIds: bigint[] = [];
		const view = (await getPublicCampaign(campaignId, {
			loadSiteReports: async (reportId) => {
				loadedReportIds.push(reportId);
				return [];
			},
		}))!;

		// 3 distinct sites: revived-test.pw (collapsed), DEPLOY_A, DEPLOY_B.
		expect(view.sites).toHaveLength(3);
		expect(view.sites.map((entry) => entry.url)).toEqual([
			url,
			"https://script.google.com/macros/s/DEPLOY_A/exec",
			"https://script.google.com/macros/s/DEPLOY_B/exec",
		]);
		// For revived-test.pw, the latest report (102n) is used for live status while firstSeenAt stays earliest.
		expect(view.sites[0]!.submissionId).toBe("102");
		expect(loadedReportIds).toEqual([second.member.reportId, scriptA.member.reportId, scriptB.member.reportId]);
		expect(await CampaignRepository.memberCount(campaignId)).toBe(3);
	});
});

describe("how far a site's takedown got", () => {
	const report = (role: PublicSiteReport["role"], bucket: PublicSiteReport["bucket"]) => ({ role, bucket });
	test("provider claims stay separate from an observed suspension, including after a later response", () => {
		for (const role of ["host", "registrar", "cdn", "platform"] as const) {
			const acted = [report(role, "action_taken")];
			expect(siteTakedown(acted)).toBe("pending");
			expect(siteTakedown(acted, { state: "online", checkedAt: new Date() })).toBe("responding");
			expect(siteTakedown(acted, { state: "host_suspended", checkedAt: new Date() })).toBe("taken_down");
		}
		expect(siteTakedown([report("blocklist", "action_taken"), report("host", "waiting")])).toBe("blocklisted");
	});

	test("independent checks distinguish removal, CDN warnings, a disabled backend and a lasting outage", () => {
		const check = (state: NonNullable<Parameters<typeof siteTakedown>[1]>["state"]) => ({ state, checkedAt: "2026-11-30T17:22:14.000Z" });
		for (const [state, expected] of [
			["domain_suspended", "taken_down"], ["domain_gone", "taken_down"], ["host_suspended", "taken_down"],
			["cdn_blocked", "warning"], ["backend_down", "disabled"], ["persistently_unreachable", "outage"],
		] as const) {
			expect(siteTakedown([report("blocklist", "action_taken"), report("host", "waiting")], check(state))).toBe(expected);
			expect(siteTakedown([report("host", "waiting")], check(state))).toBe(expected);
		}
		for (const state of ["online", "redirected", "unreachable", "removed", "parked"] as const) {
			expect(siteTakedown([report("blocklist", "action_taken"), report("host", "waiting")], check(state))).toBe("blocklisted");
		}
	});

	test("a report a provider has, whatever it decided, counts as reported; only reports that never went out are a problem", () => {
		for (const bucket of ["received", "declined", "unconfirmed", "waiting"] as const) expect(siteTakedown([report("host", bucket), report("registrar", "not_sent")])).toBe("reported");
		expect(siteTakedown([report("host", "not_sent"), report("registrar", "not_sent")])).toBe("problem");
		expect(siteTakedown([])).toBe("none");
	});
});
