import { OperatorActionError } from "../abuse/approval/drafted_mail";
import { abuseCaseTag } from "../abuse/mail/correlation";
import { approvalDraftOf } from "../abuse/persistence/approvals";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { draftCampaignMail, ensureCampaignReport, nextRouteKey } from "../campaign/mail";
import { CampaignRepository } from "../campaign/repository";
import { listSiteChecksForTargets } from "../liveness/repository";
import { buildDossier, type Dossier, type DossierDependencies, type DossierSite } from "../referral/dossier";
import { isSiteReported, mailsCarrying, reportedMembers, resendingRoutes, siteMemberKeys } from "../referral/routes";
import { publicCampaignUrl, publicEvidenceUrl } from "../campaign/urls";
import { reportProductionError } from "../monitoring";
import { serviceIdentity } from "../network/service_identity";
import { record } from "../util/values";
import { urlsIn } from "../abuse/approval/drafted_mail";
import { DAY_MS } from "../util/date_time";
import { loadDirectory, type BrandOwner } from "./directory";
import { brandAttachments, brandReportDraft, brandSupplementDraft, type BrandMailKind } from "./drafts";
import { campaignBrands, type MatchedBrand, type UnmatchedBrand } from "./match";
import { brandRegistryKey } from "./routes";
import { disableBrandAfterBounces } from "./bounces";

/**
 * Brand-owner reports (docs/design/brand-owner-reporting.md): every campaign
 * imitating a brand in the directory is reported to the brand once, and its
 * later sites at most weekly as supplements. They are sent automatically,
 * like takedown reports; a daily cap per brand keeps a clustering error from
 * flooding a brand's inbox.
 */

export class BrandReportError extends OperatorActionError {
	constructor(message: string) {
		super(message);
		this.name = "BrandReportError";
	}
}

/** A brand hears about new sites of one campaign at most this often. */
export const SUPPLEMENT_INTERVAL_MS = 7 * DAY_MS;
/** A campaign whose sites are all older than this, and none still online, is not reported any more. */
export const ACTIVE_WINDOW_MS = 30 * DAY_MS;
const DEFAULT_MAILS_PER_DAY = 20;
/** How long one brand's mail composition may hold its lock. */
const MAIL_LOCK_MS = 60_000;

/** At most this many mails go to one brand in any 24 hours (`BRAND_MAILS_PER_DAY`, default 20). */
export function brandMailsPerDay(env: Record<string, string | undefined> = process.env): number {
	const value = Number(env.BRAND_MAILS_PER_DAY);
	return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAILS_PER_DAY;
}

export type BrandReportDependencies = {
	dossier?: DossierDependencies;
	now?: () => Date;
	/** Whether a site's latest liveness check found it online; read from the site checks by default. */
	siteOnline?: (site: DossierSite) => Promise<boolean>;
	mailsPerDay?: number;
};

/** What one brand's mail about a campaign came to. */
export type BrandOutcome =
	| { brandId: string; kind: "sent"; route: AbuseProviderRoute }
	| { brandId: string; kind: "up_to_date" }
	| { brandId: string; kind: "not_by_mail" }
	/** Waiting for the week since the last mail, for the daily cap, or for another composition of the brand's mail to finish (`busy`), until `until`. */
	| { brandId: string; kind: "waiting"; reason: "weekly" | "daily_cap" | "busy"; until: Date };

export type BrandReportRun = {
	campaignId?: bigint;
	/** The campaign has no site seen in the last 30 days and none online: nothing is sent. */
	inactive: boolean;
	outcomes: BrandOutcome[];
	/** Brands the directory has no channel for, for discovery. */
	unmatched: UnmatchedBrand[];
	/** When the campaign's next mail falls due. */
	nextAt?: Date;
};

async function latestCheckOnline(site: DossierSite): Promise<boolean> {
	const targets = await AbuseRepository.listTargets(BigInt(site.reportId));
	const checks = await listSiteChecksForTargets(targets.map((target) => target.id));
	const latest = checks.sort((a, b) => a.checkedAt.getTime() - b.checkedAt.getTime()).at(-1);
	return latest?.state === "online";
}

/** A campaign worth a brand's attention: a site seen in the last 30 days, or one still online. */
async function isActive(sites: readonly DossierSite[], now: Date, siteOnline: (site: DossierSite) => Promise<boolean>): Promise<boolean> {
	if (sites.some((site) => now.getTime() - new Date(site.firstSeenAt).getTime() <= ACTIVE_WINDOW_MS)) return true;
	for (const site of sites) if (await siteOnline(site)) return true;
	return false;
}

/**
 * Send one brand what it has not had of a campaign: the first report, or a
 * supplement with the new sites once a week has passed since its last mail
 * about the campaign. `force` (the operator's "send now") skips the week and
 * the daily cap.
 */
