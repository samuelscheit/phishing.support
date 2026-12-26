import { z } from "zod";

import { decideOwnership } from "@/lib/abuse/approval/ownership";
import { operatorHandler, parseId } from "@/lib/http/operator_handler";

const decision = z.strictObject({
	decision: z.enum(["report", "dismiss"]),
	reason: z.string().trim().min(1).max(2_000),
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const id = parseId((await params).id);
		const body = decision.safeParse(await request.json().catch(() => undefined));
		if (id === undefined || !body.success) return Response.json({ error: "Select a decision and give a reason of 1 to 2,000 characters." }, { status: 400 });
		await decideOwnership(id, body.data.decision, body.data.reason);
		return Response.json({ ok: true, outcome: body.data.decision === "report" ? "queued" : "dismissed" });
	});
}
