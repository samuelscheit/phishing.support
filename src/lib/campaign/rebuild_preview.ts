import { linkSiteMember, type LinkDependencies } from "./link";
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
	/** Indicators that tied two or more sites before and no longer do, counted by kind (`kit_fingerprint:page_structure` for a page template). */
	lostLinks: Record<string, number>;
	failed: Array<{ member: string; site: string; error: string }>;
};

type Snapshot = Awaited<ReturnType<typeof CampaignRepository.snapshot>>;

function byCampaign(snapshot: Snapshot): Map<bigint, Array<Snapshot["members"][number]>> {
	const campaigns = new Map<bigint, Array<Snapshot["members"][number]>>();
	for (const member of snapshot.members) campaigns.set(member.campaignId, [...campaigns.get(member.campaignId) ?? [], member]);
	return campaigns;
}

/** Each linking indicator with the sites it ties: `kind[:fileKind]` → `kind:value` → members. */
function ties(snapshot: Snapshot): Map<string, { kind: string; members: Set<string> }> {
	const tied = new Map<string, { kind: string; members: Set<string> }>();
	for (const indicator of snapshot.indicators) {
		if (!indicator.links) continue;
		const key = `${indicator.kind}:${indicator.value}`;
		const kind = indicator.kind === "kit_fingerprint" && typeof indicator.evidence.fileKind === "string" ? `${indicator.kind}:${indicator.evidence.fileKind}` : indicator.kind;
		const entry = tied.get(key) ?? { kind, members: new Set<string>() };
		entry.members.add(memberKey(indicator));
		tied.set(key, entry);
	}
	return tied;
}

const linking = (snapshot: Snapshot) => new Set(snapshot.indicators.filter((indicator) => indicator.links).map((indicator) => `${memberKey(indicator)}|${indicator.kind}:${indicator.value}`));

/**
 * Link every confirmed site again with the current rules through the link
 * jobs' own `linkSiteMember` (each site's indicators replaced, then all
 * sites regrouped), and report every campaign whose sites end up grouped
 * differently. It writes to the database it runs on: run it on a copy
 * (`scripts/campaign_rebuild_dry_run.ts`). The sweep's urlscan backfill of
 * missing kit files and the sites' previews and languages are left out
 * (`groupingOnly`): they change no grouping.
 */
export async function previewRebuild(dependencies: Omit<LinkDependencies, "groupingOnly"> = {}): Promise<RebuildPreview> {
	const before = await CampaignRepository.snapshot();
	const failed: RebuildPreview["failed"] = [];
	const confirmed = await CampaignRepository.listConfirmedSites();
	for (const member of confirmed) {
		const site = await CampaignRepository.siteOf(member);
		if (site === undefined) continue;
		try {
			await linkSiteMember({ ...member, site }, { ...dependencies, groupingOnly: true });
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
	const tiedAfter = ties(after);
	const lostLinks: Record<string, number> = {};
	for (const [key, { kind, members }] of ties(before)) {
		if (members.size > 1 && (tiedAfter.get(key)?.members.size ?? 0) < 2) lostLinks[kind] = (lostLinks[kind] ?? 0) + 1;
	}
	return { sites: confirmed.length, groupedBefore: grouped(before), groupedAfter: grouped(after), changed, lostLinks, failed };
}
