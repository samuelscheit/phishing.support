import { describe, expect, test } from "bun:test";

import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { CampaignRepository } from "./repository";
import { reportCaseSite } from "./test_sites";
import {
	campaignDisplayTitle,
	formatCampaignDateRange,
	formatCampaignIndicator,
	formatDisplayUrl,
	shortCampaignId,
} from "./display";

useTemporaryDatabase();

describe("campaign display helpers", () => {
	test("formats all indicator kinds cleanly with singular and plural forms", () => {
		expect(formatCampaignIndicator("registered_domain", 1)).toBe("1 domain");
		expect(formatCampaignIndicator("registered_domain", 31)).toBe("31 domains");
		expect(formatCampaignIndicator("kit_fingerprint", 1)).toBe("1 kit file");
		expect(formatCampaignIndicator("kit_fingerprint", 4)).toBe("4 kit files");
		expect(formatCampaignIndicator("operator_server", 1)).toBe("1 server");
		expect(formatCampaignIndicator("operator_server", 22)).toBe("22 servers");
		expect(formatCampaignIndicator("payment_receiver", 1)).toBe("1 payment");
		expect(formatCampaignIndicator("payment_receiver", 2)).toBe("2 payments");
		expect(formatCampaignIndicator("delivery_command", 1)).toBe("1 delivery");
		expect(formatCampaignIndicator("delivery_command", 3)).toBe("3 deliveries");
		expect(formatCampaignIndicator("custom_signal", 2)).toBe("2 custom signals");
	});

	test("prefers title, then brand, then primary domain, then short campaign id", () => {
		expect(
			campaignDisplayTitle({
				id: "387673637710208447",
				title: 'Fake "Meta Protect" notice',
				sampleUrls: ["https://evil.example/login"],
			}),
		).toBe('Fake "Meta Protect" notice');

		expect(
			campaignDisplayTitle({
				id: "387673637710208447",
				title: null,
				impersonates: ["Sparkasse"],
				sampleUrls: ["https://evil.example/login"],
			}),
		).toBe("Sparkasse");

		expect(
			campaignDisplayTitle({
				id: "387673637710208447",
				title: "   ",
				sampleUrls: ["https://www.spinempire8ghthp.com/de?stag=12345"],
			}),
		).toBe("spinempire8ghthp.com");

		expect(
			campaignDisplayTitle({
				id: "387673637710208447",
				sampleUrls: [],
			}),
		).toBe("Campaign #208447");
	});

	test("formats short campaign IDs", () => {
		expect(shortCampaignId("387673637710208447")).toBe("#208447");
		expect(shortCampaignId("12345")).toBe("#12345");
	});

	test("collapses noisy tracking query strings while preserving clean paths and short queries", () => {
		expect(
			formatDisplayUrl(
				"https://spinempire8ghthp.com/de?stag=173914_6b13e435face2f29bc28b4eb&cmp=474401&http_referrer=https%2F%2Fwww.bing.com#signup",
			),
		).toBe("spinempire8ghthp.com/de?…");
		expect(formatDisplayUrl("https://storage.googleapis.com/shared_document/gmailv2.html")).toBe(
			"storage.googleapis.com/shared_document/gmailv2.html",
		);
		expect(formatDisplayUrl("https://example.com/")).toBe("example.com");
		expect(formatDisplayUrl("https://example.com/login?step=2")).toBe("example.com/login?step=2");
		expect(formatDisplayUrl("not-a-url")).toBe("not-a-url");
	});

	test("formats UTC campaign date ranges deterministically", () => {
		expect(formatCampaignDateRange("2026-12-06T18:26:00Z", "2026-12-06T18:50:00Z")).toBe(
			"Dec 6, 2026, 18:26–18:50 UTC",
		);
		expect(formatCampaignDateRange("2026-10-31T13:14:00Z", "2026-12-06T12:42:00Z")).toBe(
			"Oct 31 – Dec 6, 2026",
		);
		expect(formatCampaignDateRange("2025-12-28T10:00:00Z", "2026-01-03T12:00:00Z")).toBe(
			"Dec 28, 2025 – Jan 3, 2026",
		);
	});

	test("CampaignRepository.listCampaigns preserves saved campaign title and registered_domain indicators", async () => {
		const url = "https://spinempire8ghthp.com/de?stag=173914_long_query_param";
		await SubmissionsEntity.create({
			id: 901n,
			kind: "website",
			data: { kind: "website", website: { url } },
			dedupeKey: "campaign-display-901",
			status: "reported",
			source: "test",
			siteGroup: "spinempire8ghthp.com",
		});
		const member = await reportCaseSite(901n, url);
		const campaignId = await CampaignRepository.recordIndicators(member, [
			{ kind: "registered_domain", value: "spinempire8ghthp.com", links: true, evidence: {} },
			{ kind: "kit_fingerprint", value: "abc123", links: true, evidence: {} },
		]);
		expect(campaignId).toBeDefined();
		await CampaignRepository.saveDescription(campaignId!, {
			title: "Fake casino promo phishing",
			summary: "A phishing campaign targeting visitors with fake casino promos.",
			siteCount: 1,
		});

		const [summary] = await CampaignRepository.listCampaigns();
		expect(summary).toBeDefined();
		expect(summary!.campaign.title).toBe("Fake casino promo phishing");
		expect(
			campaignDisplayTitle({
				id: summary!.campaign.id.toString(),
				title: summary!.campaign.title,
				sampleUrls: summary!.sampleUrls,
			}),
		).toBe("Fake casino promo phishing");
		expect(formatCampaignIndicator("registered_domain", summary!.linkingIndicators.registered_domain ?? 0)).toBe("1 domain");
	});
});
