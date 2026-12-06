import { servePublicFeed } from "@/lib/campaign/feed";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The MISP feed's index: every campaign event by UUID, as MISP's "Add feed" (format MISP) fetches it. */
export function GET(request: Request) {
	return servePublicFeed(request, (feed) => feed.manifest);
}
