import { z } from "zod";

import { operatorHandler } from "@/lib/http/operator_handler";
import { MjpRepository } from "@/lib/referral/mjp/repository";
import {
	connectMjpSession,
	disconnectMjpSession,
	dispatchQueuedMjpSubmissions,
	keepAliveMjpSession,
	syncMjpMessages,
} from "@/lib/referral/mjp/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const postSchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("connect"),
		raw: z.string().max(32_000).optional(),
		jsessionId: z.string().max(512).optional(),
		xsrfToken: z.string().max(512).optional(),
	}),
	z.object({ action: z.literal("disconnect") }),
	z.object({ action: z.literal("keep_alive") }),
	z.object({ action: z.literal("sync") }),
]);

/** Returns sanitized MJP session state; never returns raw cookies. */
export async function GET(request: Request) {
	return operatorHandler(request, async () => {
		const session = await MjpRepository.getSessionPublic();
		return Response.json({ session }, { headers: { "cache-control": "private, no-store" } });
	});
}

export async function POST(request: Request) {
	return operatorHandler(request, async () => {
		const parsed = postSchema.safeParse(await request.json().catch(() => undefined));
		if (!parsed.success) return Response.json({ error: "Ungültige Anfrage." }, { status: 400 });
		const data = parsed.data;
		if (data.action === "connect") {
			const result = await connectMjpSession({
				raw: data.raw,
				jsessionId: data.jsessionId,
				xsrfToken: data.xsrfToken,
			});
			return Response.json(result, { headers: { "cache-control": "private, no-store" } });
		}
		if (data.action === "disconnect") {
			const session = await disconnectMjpSession();
			return Response.json({ session }, { headers: { "cache-control": "private, no-store" } });
		}
		if (data.action === "keep_alive") {
			const session = await keepAliveMjpSession();
			return Response.json({ session }, { headers: { "cache-control": "private, no-store" } });
		}
		const dispatched = await dispatchQueuedMjpSubmissions();
		const synced = await syncMjpMessages();
		return Response.json(
			{ ...synced, dispatchedSent: dispatched.sent, dispatchedFailed: dispatched.failed },
			{ headers: { "cache-control": "private, no-store" } },
		);
	});
}
