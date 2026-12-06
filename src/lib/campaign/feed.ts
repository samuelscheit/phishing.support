import { cachedDocument, conditionalResponse, type CachedDocument } from "../http/conditional_response";
import { csv } from "../util/csv";
import { sha256Hex } from "../util/hash";
import { campaignMispEvent, mergedMispEvent, mispManifestEntry, type MispEvent, type MispManifestEntry } from "./misp";
import { loadPublicCampaign, type PublicCampaignDependencies, type PublicCampaignSource } from "./public_view";
import { CampaignRepository } from "./repository";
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

/** Render the whole feed from the stored campaigns. Merged campaigns get a closed event naming where their sites went; a campaign without a public page gets nothing. */
export async function buildPublicFeed(dependencies: PublicCampaignDependencies = {}): Promise<PublicFeed> {
	const campaigns = await CampaignRepository.listAllCampaigns();
	const byId = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
	const sources = new Map<bigint, PublicCampaignSource>();
	for (const campaign of campaigns) {
		if (campaign.mergedInto !== null) continue;
		const source = await loadPublicCampaign(campaign.id, dependencies);
		if (source) sources.set(campaign.id, source);
	}

	const manifest: Record<string, MispManifestEntry> = {};
	const events = new Map<string, CachedDocument>();
	const addEvent = (event: MispEvent, changedAt: Date) => {
		const document = cachedDocument(JSON.stringify({ Event: event }), JSON_TYPE, changedAt);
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
	const changes = [...events.values()].flatMap((document) => (document.lastModified ? [document.lastModified] : []));
	const siteChanges = listed.flatMap(({ view }) => view.sites.flatMap((site) => [
		...(site.latestCheck ? [new Date(site.latestCheck.checkedAt)] : []),
		...site.reports.flatMap((report) => (report.at ? [new Date(report.at)] : [])),
	]));
	return {
		manifest: cachedDocument(JSON.stringify(manifest), JSON_TYPE, latest(changes)),
		events,
		csv: cachedDocument(phishingCsv(listed), CSV_TYPE, latest([...listed.map((source) => source.changedAt), ...siteChanges])),
	};
}

/** `PUBLIC_FEEDS_ENABLED`: the feed routes answer 404 while it is unset, empty, `0` or `false`. */
export function publicFeedsEnabled(environment: Readonly<Record<string, string | undefined>> = process.env): boolean {
	const value = environment.PUBLIC_FEEDS_ENABLED?.trim().toLowerCase();
	return Boolean(value) && value !== "0" && value !== "false";
}

/** A rendered feed is reused this long: consumers poll hourly, and one render reads every campaign. */
const FEED_MAX_AGE_MS = 5 * 60_000;
let rendered: { at: number; feed: Promise<PublicFeed> } | undefined;

/** The feed rendered at most FEED_MAX_AGE_MS ago; concurrent requests share one render, and a failed render is not kept. */
export function currentPublicFeed(now = Date.now()): Promise<PublicFeed> {
	if (rendered && now - rendered.at < FEED_MAX_AGE_MS) return rendered.feed;
	const feed = buildPublicFeed();
	const entry = { at: now, feed };
	rendered = entry;
	feed.catch(() => {
		if (rendered === entry) rendered = undefined;
	});
	return feed;
}

export function resetPublicFeedForTesting() {
	rendered = undefined;
}

const notFound = () => new Response("Not found", { status: 404 });

/** Serve one document of the feed with ETag and Last-Modified validators, or 404 while the feed is disabled or the document does not exist. */
export async function servePublicFeed(request: Request, pick: (feed: PublicFeed) => CachedDocument | undefined): Promise<Response> {
	if (!publicFeedsEnabled()) return notFound();
	const document = pick(await currentPublicFeed());
	return document ? conditionalResponse(request, document, `public, max-age=${FEED_MAX_AGE_MS / 1000}`) : notFound();
}
