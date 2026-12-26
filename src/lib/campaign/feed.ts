import { cachedDocument, conditionalResponse, type CachedDocument } from "../http/conditional_response";
import { csv } from "../util/csv";
import { envBool } from "../util/env";
import { sha256Hex } from "../util/hash";
import { campaignMispEvent, mergedMispEvent, mispEventDocument, mispManifestEntry, type MispEvent, type MispManifestEntry } from "./misp";
import { AbuseRepository } from "../abuse/repository";
import { ArtifactsEntity } from "../db/entities/artifacts";
import { SubmissionsEntity } from "../db/entities/submissions";
import { getReportsByIds } from "../submissions/abuse_details";
import { withRotations } from "../submissions/rotations";
import { loadPublicCampaign, type PublicCampaignDependencies, type PublicCampaignSource } from "./public_view";
import { CampaignRepository } from "./repository";
import { onPublicWithdrawal } from "./withdrawals";
import type { Campaign } from "./schema";
import { publicCampaignUrl } from "./urls";

/**
 * The public pull feed, for blocklists and CERTs that pull rather than
 * receive reports: every campaign as a MISP feed (manifest.json and one
 * event file per campaign, the layout MISP's "Add feed" fetches) and every
 * confirmed site as one CSV. Rendered from the public campaign pages, so it
 * says nothing they do not.
 */
export type PublicFeed = {
	manifest: CachedDocument;
	/** By event UUID. */
	events: ReadonlyMap<string, CachedDocument>;
	csv: CachedDocument;
};

const JSON_TYPE = "application/json; charset=utf-8";
const CSV_TYPE = "text/csv; charset=utf-8; header=present";

export const PHISHING_CSV_HEADER = ["url", "first_seen", "last_seen", "state", "campaign_url", "brand"] as const;

const latest = (dates: readonly Date[]) => (dates.length ? new Date(Math.max(...dates.map((date) => date.getTime()))) : undefined);

/** The campaign every merge of `campaign` ended in; undefined on a cycle or a dangling id. */
function survivorOf(campaign: Campaign, byId: ReadonlyMap<bigint, Campaign>): Campaign | undefined {
	let current: Campaign | undefined = campaign;
	for (let hops = 0; current?.mergedInto != null; hops += 1) {
		if (hops > byId.size) return undefined;
		current = byId.get(current.mergedInto);
	}
	return current;
}

/**
 * One row per confirmed site. `last_seen` is the latest liveness check when
 * it found the site serving, else empty; `state` is the public page's
 * takedown state: a site taken down stays listed, marked `taken_down`.
 */
function phishingCsv(sources: readonly PublicCampaignSource[]): string {
	return csv([
		PHISHING_CSV_HEADER,
		...sources.flatMap(({ view }) => view.sites.map((site) => [
			site.url,
			site.firstSeenAt,
			site.latestCheck?.state === "online" ? site.latestCheck.checkedAt : "",
			site.takedown,
			publicCampaignUrl(view.campaignId),
			view.visitor.brand?.name ?? "",
		])),
	]);
}

const unique = (ids: readonly bigint[]) => [...new Set(ids)];
/** Let requests waiting meanwhile run: a render is CPU-bound once the tables are read. */
const yieldToRequests = () => new Promise((resolve) => setImmediate(resolve));
const REPORT_SLICE = 100;

/**
 * What loadPublicCampaign reads for these campaigns, each table read once
 * for all of them: rendering every campaign one query at a time blocked the
 * server for tens of seconds.
 */
