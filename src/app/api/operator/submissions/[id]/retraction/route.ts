import { z } from "zod";

import { retractSubmission } from "@/lib/abuse/retraction/retract";
import { operatorHandler, parseId } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The reason's length is checked once, by the retraction itself (MAX_RETRACTION_REASON), whatever calls it.
const bodySchema = z.object({ reason: z.string(), dryRun: z.boolean().optional() });

/**
 * Retract a case as a false positive (`retractSubmission`): its verdict,
 * reports, campaigns and every provider its report reached. `dryRun` says
 * what it would do and sends nothing. Running it again retries what failed.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const submissionId = parseId((await params).id);
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (submissionId === undefined || !body.success) return Response.json({ error: "Invalid request: send { reason, dryRun? }." }, { status: 400 });
		return Response.json(await retractSubmission({ submissionId, reason: body.data.reason, dryRun: body.data.dryRun === true }));
	});
}
