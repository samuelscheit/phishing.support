import { z } from "zod";

import { approveProviderAnswer, previewProviderAnswer, replyBody, reviewedRevision } from "@/lib/abuse/approval/answer";
import { recordProviderReview, verifyProviderReceipt } from "@/lib/abuse/approval/provider_tasks";
import { operatorHandler, parseId } from "@/lib/http/operator_handler";

export const runtime = "nodejs";

const key = z.string().min(1).max(128);
const activeMs = z.number().int().nonnegative().optional();
const action = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("lookup"), key }),
	z.strictObject({ action: z.literal("review"), key, activeMs, note: z.string().trim().min(1).max(2_000) }),
	z.strictObject({ action: z.literal("preview"), key, body: replyBody }),
	z.strictObject({ action: z.literal("approve_reply"), key, activeMs, body: replyBody, revision: reviewedRevision }),
]);

/** The client never supplies a recipient, provider, run or delivery status. */
export async function POST(request: Request, { params }: { params: Promise<{ routeId: string }> }) {
	return operatorHandler(request, async () => {
		const routeId = parseId((await params).routeId);
		const parsed = action.safeParse(await request.json().catch(() => undefined));
		if (routeId === undefined || !parsed.success) return Response.json({ error: "Invalid provider task." }, { status: 400 });
		const input = parsed.data;
		const ref = { routeId, key: input.key, activeMs: "activeMs" in input ? input.activeMs : undefined };
		switch (input.action) {
			case "preview": return Response.json(await previewProviderAnswer(ref, input.body));
			case "approve_reply": await approveProviderAnswer(ref, input.body, input.revision); break;
			case "lookup": await verifyProviderReceipt(ref); break;
			case "review": await recordProviderReview(ref, input.note); break;
		}
		return Response.json({ ok: true });
	});
}
