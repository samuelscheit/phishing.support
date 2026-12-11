import { listRedirectorWatches, removeRedirectorWatch, triggerRedirectorWatchNow } from "@/lib/abuse/origin/redirector_watch";
import { operatorHandler } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseJobId(raw: string): bigint | undefined {
	return /^\d+$/.test(raw) ? BigInt(raw) : undefined;
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const { id } = await context.params;
		const jobId = parseJobId(id);
		if (jobId === undefined) return Response.json({ error: "Invalid watch id." }, { status: 400 });
		try {
			const triggered = await triggerRedirectorWatchNow(jobId);
			const watches = await listRedirectorWatches();
			return Response.json({ ...triggered, watches });
		} catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : "Could not trigger watch." }, { status: 400 });
		}
	});
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const { id } = await context.params;
		const jobId = parseJobId(id);
		if (jobId === undefined) return Response.json({ error: "Invalid watch id." }, { status: 400 });
		const removed = await removeRedirectorWatch(jobId);
		if (!removed) return Response.json({ error: "Watch not found or currently running." }, { status: 404 });
		const watches = await listRedirectorWatches();
		return Response.json({ removed: true, watches });
	});
}