async function sendToBrand(params: {
	campaignId: bigint;
	dossier: Dossier;
	brand: MatchedBrand & { owner: BrandOwner & { channel: { kind: "email"; address: string } } };
	summary: string | null | undefined;
	now: Date;
	mailsPerDay: number;
	force: boolean;
}): Promise<BrandOutcome> {
	const brandId = params.brand.owner.id;
	// One brand's mails are composed one at a time, whichever campaign, job or operator asks: two campaigns that merged
	// into one, or the operator's button during a job, would otherwise both see the members unreported.
	const lockKey = `brand-mail:${brandId}`;
	const owner = `brand-mail:${crypto.randomUUID()}`;
	if (!await AbuseRepository.tryAcquireLock(lockKey, owner, MAIL_LOCK_MS)) {
		if (params.force) throw new BrandReportError(`A mail to ${params.brand.owner.name} is being sent right now; try again in a minute.`);
		return { brandId, kind: "waiting", reason: "busy", until: new Date(params.now.getTime() + MAIL_LOCK_MS) };
	}
	try {
		// Mails that failed for good since the last check (a synchronous SMTP refusal) switch a dead mailbox off before another goes out.
		if (await disableBrandAfterBounces({ providerRegistryKey: brandRegistryKey(brandId) })) return { brandId, kind: "not_by_mail" };
		return await composeAndSend(params);
	} finally {
		await AbuseRepository.releaseLock(lockKey, owner);
	}
}

async function composeAndSend(params: Parameters<typeof sendToBrand>[0]): Promise<BrandOutcome> {
	const { brand, now } = params;
	const brandId = brand.owner.id;
	const registryKey = brandRegistryKey(brandId);
	const routes = await AbuseRepository.listCampaignRoutesByRegistryKey(registryKey);
	const resending = await resendingRoutes(routes);
	const reported = await reportedMembers(registryKey, routes);
	const newSites = brand.sites.filter((site) => !isSiteReported(site, reported));
	if (!newSites.length) return { brandId, kind: "up_to_date" };
	const earlier = mailsCarrying(routes, new Set(brand.sites.flatMap(siteMemberKeys)), resending);
	if (!params.force) {
		const last = earlier.at(-1);
		if (last && now.getTime() - last.createdAt.getTime() < SUPPLEMENT_INTERVAL_MS) {
			return { brandId, kind: "waiting", reason: "weekly", until: new Date(last.createdAt.getTime() + SUPPLEMENT_INTERVAL_MS) };
		}
		const today = routes.filter((route) => route.status !== "discarded" && now.getTime() - route.createdAt.getTime() < DAY_MS)
			.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
		if (today.length >= params.mailsPerDay) {
			// More mails for one brand than any real campaign wave sends: likely a clustering error, worth a look.
			void reportProductionError({ source: "worker", category: "brand_report_daily_cap", fingerprintKey: `brand-daily-cap:${brandId}`, error: new Error(`${brand.owner.name} reached its daily cap of ${params.mailsPerDay} brand mails; campaign ${params.campaignId.toString()} waits.`), context: { brandId, campaignId: params.campaignId.toString() } });
			return { brandId, kind: "waiting", reason: "daily_cap", until: new Date(today[0]!.createdAt.getTime() + DAY_MS) };
		}
	}
	const { reportId, targetId } = await ensureCampaignReport(params.campaignId);
	const first = earlier[0];
	const kind: BrandMailKind = first ? "brand_supplement" : "brand_report";
	const context = { dossier: params.dossier, owner: brand.owner, brandSites: brand.sites, summary: params.summary, caseTag: abuseCaseTag(reportId) };
	const draft = first
		? brandSupplementDraft({ ...context, newSites, firstReportedAt: first.createdAt.toISOString() })
		: brandReportDraft(context);
	assertSendable(draft, params.dossier);
	const ownRoutes = await AbuseRepository.listRoutes(reportId);
	const route = await draftCampaignMail({
		reportId,
		targetId,
		routeKey: nextRouteKey(ownRoutes, registryKey),
		registryKey,
		recipient: brand.owner.channel.address,
		recipientLabel: brand.owner.name,
		draft,
		memberKeys: newSites.map((site) => site.key),
		provenance: { source: "brand_directory", brandId, brandSource: brand.owner.source, confidence: brand.owner.confidence },
		snapshot: { brandMailKind: kind },
		attachments: brandAttachments(params.dossier, first ? newSites : brand.sites),
	});
	if (!await AbuseRepository.reviewDraftedRoute(route.id, route.draftRevision, { action: "approve", draft: approvalDraftOf(route)!, automatic: true })) throw new Error(`The brand mail ${route.id.toString()} changed while it was queued.`);
	return { brandId, kind: "sent", route: (await AbuseRepository.getRoute(route.id))! };
}

/** The longest body a brand mail may have; the sender refuses anything over 20,000 characters. */
const MAX_BODY_LENGTH = 19_000;

