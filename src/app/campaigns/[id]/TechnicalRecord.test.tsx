import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { getPublicCampaign } from "@/lib/campaign/public_view";
import { CampaignRepository } from "@/lib/campaign/repository";
import { confirmedCase } from "@/lib/campaign/test_sites";
import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { EvidenceRecord, TechnicalRecord } from "./TechnicalRecord";

useTemporaryDatabase();

test("the public record links each localized indicator to its actual case and distinguishes the capture time", async () => {
	const [site] = await confirmedCase(21n, { url: "https://archive.example.org/login" });
	const campaignId = await CampaignRepository.recordIndicators(site!, [
		{ kind: "ad_pixel", value: "x-pixel:abc", evidence: {}, links: true },
		{ kind: "origin_ip", value: "192.0.2.1", evidence: {}, links: false },
	]);
	const archivedAt = new Date("2026-02-01T04:30:00Z");
	await ArtifactsEntity.saveBuffer({ submissionId: 21n, name: "website.png", kind: "website_png", buffer: Buffer.from("capture"), archivedAt });
	const campaign = (await getPublicCampaign(campaignId!))!;
	for (const [locale, pixel, scope] of [["en", "Tracking pixel", "Context only"], ["de", "Tracking-Pixel", "Nur Kontext"]] as const) {
		const technical = renderToStaticMarkup(<TechnicalRecord campaign={campaign} locale={locale} />);
		expect(technical).toContain(pixel);
		expect(technical).toContain(scope);
		expect(technical).toContain("x-pixel:abc");
		expect(technical).toContain('href="/submissions/21"');
		const evidence = renderToStaticMarkup(<EvidenceRecord campaign={campaign} locale={locale} />);
		expect(evidence).toContain(campaign.sites[0]!.key);
		expect(evidence).toContain(archivedAt.toISOString());
	}
});
