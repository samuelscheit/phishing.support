import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../db/test_helpers";
import type { WebsiteKitResource } from "../website/types";
import { describeCampaignIfChanged } from "./link";
import { memberKey, type CampaignSite } from "./members";
import { previewRebuild } from "./rebuild_preview";
import { CampaignRepository } from "./repository";
import { confirmedCase } from "./test_sites";

useTemporaryDatabase();

const FRAMEWORK = "33dc89018fe5aed90ddd9f9615cba7412569abfad7d4995d81001e532aac79c9";
const KIT = "1".repeat(64);
const framework = (host: string): WebsiteKitResource => ({ url: `https://${host}/_next/static/chunks/framework-a070cbfff3c750c5.js`, mimeType: "application/javascript", size: 129_980, sha256: FRAMEWORK });
const own = (host: string, sha256: string): WebsiteKitResource => ({ url: `https://${host}/_next/static/chunks/pages/index-${sha256.slice(0, 16)}.js`, mimeType: "application/javascript", size: 20_000, sha256 });

const offline = {
	libraryFor: async () => undefined,
	isPlatformHost: async () => false,
	loadPopularDomains: async () => new Set<string>(),
};

async function site(id: bigint, host: string, files: WebsiteKitResource[]): Promise<CampaignSite> {
	const [member] = await confirmedCase(id, { url: `https://${host}/`, kitResources: files, routes: [{ hops: [] }] });
	return member!;
}

/** What the rules before this fix recorded for a site: every kit file linking, the framework chunk too. */
const oldRules = (member: CampaignSite, hashes: string[]) => CampaignRepository.recordIndicators(member, hashes.map((sha256) => ({
	kind: "kit_fingerprint" as const,
	value: sha256,
	links: true,
	evidence: { fileKind: "script", url: `https://${member.site}/${sha256.slice(0, 8)}.js`, size: 20_000 },
})));

