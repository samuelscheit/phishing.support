import { z } from "zod";

import { resolveEscalationStep } from "@/lib/abuse/escalation/manual";
import { isId, operatorBatch, operatorHandler } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
	resolution: z.enum(["filed", "dismissed"]),
	eventIds: z.array(z.string().refine(isId)).min(1).max(500),
	campaignId: z.string().refine(isId).optional(),
}).refine(({ eventIds, campaignId }) => eventIds.length === 1 || campaignId !== undefined);

/** Settle escalation steps only a person can take: the ICANN complaint was filed, or the steps are dismissed; each on its own (`operatorBatch`). */
export async function POST(request: Request) {
	return operatorHandler(request, async () => {
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (!body.success) return Response.json({ error: "Invalid request." }, { status: 400 });
		return operatorBatch(body.data.eventIds, (eventId) => eventId, (eventId) => resolveEscalationStep(BigInt(eventId), body.data.resolution, body.data.campaignId));
	});
}
