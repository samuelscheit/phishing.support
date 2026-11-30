import { z } from "zod";

import { OperatorActionError } from "@/lib/abuse/approval/drafted_mail";
import { liftRetractedSiteGroup, listRetractedSiteGroups } from "@/lib/abuse/persistence/retraction";
import { operatorHandler } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Every site group blocked from being reported, with the retracted case and the reason. */
export async function GET(request: Request) {
	return operatorHandler(request, async () => Response.json((await listRetractedSiteGroups()).map((block) => ({
		siteGroup: block.siteGroup,
		submissionId: block.submissionId.toString(),
		reason: block.reason,
		createdAt: block.createdAt.toISOString(),
	}))));
}

const bodySchema = z.object({ lift: z.string().min(1) });

/** Lift a block: the site group may be reported again (its retracted case stays retracted). */
export async function POST(request: Request) {
	return operatorHandler(request, async () => {
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (!body.success) return Response.json({ error: "Invalid request: send { lift: \"<site group>\" }." }, { status: 400 });
		if (!(await liftRetractedSiteGroup(body.data.lift))) throw new OperatorActionError(`${body.data.lift} is not blocked.`);
		return Response.json({ lifted: body.data.lift });
	});
}
