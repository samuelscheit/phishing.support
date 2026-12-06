import { z } from "zod";

import { operatorHandler, parseId } from "@/lib/http/operator_handler";
import { draftCertBundMail } from "@/lib/sharing/certbund";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ recipient: z.literal("certbund") });

/** Draft the campaign's next sharing mail: the first one or a supplement. Nothing is sent until it is approved. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const campaignId = parseId((await params).id);
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (campaignId === undefined || !body.success) return Response.json({ error: "Invalid request." }, { status: 400 });
		const route = await draftCertBundMail(campaignId);
		return Response.json({ routeIds: [route.id.toString()] }, { status: 201 });
	});
}
