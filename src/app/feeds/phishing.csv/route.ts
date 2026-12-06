import { servePublicFeed } from "@/lib/campaign/feed";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Every confirmed site of every campaign, one CSV row each: url, first_seen, last_seen, state, campaign_url, brand. */
export function GET(request: Request) {
	return servePublicFeed(request, (feed) => feed.csv);
}
