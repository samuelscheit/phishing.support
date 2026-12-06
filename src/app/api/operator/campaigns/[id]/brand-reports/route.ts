import { z } from "zod";

import { markBrandFormFiled } from "@/lib/brand_report/overview";
import { sendBrandReportNow } from "@/lib/brand_report/service";
import { operatorHandler, parseId } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("send"), brandId: z.string().min(1).max(63) }),
	z.object({ action: z.literal("form_filed"), brandId: z.string().min(1).max(63) }),
]);

/**
 * The operator's actions on a campaign's brand owners: send a brand its
 * report or supplement now, without waiting for the week, or record that a
 * form-only brand's form was filed for the campaign's open sites.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const campaignId = parseId((await params).id);
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (campaignId === undefined || !body.success) return Response.json({ error: "Invalid request." }, { status: 400 });
		if (body.data.action === "send") {
			const route = await sendBrandReportNow(campaignId, body.data.brandId);
			return Response.json({ routeId: route.id.toString() }, { status: 201 });
		}
		return Response.json({ filed: await markBrandFormFiled(campaignId, body.data.brandId) }, { status: 201 });
	});
}
