import { OperatorActionError } from "../abuse/approval/drafted_mail";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { ensureCampaignReport } from "../campaign/mail";
import { CampaignRepository } from "../campaign/repository";
import { buildDossier, type Dossier } from "../referral/dossier";
import { LIVE_STATUSES, reportedMemberKeys, reportedMembers } from "../referral/routes";
import { loadDirectory } from "./directory";
import { listDiscoveries } from "./discovery";
import { campaignBrands } from "./match";
import { brandMailKind, brandRegistryKey } from "./routes";
import type { BrandChannel, DiscoveryStatus } from "./schema";
import { SUPPLEMENT_INTERVAL_MS } from "./service";

/** What the operator's campaign page shows per brand the campaign imitates. */
export type BrandCardView = {
	id: string;
	name: string;
	channel: BrandChannel;
	confidence: string;
	source: string;
	quote: string;
	siteCount: number;
	unreportedCount: number;
	lastMail?: { kind: string; status: string; createdAt: string };
	/** When the next supplement may go, while there are new sites and the week since the last mail is not over. */
	nextSupplementAt?: string;
	/** For a brand that takes reports only by form: the sites not filed yet, one URL per line, to paste into the form. */
	formText?: string;
};

/** A brand of the campaign the directory has no channel for, with its discovery's state. */
export type UnknownBrandView = { domain: string; name: string; siteCount: number; discovery?: { status: DiscoveryStatus; checkedAt: string; nextAttemptAt?: string; rejection?: string } };

export type CampaignBrandsView = { brands: BrandCardView[]; unknown: UnknownBrandView[] };

/** The operator filed a brand's form for these members. */
export const BRAND_FORM_FILED_EVENT = "brand.form_filed";

function filedMembers(events: ReadonlyArray<{ eventType: string; data: Record<string, unknown> }>, brandId: string): Set<string> {
	return new Set(events
		.filter((event) => event.eventType === BRAND_FORM_FILED_EVENT && event.data.brandId === brandId)
		.flatMap((event) => (Array.isArray(event.data.memberKeys) ? event.data.memberKeys.filter((key): key is string => typeof key === "string") : [])));
}

function lastMailOf(routes: readonly AbuseProviderRoute[], keys: ReadonlySet<string>): AbuseProviderRoute | undefined {
	return routes
		.filter((route) => LIVE_STATUSES.has(route.status) && reportedMemberKeys(route).some((key) => keys.has(key)))
		.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
		.at(-1);
}

/** The brand cards of a campaign: each matched brand with its mails, and the brands without a channel. */
export async function campaignBrandsView(dossier: Dossier): Promise<CampaignBrandsView> {
	const directory = await loadDirectory();
	const { matched, unmatched } = campaignBrands(dossier, directory);
	const report = await AbuseRepository.getCampaignReport(BigInt(dossier.campaignId));
	const events = report ? await AbuseRepository.listEvents(report.id) : [];
	const brands: BrandCardView[] = [];
	for (const { owner, sites } of matched) {
		const keys = new Set(sites.map((site) => site.key));
		const base = { id: owner.id, name: owner.name, channel: owner.channel, confidence: owner.confidence, source: owner.source, quote: owner.quote, siteCount: sites.length };
		if (owner.channel.kind !== "email") {
			const filed = filedMembers(events, owner.id);
			const open = sites.filter((site) => !filed.has(site.key));
			brands.push({ ...base, unreportedCount: open.length, ...(open.length ? { formText: open.map((site) => site.url).join("\n") } : {}) });
			continue;
		}
		const routes = await AbuseRepository.listCampaignRoutesByRegistryKey(brandRegistryKey(owner.id));
		const reported = await reportedMembers(brandRegistryKey(owner.id), routes);
		const unreportedCount = sites.filter((site) => !reported.has(site.key)).length;
		const last = lastMailOf(routes, keys);
		const due = last && unreportedCount > 0 ? new Date(last.createdAt.getTime() + SUPPLEMENT_INTERVAL_MS) : undefined;
		brands.push({
			...base,
			unreportedCount,
			...(last ? { lastMail: { kind: brandMailKind(last) ?? "brand_report", status: last.status, createdAt: last.createdAt.toISOString() } } : {}),
			...(due && due.getTime() > Date.now() ? { nextSupplementAt: due.toISOString() } : {}),
		});
	}
	const discoveries = new Map((await listDiscoveries()).map((discovery) => [discovery.domain, discovery]));
	const unknown = unmatched.map((brand) => {
		const discovery = discoveries.get(brand.domain);
		return {
			domain: brand.domain,
			name: brand.name,
			siteCount: brand.sites.length,
			...(discovery ? {
				discovery: {
					status: discovery.status,
					checkedAt: discovery.checkedAt.toISOString(),
					...(discovery.nextAttemptAt ? { nextAttemptAt: discovery.nextAttemptAt.toISOString() } : {}),
					...(discovery.rejection ? { rejection: discovery.rejection } : {}),
				},
			} : {}),
		};
	});
	return { brands, unknown };
}

/** The operator filed a form-only brand's form for every site of the campaign not filed yet. */
export async function markBrandFormFiled(campaignId: bigint, brandId: string): Promise<number> {
	const current = await CampaignRepository.currentCampaignId(campaignId);
	if (current === undefined) throw new OperatorActionError(`Campaign ${campaignId.toString()} does not exist.`);
	const dossier = await buildDossier(current);
	const brand = campaignBrands(dossier, await loadDirectory()).matched.find((candidate) => candidate.owner.id === brandId);
	if (!brand) throw new OperatorActionError(`No site of this campaign imitates ${brandId}.`);
	const channel = brand.owner.channel;
	if (channel.kind === "email") throw new OperatorActionError(`${brand.owner.name} takes reports by mail; they are sent automatically.`);
	const { reportId, targetId } = await ensureCampaignReport(current);
	const filed = filedMembers(await AbuseRepository.listEvents(reportId), brandId);
	const open = brand.sites.filter((site) => !filed.has(site.key));
	if (!open.length) throw new OperatorActionError(`${brand.owner.name}'s form was filed for every site already.`);
	await AbuseRepository.appendEvent({ reportId, targetId, eventType: BRAND_FORM_FILED_EVENT, data: { brandId, memberKeys: open.map((site) => site.key), ...(channel.kind === "form" ? { formUrl: channel.url } : {}) } });
	return open.length;
}
