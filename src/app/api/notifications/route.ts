import { z } from "zod";

import { isId } from "@/lib/db/ids";
import { getClientIp } from "@/lib/http/reporter_metadata";
import { LOCALES } from "@/lib/i18n/locale";
import { readResponseBody } from "@/lib/network/bounded_fetch";
import { notificationSender } from "@/lib/notifications/config";
import { linkActions, tokenPattern } from "@/lib/notifications/links";
import { confirmCaseUpdates, requestCaseUpdates, unsubscribeCaseUpdates } from "@/lib/notifications/subscriptions";
import { SITE_URL } from "@/lib/seo/site";
import { parseJson } from "@/lib/util/values";

const command = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("request"),
		consent: z.literal(true),
		submissionId: z.string().refine(isId).transform(BigInt),
		email: z.string().regex(/^[^\r\n\0]+$/).trim().max(254).toLowerCase().pipe(z.email()).refine((value) => value.indexOf("@") <= 64),
		locale: z.enum(LOCALES).default("en"),
	}),
	z.strictObject({ action: z.enum(linkActions), token: z.string().regex(tokenPattern) }),
]);

function reply(status: number) {
	return Response.json(status === 410 ? { ok: false, error: "expired" } : { ok: status < 400 }, {
		status, headers: { "cache-control": "private, no-store" },
	});
}

function safeOrigin(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		const { origin } = new URL(url);
		return origin === "null" ? undefined : origin;
	} catch {
		return undefined;
	}
}

export async function POST(request: Request) {
	const origin = request.headers.get("origin");
	const allowedSiteOrigin = safeOrigin(process.env.NEXT_PUBLIC_SITE_URL || SITE_URL);
	if (request.headers.get("sec-fetch-site") === "cross-site"
		|| (origin && origin !== safeOrigin(request.url) && origin !== allowedSiteOrigin)) return reply(403);
	if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return reply(415);
	const bytes = await readResponseBody(new Response(request.body, { headers: request.headers }), 2_048).catch(() => undefined);
	if (!bytes) return reply(413);
	const parsed = command.safeParse(parseJson(bytes.toString("utf8")));
	if (!parsed.success) return reply(400);
	const data = parsed.data;
	try {
		if (data.action === "request") {
			if (!notificationSender()) return reply(503);
			await requestCaseUpdates({ ...data, source: getClientIp(request) ?? "unknown" });
			// A duplicate, unknown case or exhausted budget has exactly the same response.
			return reply(202);
		}
		if (data.action === "confirm") return reply(await confirmCaseUpdates(data.token) ? 200 : 410);
		await unsubscribeCaseUpdates(data.token);
		return reply(200);
	} catch {
		// SQLite exceptions can include bound parameters.
		return reply(503);
	}
}
