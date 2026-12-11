import { addManualRedirectorWatch, listRedirectorWatches } from "@/lib/abuse/origin/redirector_watch";
import { operatorHandler } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	return operatorHandler(request, async () => {
		const watches = await listRedirectorWatches();
		return Response.json({ watches }, { headers: { "cache-control": "private, no-store" } });
	});
}

export async function POST(request: Request) {
	return operatorHandler(request, async () => {
		const body = (await request.json().catch(() => ({}))) as {
			url?: unknown;
			note?: unknown;
			intervalHours?: unknown;
			doorway?: unknown;
		};
		if (typeof body.url !== "string" || !body.url.trim()) {
			return Response.json({ error: "Enter a valid public http(s) URL to watch." }, { status: 400 });
		}
		const intervalHours = typeof body.intervalHours === "number" && Number.isFinite(body.intervalHours)
			? body.intervalHours
			: undefined;
		try {
			const added = await addManualRedirectorWatch({
				url: body.url,
				note: typeof body.note === "string" ? body.note : undefined,
				intervalHours,
				doorway: body.doorway === true,
			});
			const watches = await listRedirectorWatches();
			return Response.json({ ...added, watches }, { status: added.created ? 201 : 200 });
		} catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : "Could not add watch." }, { status: 400 });
		}
	});
}
