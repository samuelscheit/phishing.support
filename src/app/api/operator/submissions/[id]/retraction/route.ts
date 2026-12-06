import { z } from "zod";

import { retractSubmission } from "@/lib/abuse/retraction/retract";
import { operatorHandler, parseId } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The reason's length is checked once, by the retraction itself (MAX_RETRACTION_REASON), whatever calls it.
const bodySchema = z.object({ reason: z.string(), dryRun: z.boolean().optional(), sites: z.array(z.string()).max(20).optional(), block: z.array(z.string()).max(20).optional(), notLegitimate: z.boolean().optional() });

/**
 * Retract a case as a false positive (`retractSubmission`): its verdict,
 * reports, campaigns and every provider its report reached, or with `sites`
 * only what it reported about those site groups, blocking those `block`
 * names; with `notLegitimate` nothing is blocked and the notices vouch for
 * no one. `dryRun` says what it would do and sends nothing. Running it again
 * retries what failed.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const submissionId = parseId((await params).id);
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (submissionId === undefined || !body.success) return Response.json({ error: "Invalid request: send { reason, dryRun?, sites?, block?, notLegitimate? }." }, { status: 400 });
		const { reason, dryRun, sites, block, notLegitimate } = body.data;
		return Response.json(await retractSubmission({ submissionId, reason, dryRun: dryRun === true, ...(sites?.length ? { sites } : {}), ...(block?.length ? { block } : {}), ...(notLegitimate ? { notLegitimate } : {}) }));
	});
}
