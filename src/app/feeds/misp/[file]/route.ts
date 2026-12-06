import { servePublicFeed } from "@/lib/campaign/feed";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EVENT_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;

/** One campaign's MISP event, `<event uuid>.json`, as the manifest lists it. */
export async function GET(request: Request, { params }: { params: Promise<{ file: string }> }) {
	const uuid = EVENT_FILE.exec((await params).file)?.[1];
	return servePublicFeed(request, (feed) => (uuid ? feed.events.get(uuid) : undefined));
}
