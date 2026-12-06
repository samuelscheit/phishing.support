import { CampaignRepository } from "@/lib/campaign/repository";
import { MjpRepository } from "@/lib/referral/mjp/repository";
import { CampaignsListClient, type CampaignListItem } from "./CampaignsListClient";

export const dynamic = "force-dynamic";

export default async function CampaignsPage() {
	const [campaigns, mjpSession] = await Promise.all([
		CampaignRepository.listCampaigns(),
		MjpRepository.getSessionPublic(),
	]);

	const items: CampaignListItem[] = campaigns.map((summary) => ({
		id: summary.campaign.id.toString(),
		...(summary.campaign.title ? { title: summary.campaign.title } : {}),
		memberCount: summary.memberCount,
		firstSeenAt: summary.firstSeenAt.toISOString(),
		lastSeenAt: summary.lastSeenAt.toISOString(),
		linkingIndicators: summary.linkingIndicators,
		sampleUrls: summary.sampleUrls,
		hasGermanServer: summary.hasGermanServer,
		germanHosts: summary.germanHosts,
		...(summary.mjpSummary ? { mjpSummary: summary.mjpSummary } : {}),
	}));

	return <CampaignsListClient campaigns={items} mjpSession={mjpSession} />;
}