async function batchedDependencies(campaignIds: readonly bigint[]): Promise<PublicCampaignDependencies> {
	const membersOf = await CampaignRepository.listMembersOf(campaignIds);
	const members = [...membersOf.values()].flat();
	const submissionIds = unique(members.map((member) => member.submissionId));
	const [submissions, owned, artifacts] = await Promise.all([
		SubmissionsEntity.getMany(submissionIds),
		AbuseRepository.listReportsForSubmission(submissionIds),
		ArtifactsEntity.listForSubmission(submissionIds),
	]);
	const reportIds = unique([...owned.map((report) => report.id), ...members.map((member) => member.reportId)]);
	const [routes, targets, runs] = await Promise.all([
		AbuseRepository.listRoutes(reportIds),
		AbuseRepository.listTargets(reportIds),
		AbuseRepository.listProviderRunsForReport(reportIds),
	]);
	// In slices, yielding between them: reading every report's correspondence at once held the server for a second.
	const siteReports = [];
	const siteReportIds = unique(members.map((member) => member.reportId));
	for (let start = 0; start < siteReportIds.length; start += REPORT_SLICE) {
		siteReports.push(...await getReportsByIds(siteReportIds.slice(start, start + REPORT_SLICE)));
		await yieldToRequests();
	}
	const submissionsById = new Map(submissions.map((submission) => [submission.id, submission]));
	const by = <T, K>(rows: readonly T[], key: (row: T) => K) => {
		const groups = Map.groupBy(rows, key);
		return async (id: K) => groups.get(id) ?? [];
	};
	const siteReport = by((await withRotations(siteReports)).reports, (report) => report.id);
	return {
		listMembers: async (campaignId) => membersOf.get(campaignId) ?? [],
		loadSubmission: async (submissionId) => submissionsById.get(submissionId),
		listReports: by(owned, (report) => report.submissionId),
		listArtifacts: by(artifacts, (artifact) => artifact.submissionId),
		listRoutes: by(routes, (route) => route.reportId),
		listTargets: by(targets, (target) => target.reportId),
		listRuns: by(runs, (run) => run.reportId),
		// The dossier's correspondence (mail and its raw files) is the authorities'; the public view never shows it.
		listMail: async () => [],
		listEvents: async () => [],
		listReportArtifacts: async () => [],
		loadSiteReports: siteReport,
	};
}

/** Render the whole feed from the stored campaigns. Merged campaigns get a closed event naming where their sites went; a campaign without a public page gets nothing. */
export async function buildPublicFeed(): Promise<PublicFeed> {
	const campaigns = await CampaignRepository.listAllCampaigns();
	const byId = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
	const current = campaigns.filter((campaign) => campaign.mergedInto === null).map((campaign) => campaign.id);
	const dependencies = await batchedDependencies(current);
	const sources = new Map<bigint, PublicCampaignSource>();
	for (const campaignId of current) {
		const source = await loadPublicCampaign(campaignId, dependencies);
		if (source) sources.set(campaignId, source);
		await yieldToRequests();
	}

	const manifest: Record<string, MispManifestEntry> = {};
	const events = new Map<string, CachedDocument>();
	const addEvent = (event: MispEvent, changedAt: Date) => {
		const document = cachedDocument(mispEventDocument(event), JSON_TYPE, changedAt);
		events.set(event.uuid, document);
		manifest[event.uuid] = mispManifestEntry(event, sha256Hex(document.body));
	};
	for (const campaign of campaigns) {
		const live = sources.get(campaign.id);
		if (live) {
			addEvent(campaignMispEvent(live), live.changedAt);
			continue;
		}
		const survivor = campaign.mergedInto === null ? undefined : survivorOf(campaign, byId);
		const target = survivor && sources.get(survivor.id);
		if (target) addEvent(mergedMispEvent(campaign, target.view), campaign.updatedAt);
	}

	const listed = [...sources.values()];
	// Every campaign's own change counts, those without a page too: a campaign a retraction emptied leaves the feed then.
	const campaignChanges = campaigns.map((campaign) => campaign.updatedAt);
	const changes = [...campaignChanges, ...[...events.values()].flatMap((document) => (document.lastModified ? [document.lastModified] : []))];
	const siteChanges = listed.flatMap(({ view }) => view.sites.flatMap((site) => [
		...(site.latestCheck ? [new Date(site.latestCheck.checkedAt)] : []),
		...site.reports.flatMap((report) => (report.at ? [new Date(report.at)] : [])),
	]));
	return {
		manifest: cachedDocument(JSON.stringify(manifest), JSON_TYPE, latest(changes)),
		events,
		csv: cachedDocument(phishingCsv(listed), CSV_TYPE, latest([...changes, ...siteChanges])),
	};
}

