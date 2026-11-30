import { z } from "zod";

import { sendEscalationStepNow, skipEscalationStep } from "@/lib/abuse/escalation/manual";
import { upcomingStepId } from "@/lib/abuse/escalation/step_groups";
import { isId, operatorBatch, operatorHandler } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
	action: z.enum(["send_now", "skip"]),
	steps: z.array(z.object({
		targetId: z.string().refine(isId),
		/** The step's key on the target's ladder: `route:<id>:<level>` or `site:<level>`. */
		step: z.string().regex(/^(?:route:\d{1,20}:[1-5]|site:[1-5])$/),
	})).min(1).max(500),
});

/** Take planned escalation steps now, or skip them: one step, or a group of them; each item is taken or refused on its own (`operatorBatch`). */
export async function POST(request: Request) {
	return operatorHandler(request, async () => {
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (!body.success) return Response.json({ error: "Invalid request." }, { status: 400 });
		const act = body.data.action === "send_now" ? sendEscalationStepNow : skipEscalationStep;
		return operatorBatch(body.data.steps, (item) => upcomingStepId({ targetId: item.targetId, key: item.step }), (item) => act(BigInt(item.targetId), item.step));
	});
}
