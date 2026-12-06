import { z } from "zod";

import { operatorHandler } from "@/lib/http/operator_handler";
import { lookupMjpRecipient, searchMjpRecipients } from "@/lib/referral/mjp/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("search"),
		surname: z.string().max(120).optional(),
		firstName: z.string().max(120).optional(),
		organization: z.string().max(160).optional(),
		city: z.string().max(120).optional(),
		postalCode: z.string().max(20).optional(),
		federalState: z.string().max(60).optional(),
		safeId: z.string().max(160).optional(),
	}),
	z.object({
		action: z.literal("lookup"),
		safeId: z.string().min(1).max(160),
	}),
]);

export async function POST(request: Request) {
	return operatorHandler(request, async () => {
		const parsed = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (!parsed.success) return Response.json({ error: "Ungültige Suchparameter." }, { status: 400 });
		const data = parsed.data;
		if (data.action === "lookup") {
			const result = await lookupMjpRecipient(data.safeId);
			return Response.json(result, { headers: { "cache-control": "private, no-store" } });
		}
		const { action: _action, ...query } = data;
		const hasAny = Object.values(query).some((value) => typeof value === "string" && value.trim().length > 0);
		if (!hasAny) return Response.json({ error: "Bitte mindestens ein Suchfeld angeben." }, { status: 400 });
		const result = await searchMjpRecipients(query);
		return Response.json(result, { headers: { "cache-control": "private, no-store" } });
	});
}
