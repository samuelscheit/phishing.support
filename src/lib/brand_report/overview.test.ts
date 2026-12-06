import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { validateAbuseReportRequest } from "../abuse/contracts";
import { AbuseRepository } from "../abuse/repository";
import type { CampaignMember } from "../campaign/members";
import { CampaignRepository } from "../campaign/repository";
import type { ExtractedIndicator } from "../campaign/indicators";
import { getCampaignOverview } from "../referral/overview";
import { getPublicCampaign } from "../campaign/public_view";
import { discoverBrandChannel } from "./discovery";
import { markBrandFormFiled } from "./overview";
import { sendBrandReports } from "./service";

useTemporaryDatabase();

const environmentNames = ["SMTP_FROM", "REPLY_DOMAIN"] as const;
const originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));
beforeEach(() => {
	process.env.SMTP_FROM = "support@phishing.support";
	process.env.REPLY_DOMAIN = "phishing.support";
});
afterAll(() => {
	for (const name of environmentNames) {
		const value = originalEnvironment[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const kit: ExtractedIndicator = { kind: "kit_fingerprint", value: "a".repeat(64), links: true, evidence: { fileKind: "script", size: 1 } };

async function site(id: bigint, host: string, brand: { name: string; officialUrl: string }): Promise<CampaignMember> {
	await SubmissionsEntity.create({
		id,
		kind: "website",
		data: { kind: "website", website: { url: `https://${host}/`, routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", impersonatedBrand: brand }] }] } },
		dedupeKey: `website-${host}`,
		status: "reported",
	});
	const request = await validateAbuseReportRequest({ targets: [host], allegationCategory: "phishing", description: "Phishing.", observedUrls: [{ target: host, urls: [`https://${host}/`] }] });
	const member = { submissionId: id, reportId: (await AbuseRepository.createReport({ request, reporter: {}, submissionId: id })).reportId };
	await CampaignRepository.recordIndicators(member, [kit]);
	return member;
}

const offline = { siteOnline: async () => false };

describe("the campaign page's brand owners", () => {
	test("shows each brand with its counts and last mail, form brands with their URLs to file, and brands discovery is looking for", async () => {
		const first = await site(1n, "dhl-one.top", { name: "DHL", officialUrl: "https://www.dhl.de/" });
		await site(2n, "ms-login.top", { name: "Microsoft", officialUrl: "https://login.microsoftonline.com/" });
		await site(3n, "ms-login2.top", { name: "Microsoft", officialUrl: "https://www.microsoft.com/" });
		await site(4n, "kleine-bank-login.top", { name: "Kleine Bank", officialUrl: "https://www.kleine-bank.de/" });
		const campaignId = (await CampaignRepository.campaignForMember(first))!;
		await sendBrandReports(campaignId, offline);
		await site(5n, "dhl-two.top", { name: "DHL", officialUrl: "https://www.dhl.de/" });
		await discoverBrandChannel({ domain: "kleine-bank.de", name: "Kleine Bank", officialUrl: "https://www.kleine-bank.de/" }, { findCandidates: async () => [], fetchPage: async () => undefined });

		const overview = (await getCampaignOverview(campaignId))!;
		const { brands, unknown } = overview.brandOwners;
		// Two sites each: by id.
		expect(brands.map((brand) => brand.id)).toEqual(["dhl", "microsoft"]);
		const dhl = brands.find((brand) => brand.id === "dhl")!;
		expect(dhl).toMatchObject({ name: "DHL Group", siteCount: 2, unreportedCount: 1, channel: { kind: "email", address: "phishing@dhl.com" }, lastMail: { kind: "brand_report", status: "verified" } });
		expect(dhl.nextSupplementAt).toBeDefined();
		const microsoft = brands.find((brand) => brand.id === "microsoft")!;
		expect(microsoft).toMatchObject({ siteCount: 2, unreportedCount: 2, formText: "https://ms-login.top/\nhttps://ms-login2.top/" });
		expect(unknown).toMatchObject([{ domain: "kleine-bank.de", name: "Kleine Bank", siteCount: 1, discovery: { status: "none" } }]);
		// The brand mail is listed with the campaign's other mails.
		expect(overview.mails.map((mail) => [mail.kind, mail.recipient, mail.siteCount])).toEqual([["brand_report", "phishing@dhl.com", 1]]);

		expect(await markBrandFormFiled(campaignId, "microsoft")).toBe(2);
		const filed = (await getCampaignOverview(campaignId))!.brandOwners.brands.find((brand) => brand.id === "microsoft")!;
		expect(filed.unreportedCount).toBe(0);
		expect(filed.formText).toBeUndefined();
		await expect(markBrandFormFiled(campaignId, "microsoft")).rejects.toThrow("filed for every site already");
		await expect(markBrandFormFiled(campaignId, "dhl")).rejects.toThrow("takes reports by mail");
		await expect(markBrandFormFiled(campaignId, "paypal")).rejects.toThrow("No site of this campaign imitates paypal");
	});
});

describe("the public campaign page's brand owners", () => {
	test("names each brand told, with how many sites and whether it arrived or answered, never the mail", async () => {
		const first = await site(1n, "dhl-one.top", { name: "DHL", officialUrl: "https://www.dhl.de/" });
		await site(2n, "ms-login.top", { name: "Microsoft", officialUrl: "https://www.microsoft.com/" });
		await site(3n, "paypal-konto.top", { name: "PayPal", officialUrl: "https://www.paypal.com/" });
		const campaignId = (await CampaignRepository.campaignForMember(first))!;
		expect((await getPublicCampaign(campaignId))!.brandReports).toEqual([]);

		const run = await sendBrandReports(campaignId, offline);
		// Queued mails are not news for visitors yet.
		expect((await getPublicCampaign(campaignId))!.brandReports).toEqual([]);
		const routeOf = (brandId: string) => (run.outcomes.find((outcome) => outcome.brandId === brandId) as { route: { id: bigint } }).route.id;
		await AbuseRepository.transitionRouteStatus({ routeId: routeOf("paypal"), from: "verified", to: "delivery_failed" });
		await AbuseRepository.transitionRouteStatus({ routeId: routeOf("dhl"), from: "verified", to: "awaiting_provider_reply" });
		await markBrandFormFiled(campaignId, "microsoft");

		const view = (await getPublicCampaign(campaignId))!;
		expect(view.brandReports.map(({ name, siteCount, state }) => ({ name, siteCount, state })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
			{ name: "DHL Group", siteCount: 1, state: "sent" },
			{ name: "Microsoft", siteCount: 1, state: "sent" },
			{ name: "PayPal", siteCount: 1, state: "not_delivered" },
		]);
		expect(JSON.stringify(view.brandReports)).not.toContain("anti-phishing team");
		expect(JSON.stringify(view)).not.toContain("phishing@dhl.com");
	});
});