/**
 * The document as served after `previous`: changed content never claims a
 * Last-Modified at or before the one served before it, so a client holding
 * the older copy never keeps it on If-Modified-Since.
 */
function servedAfter(previous: CachedDocument | undefined, next: CachedDocument, renderedAt: Date): CachedDocument {
	if (!previous?.lastModified || previous.etag === next.etag) return next;
	if (next.lastModified && next.lastModified.getTime() >= previous.lastModified.getTime() + 1000) return next;
	return { ...next, lastModified: new Date(Math.max(renderedAt.getTime(), previous.lastModified.getTime() + 1000)) };
}

function feedServedAfter(previous: PublicFeed | undefined, next: PublicFeed, renderedAt: Date): PublicFeed {
	return {
		manifest: servedAfter(previous?.manifest, next.manifest, renderedAt),
		csv: servedAfter(previous?.csv, next.csv, renderedAt),
		events: new Map([...next.events].map(([uuid, document]) => [uuid, servedAfter(previous?.events.get(uuid), document, renderedAt)])),
	};
}

/** `PUBLIC_FEEDS_ENABLED` (`envBool`): the feed routes answer 404 unless it is on. */
export function publicFeedsEnabled(environment: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return envBool("PUBLIC_FEEDS_ENABLED", false, environment);
}

/** A rendered feed is fresh this long: consumers poll hourly, and one render reads every campaign. */
const FEED_MAX_AGE_MS = 5 * 60_000;
let served: { at: number; feed: PublicFeed } | undefined;
/** The feed served last, kept past a withdrawal: what replaces it must not claim an older Last-Modified. */
let lastServed: PublicFeed | undefined;
let rendering: Promise<PublicFeed> | undefined;
/** Bumped by a withdrawal: a render that read the record before it is never served. */
let generation = 0;

function render(now: number): Promise<PublicFeed> {
	if (rendering) return rendering;
	const started = generation;
	const pending = buildPublicFeed().then((feed) => {
		const next = feedServedAfter(lastServed, feed, new Date(now));
		if (started === generation) {
			served = { at: now, feed: next };
			lastServed = next;
		}
		return next;
	}).finally(() => {
		if (rendering === pending) rendering = undefined;
	});
	rendering = pending;
	return pending;
}

/**
 * The feed as last rendered, stale-while-revalidate: once older than
 * FEED_MAX_AGE_MS it is served while one render replaces it in the
 * background. Only the first request, and the first after a withdrawal,
 * waits for a render; concurrent requests share it, and a failed render is not kept.
 */
export async function currentPublicFeed(now = Date.now()): Promise<PublicFeed> {
	if (!served) return render(now);
	if (now - served.at >= FEED_MAX_AGE_MS) render(now).catch((error: unknown) => console.error("Public feed render failed", error));
	return served.feed;
}

/** Drop the rendered feed: what a withdrawal took out of the record is never served again. */
function discardPublicFeed() {
	generation += 1;
	served = undefined;
	rendering = undefined;
}
onPublicWithdrawal(discardPublicFeed);

export function resetPublicFeedForTesting() {
	discardPublicFeed();
	lastServed = undefined;
}

const notFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });

/** Serve one document of the feed with ETag and Last-Modified validators, or 404 while the feed is disabled or the document does not exist. */
export async function servePublicFeed(request: Request, pick: (feed: PublicFeed) => CachedDocument | undefined): Promise<Response> {
	if (!publicFeedsEnabled()) return notFound();
	const document = pick(await currentPublicFeed());
	return document ? conditionalResponse(request, document, `public, max-age=${FEED_MAX_AGE_MS / 1000}`) : notFound();
}
