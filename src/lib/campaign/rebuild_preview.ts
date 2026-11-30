import { extractIndicators, type IndicatorDependencies } from "./indicators";
import { memberKey } from "./members";
import { CampaignRepository } from "./repository";

/** One campaign whose sites the rebuild groups differently, and the indicators that stop tying them. */
type CampaignRegrouping = {
	campaignId: string;
	sites: string[];
	/** The campaigns its sites end up in, with every site each then has. */
	becomes: Array<{ campaignId: string; sites: string[] }>;
	/** Indicators that linked a site of it before and no longer do (or no longer exist). */
	unlinked: Array<{ kind: string; value: string; file?: string; thirdParty?: string }>;
};

export type RebuildPreview = {
	sites: number;
	/** Campaigns of two or more sites, before and after. */
	groupedBefore: number;
	groupedAfter: number;
	changed: CampaignRegrouping[];
	failed: Array<{ member: string; site: string; error: string }>;
};

type Snapshot = Awaited<ReturnType<typeof CampaignRepository.snapshot>>;

function byCampaign(snapshot: Snapshot): Map<bigint, Array<Snapshot["members"][number]>> {
	const campaigns = new Map<bigint, Array<Snapshot["members"][number]>>();
	for (const member of snapshot.members) campaigns.set(member.campaignId, [...campaigns.get(member.campaignId) ?? [], member]);
	return campaigns;
}

const linking = (snapshot: Snapshot) => new Set(snapshot.indicators.filter((indicator) => indicator.links).map((indicator) => `${memberKey(indicator)}|${indicator.kind}:${indicator.value}`));

/**
 * Link every confirmed site again with the current rules, exactly as the
 * rules sweep's link jobs do (each site's indicators replaced, then all
 * sites regrouped), and report every campaign whose sites end up grouped
 * differently. It writes to the database it runs on: run it on a copy
 * (`scripts/campaign_rebuild_dry_run.ts`). The sweep's urlscan backfill of
 * missing kit files and the sites' previews and languages are left out:
 * they change no grouping.
 */
export async function previewRebuild(dependencies: IndicatorDependencies = {}): Promise<RebuildPreview> {
	const before = await CampaignRepository.snapshot();
	const failed: RebuildPreview["failed"] = [];
	const confirmed = await CampaignRepository.listConfirmedSites();
	for (const member of confirmed) {
		const site = await CampaignRepository.siteOf(member);
		if (site === undefined) continue;
		try {
			await CampaignRepository.recordIndicators(member, await extractIndicators({ ...member, site }, dependencies));
		} catch (error) {
			failed.push({ member: memberKey(member), site, error: error instanceof Error ? error.message : String(error) });
		}
	}
	const after = await CampaignRepository.snapshot();

	const campaignAfter = new Map(after.members.map((member) => [memberKey(member), member.campaignId]));
	const afterCampaigns = byCampaign(after);
	const linkedAfter = linking(after);
	const evidenceOf = new Map(after.indicators.map((indicator) => [`${memberKey(indicator)}|${indicator.kind}:${indicator.value}`, indicator.evidence]));
	const sitesOf = (members: ReadonlyArray<Snapshot["members"][number]>) => members.map((member) => member.site).sort();
	const changed: CampaignRegrouping[] = [];
	for (const [campaignId, members] of byCampaign(before)) {
		const keys = new Set(members.map(memberKey));
		const into = [...new Set(members.map((member) => campaignAfter.get(memberKey(member))))];
		const same = into.length === 1 && into[0] !== undefined && (afterCampaigns.get(into[0]) ?? []).every((member) => keys.has(memberKey(member)));
		if (same) continue;
		const unlinked = new Map<string, CampaignRegrouping["unlinked"][number]>();
		for (const key of linking(before)) {
			const [member, indicator] = key.split("|") as [string, string];
			if (!keys.has(member) || linkedAfter.has(key)) continue;
			const separator = indicator.indexOf(":");
			const evidence = evidenceOf.get(key) ?? {};
			unlinked.set(indicator, {
				kind: indicator.slice(0, separator),
				value: indicator.slice(separator + 1),
				...(typeof evidence.url === "string" ? { file: evidence.url } : {}),
				...(typeof evidence.library === "string" ? { thirdParty: evidence.library } : {}),
			});
		}
		changed.push({
			campaignId: campaignId.toString(),
			sites: sitesOf(members),
			becomes: into.map((id) => ({ campaignId: id?.toString() ?? "none", sites: id === undefined ? [] : sitesOf(afterCampaigns.get(id) ?? []) })),
			unlinked: [...unlinked.values()],
		});
	}
	const grouped = (snapshot: Snapshot) => [...byCampaign(snapshot).values()].filter((members) => members.length > 1).length;
	return { sites: confirmed.length, groupedBefore: grouped(before), groupedAfter: grouped(after), changed, failed };
}
