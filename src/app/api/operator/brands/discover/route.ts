import { z } from "zod";

import { searchBrandAgain } from "@/lib/brand_report/discovery";
import { operatorHandler } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ domain: z.string().trim().toLowerCase().min(3).max(253) });

/** Have discovery search a brand again now, instead of when its retry falls due. */
export async function POST(request: Request) {
	return operatorHandler(request, async () => {
		const body = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (!body.success) return Response.json({ error: "Invalid request." }, { status: 400 });
		await searchBrandAgain(body.data.domain);
		return Response.json({ domain: body.data.domain }, { status: 202 });
	});
}
