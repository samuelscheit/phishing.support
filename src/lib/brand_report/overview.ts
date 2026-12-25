import { OperatorActionError } from "../abuse/approval/drafted_mail";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { ensureCampaignReport } from "../campaign/mail";
import { CampaignRepository } from "../campaign/repository";
import { buildDossier, type Dossier } from "../referral/dossier";
import { isSiteReported, mailsCarrying, reportedMemberKeys, reportedMembers, resendingRoutes, siteMemberKeys } from "../referral/routes";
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

/** The latest mail that counts for the campaign's members, by the rule sending uses (`mailsCarrying`): a bounced one does not. */
async function lastMailOf(routes: readonly AbuseProviderRoute[], keys: ReadonlySet<string>): Promise<AbuseProviderRoute | undefined> {
	return mailsCarrying(routes, keys, await resendingRoutes(routes)).at(-1);
}

/** The brand cards of a campaign: each matched brand with its mails, and the brands without a channel. */
export async function campaignBrandsView(dossier: Dossier): Promise<CampaignBrandsView> {
	const directory = await loadDirectory();
	const { matched, unmatched } = campaignBrands(dossier, directory);
	const report = await AbuseRepository.getCampaignReport(BigInt(dossier.campaignId));
	const events = report ? await AbuseRepository.listEvents(report.id) : [];
	const brands: BrandCardView[] = [];
	for (const { owner, sites } of matched) {
		const keys = new Set(sites.flatMap(siteMemberKeys));
		const base = { id: owner.id, name: owner.name, channel: owner.channel, confidence: owner.confidence, source: owner.source, quote: owner.quote, siteCount: sites.length };
		if (owner.channel.kind !== "email") {
			const filed = filedMembers(events, owner.id);
			const open = sites.filter((site) => !isSiteReported(site, filed));
			brands.push({ ...base, unreportedCount: open.length, ...(open.length ? { formText: open.map((site) => site.url).join("\n") } : {}) });
			continue;
		}
		const routes = await AbuseRepository.listCampaignRoutesByRegistryKey(brandRegistryKey(owner.id));
		const reported = await reportedMembers(brandRegistryKey(owner.id), routes);
		const unreportedCount = sites.filter((site) => !isSiteReported(site, reported)).length;
		const last = await lastMailOf(routes, keys);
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

/** What the public campaign page says about one brand owner told about the campaign: who, since when, about how many sites, and whether it arrived or answered. */
export type PublicBrandReport = {
	name: string;
	firstSentAt: string;
	lastSentAt: string;
	siteCount: number;
	state: "sent" | "answered" | "not_delivered";
};

const ANSWERED = new Set(["acknowledged", "provider_rejected"]);
/** The mail server took the mail. */
const DELIVERED = new Set(["submitted", "awaiting_provider_reply", ...ANSWERED]);
/** The mail never arrived. */
const FAILED = new Set(["delivery_failed", "failed"]);

/**
 * The brand owners a campaign's sites were reported to, by mail or the
 * operator's filed form. Only the state is public, never the mail.
 */
export async function publicBrandReports(dossier: Pick<Dossier, "campaignId" | "sites">): Promise<PublicBrandReport[]> {
	const { matched } = campaignBrands(dossier, await loadDirectory());
	const report = await AbuseRepository.getCampaignReport(BigInt(dossier.campaignId));
	const events = report ? await AbuseRepository.listEvents(report.id) : [];
	const views: PublicBrandReport[] = [];
	for (const { owner, sites } of matched) {
		const keys = new Set(sites.flatMap(siteMemberKeys));
		if (owner.channel.kind !== "email") {
			const filed = events.filter((event) => event.eventType === BRAND_FORM_FILED_EVENT && event.data.brandId === owner.id);
			const covered = sites.filter((site) => isSiteReported(site, filedMembers(filed, owner.id)));
			if (covered.length) views.push({ name: owner.name, firstSentAt: filed[0]!.createdAt.toISOString(), lastSentAt: filed.at(-1)!.createdAt.toISOString(), siteCount: covered.length, state: "sent" });
			continue;
		}
		// Only what the mail server settled: a mail still queued or sending is not news for visitors yet.
		const routes = (await AbuseRepository.listCampaignRoutesByRegistryKey(brandRegistryKey(owner.id)))
			.filter((route) => (DELIVERED.has(route.status) || FAILED.has(route.status)) && reportedMemberKeys(route).some((key) => keys.has(key)))
			.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
		if (!routes.length) continue;
		const delivered = routes.filter((route) => DELIVERED.has(route.status));
		const counted = delivered.length ? delivered : routes;
		const countedKeys = new Set(counted.flatMap(reportedMemberKeys));
		views.push({
			name: owner.name,
			firstSentAt: routes[0]!.createdAt.toISOString(),
			lastSentAt: routes.at(-1)!.createdAt.toISOString(),
			siteCount: sites.filter((site) => isSiteReported(site, countedKeys)).length,
			state: !delivered.length ? "not_delivered" : delivered.some((route) => ANSWERED.has(route.status)) ? "answered" : "sent",
		});
	}
	return views;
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
	const open = brand.sites.filter((site) => !isSiteReported(site, filed));
	if (!open.length) throw new OperatorActionError(`${brand.owner.name}'s form was filed for every site already.`);
	await AbuseRepository.appendEvent({ reportId, targetId, eventType: BRAND_FORM_FILED_EVENT, data: { brandId, memberKeys: open.map((site) => site.key), ...(channel.kind === "form" ? { formUrl: channel.url } : {}) } });
	return open.length;
}
