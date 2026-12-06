import { z } from "zod";

import { queueRecentCampaignBrandReports } from "@/lib/brand_report/job";
import { setBrandOwnerEnabled } from "@/lib/brand_report/directory";
import { operatorHandler } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ enabled: z.boolean(), reason: z.string().trim().min(1).max(200).optional() });

/** Switch a brand directory entry on or off as the operator; switched on, the recent campaigns check their brands again. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const { id } = await params;
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (!body.success) return Response.json({ error: "Invalid request." }, { status: 400 });
		await setBrandOwnerEnabled(id, body.data.enabled, "operator", body.data.reason ?? (body.data.enabled ? "switched on by the operator" : "switched off by the operator"));
		if (body.data.enabled) await queueRecentCampaignBrandReports();
		return Response.json({ id }, { status: 200 });
	});
}