describe("a rebuild preview", () => {
	test("lists the campaign held together only by a framework chunk as split, with the chunk that stopped linking; a kit's own campaign stays", async () => {
		const a = await site(1n, "hashkifa-cloudflare.pages.dev", [framework("hashkifa-cloudflare.pages.dev"), own("hashkifa-cloudflare.pages.dev", "b".repeat(64))]);
		const b = await site(2n, "indemnity-insurance.pages.dev", [framework("indemnity-insurance.pages.dev"), own("indemnity-insurance.pages.dev", "c".repeat(64))]);
		const c = await site(3n, "45.10.21.116", [framework("45.10.21.116"), own("45.10.21.116", "d".repeat(64))]);
		const kitOne = await site(4n, "kit-one-test.com", [framework("kit-one-test.com"), own("kit-one-test.com", KIT)]);
		const kitTwo = await site(5n, "kit-two-test.net", [framework("kit-two-test.net"), own("kit-two-test.net", KIT)]);
		await oldRules(a, [FRAMEWORK, "b".repeat(64)]);
		await oldRules(b, [FRAMEWORK, "c".repeat(64)]);
		await oldRules(c, [FRAMEWORK, "d".repeat(64)]);
		await oldRules(kitOne, [KIT]);
		await oldRules(kitTwo, [KIT]);
		const merged = (await CampaignRepository.campaignForMember(a))!;
		expect(await CampaignRepository.campaignForMember(c)).toBe(merged);
		const kitCampaign = (await CampaignRepository.campaignForMember(kitOne))!;
		expect(kitCampaign).not.toBe(merged);
		const heading = { generate: async () => ({ title: "Test campaign", summary: "Test pages ask for card data." }) };
		expect(await describeCampaignIfChanged(merged, heading)).toBe(true);
		expect(await describeCampaignIfChanged(kitCampaign, heading)).toBe(true);

		const preview = await previewRebuild(offline);
		expect(preview).toMatchObject({ sites: 5, groupedBefore: 2, groupedAfter: 1, failed: [] });
		expect(preview.changed).toHaveLength(1);
		const [split] = preview.changed;
		expect(split).toMatchObject({ campaignId: merged.toString(), sites: ["45.10.21.116", "hashkifa-cloudflare.pages.dev", "indemnity-insurance.pages.dev"] });
		expect(split!.becomes.map((part) => part.sites).sort()).toEqual([["45.10.21.116"], ["hashkifa-cloudflare.pages.dev"], ["indemnity-insurance.pages.dev"]]);
		// The largest part keeps the id its referrals were filed under; the others are new campaigns.
		expect(split!.becomes.map((part) => part.campaignId)).toContain(merged.toString());
		expect(split!.unlinked).toEqual([{ kind: "kit_fingerprint", value: FRAMEWORK, file: expect.stringMatching(/\/_next\/static\/chunks\/framework-a070cbfff3c750c5\.js$/), thirdParty: "Next.js framework chunk" }]);

		// The rebuild ran on this database: every part of the split is described anew, the kit's campaign is not.
		for (const part of split!.becomes) expect(await describeCampaignIfChanged(BigInt(part.campaignId), heading)).toBe(true);
		expect(await describeCampaignIfChanged(kitCampaign, heading)).toBe(false);
		expect((await CampaignRepository.listMembers(kitCampaign)).map(memberKey)).toEqual([kitOne, kitTwo].map(memberKey));
	});

	test("links each site through the link jobs' own path, its page texts included, without touching its language or preview", async () => {
		const a = await site(1n, "iban-one-test.com", []);
		const b = await site(2n, "iban-two-test.net", []);
		const preview = await previewRebuild({
			...offline,
			loadPageTexts: async () => [{ name: "website.mhtml", text: "Bitte überweisen Sie an DE89 3704 0044 0532 0130 00" }],
			saveThumbnail: async () => {
				throw new Error("a preview stores no thumbnail");
			},
		});
		expect(preview).toMatchObject({ groupedBefore: 0, groupedAfter: 1, failed: [] });
		expect(await CampaignRepository.campaignForMember(b)).toBe((await CampaignRepository.campaignForMember(a))!);
		expect(await CampaignRepository.listSiteFacts([a, b])).toEqual([]);
	});

	test("counts the links each kind of indicator loses, a page template's apart", async () => {
		const a = await site(1n, "hashkifa-cloudflare.pages.dev", [framework("hashkifa-cloudflare.pages.dev")]);
		const b = await site(2n, "indemnity-insurance.pages.dev", [framework("indemnity-insurance.pages.dev")]);
		const template = { kind: "kit_fingerprint" as const, value: "f".repeat(64), links: true, evidence: { fileKind: "page_structure", url: "https://x/", size: 1, tags: 31 } };
		await oldRules(a, [FRAMEWORK]);
		await oldRules(b, [FRAMEWORK]);
		const recorded = await CampaignRepository.snapshot();
		for (const member of [a, b]) {
			await CampaignRepository.recordIndicators(member, [...recorded.indicators.filter((indicator) => memberKey(indicator) === memberKey(member)), template]);
		}
		expect((await previewRebuild(offline)).lostLinks).toEqual({ "kit_fingerprint:script": 1, "kit_fingerprint:page_structure": 1 });
	});

	test("a rebuild under unchanged rules changes nothing", async () => {
		await site(1n, "kit-one-test.com", [own("kit-one-test.com", KIT)]);
		await site(2n, "kit-two-test.net", [own("kit-two-test.net", KIT)]);
		await previewRebuild(offline);
		expect(await previewRebuild(offline)).toMatchObject({ sites: 2, groupedBefore: 1, groupedAfter: 1, changed: [], failed: [] });
	});

	test("a site whose extraction fails is reported and keeps what is on record", async () => {
		await site(1n, "kit-one-test.com", [own("kit-one-test.com", KIT)]);
		const preview = await previewRebuild({ ...offline, loadPopularDomains: async () => { throw new Error("Tranco is down"); } });
		expect(preview.failed).toEqual([{ member: expect.any(String), site: "kit-one-test.com", error: "Tranco is down" }]);
	});
});