/** Every URL a brand mail may carry: the campaign's sites and the servers they send to, its indicators' endpoints, and our own pages. */
function allowedUrls(dossier: Dossier): Set<string> {
	const indicatorUrls = dossier.indicators.flatMap((indicator) => [indicator.evidence.endpointUrl, indicator.evidence.url, record(indicator.evidence.delivered).url]).filter((value): value is string => typeof value === "string");
	return new Set([
		...dossier.sites.flatMap((site) => [site.url, ...site.dataDestinations.map((destination) => destination.url)]),
		...indicatorUrls,
		publicCampaignUrl(dossier.campaignId),
		publicEvidenceUrl(dossier.campaignId),
		serviceIdentity.url,
	]);
}

/**
 * A mail nobody approves is checked before it is queued: every link in it is
 * one of the campaign's own (a site, a server it sends to, an indicator's
 * endpoint) or ours, and it is short enough for the sender. Text from the
 * phishing pages cannot slip another link in.
 */
function assertSendable(draft: { body: string }, dossier: Dossier): void {
	if (draft.body.length > MAX_BODY_LENGTH) throw new Error(`The brand mail of campaign ${dossier.campaignId} is ${draft.body.length} characters long, over ${MAX_BODY_LENGTH}.`);
	const allowed = allowedUrls(dossier);
	const foreign = urlsIn(draft.body).filter((url) => !allowed.has(url));
	if (foreign.length) throw new Error(`The brand mail of campaign ${dossier.campaignId} links ${foreign.join(", ")}, which the campaign's records do not name.`);
}

type CampaignBrandState = { campaignId: bigint; dossier: Dossier; matched: MatchedBrand[]; unmatched: UnmatchedBrand[]; summary: string | null | undefined };

async function campaignBrandState(campaignId: bigint, dependencies: BrandReportDependencies): Promise<CampaignBrandState | undefined> {
	const current = await CampaignRepository.currentCampaignId(campaignId);
	if (current === undefined) return undefined;
	const dossier = await buildDossier(current, dependencies.dossier);
	if (!dossier.sites.length) return undefined;
	const { matched, unmatched } = campaignBrands(dossier, await loadDirectory());
	return { campaignId: current, dossier, matched, unmatched, summary: (await CampaignRepository.getCampaign(current))?.summary };
}

const byMail = (brand: MatchedBrand): brand is MatchedBrand & { owner: BrandOwner & { channel: { kind: "email"; address: string } } } => brand.owner.channel.kind === "email";

/**
 * Report a campaign to every brand it imitates that takes reports by mail,
 * as far as each is due. Returns what happened per brand, the brands without
 * a channel, and when the next mail falls due.
 */
export async function sendBrandReports(campaignId: bigint, dependencies: BrandReportDependencies = {}): Promise<BrandReportRun> {
	const now = (dependencies.now ?? (() => new Date()))();
	const state = await campaignBrandState(campaignId, dependencies);
	if (!state) return { inactive: false, outcomes: [], unmatched: [] };
	const base = { campaignId: state.campaignId, unmatched: state.unmatched };
	if (!state.matched.length) return { ...base, inactive: false, outcomes: [] };
	if (!await isActive(state.dossier.sites, now, dependencies.siteOnline ?? latestCheckOnline)) return { ...base, inactive: true, outcomes: [] };
	const outcomes: BrandOutcome[] = [];
	for (const brand of state.matched) {
		if (!byMail(brand)) {
			outcomes.push({ brandId: brand.owner.id, kind: "not_by_mail" });
			continue;
		}
		outcomes.push(await sendToBrand({ campaignId: state.campaignId, dossier: state.dossier, brand, summary: state.summary, now, mailsPerDay: dependencies.mailsPerDay ?? brandMailsPerDay(), force: false }));
	}
	const waits = outcomes.flatMap((outcome) => (outcome.kind === "waiting" ? [outcome.until.getTime()] : []));
	return { ...base, inactive: false, outcomes, ...(waits.length ? { nextAt: new Date(Math.min(...waits)) } : {}) };
}

/** The operator's "send now" for one brand of a campaign: the report or supplement, without waiting for the week or the daily cap. */
export async function sendBrandReportNow(campaignId: bigint, brandId: string, dependencies: BrandReportDependencies = {}): Promise<AbuseProviderRoute> {
	const state = await campaignBrandState(campaignId, dependencies);
	if (!state) throw new BrandReportError(`Campaign ${campaignId.toString()} does not exist or has no sites.`);
	const brand = state.matched.find((candidate) => candidate.owner.id === brandId);
	if (!brand) throw new BrandReportError(`No site of this campaign imitates ${brandId}.`);
	if (!byMail(brand)) throw new BrandReportError(`${brand.owner.name} takes no reports by mail.`);
	const outcome = await sendToBrand({ campaignId: state.campaignId, dossier: state.dossier, brand, summary: state.summary, now: (dependencies.now ?? (() => new Date()))(), mailsPerDay: Number.POSITIVE_INFINITY, force: true });
	if (outcome.kind !== "sent") throw new BrandReportError(`${brand.owner.name} has every site of this campaign already.`);
	return outcome.route;
}
