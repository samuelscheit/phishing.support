import { z } from "zod";

import { createOperatorSessionToken, operatorSessionCookieHeader, safeOperatorRedirect, verifyOperatorPassword } from "@/lib/http/operator_auth";

const loginSchema = z.object({
	password: z.string().min(1).max(512),
	next: z.string().optional(),
});

const WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 15;
const attemptsByIp = new Map<string, number[]>();

function clientIp(request: Request): string {
	return request.headers.get("cf-connecting-ip")
		?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
		?? "unknown";
}

function isRateLimited(ip: string, now: number): boolean {
	const cutoff = now - WINDOW_MS;
	const recent = (attemptsByIp.get(ip) ?? []).filter((ts) => ts > cutoff);
	if (recent.length >= MAX_ATTEMPTS) {
		attemptsByIp.set(ip, recent);
		return true;
	}
	recent.push(now);
	attemptsByIp.set(ip, recent);
	return false;
}

function isSecureRequest(request: Request): boolean {
	const proto = request.headers.get("x-forwarded-proto");
	if (proto) return proto.split(",")[0]?.trim() === "https";
	return request.url.startsWith("https://") || process.env.NODE_ENV === "production";
}

export async function POST(request: Request): Promise<Response> {
	const now = Date.now();
	const ip = clientIp(request);
	if (isRateLimited(ip, now)) {
		return Response.json(
			{ error: "Too many login attempts. Please wait a few minutes." },
			{ status: 429, headers: { "Cache-Control": "no-store" } },
		);
	}

	const parsed = loginSchema.safeParse(await request.json().catch(() => undefined));
	if (!parsed.success) {
		return Response.json(
			{ error: "Please enter the operator password." },
			{ status: 400, headers: { "Cache-Control": "no-store" } },
		);
	}

	if (!verifyOperatorPassword(parsed.data.password)) {
		return Response.json(
			{ error: "Invalid password." },
			{ status: 401, headers: { "Cache-Control": "no-store" } },
		);
	}

	const token = createOperatorSessionToken(process.env, now);
	if (!token) {
		return Response.json(
			{ error: "Operator login is not configured." },
			{ status: 503, headers: { "Cache-Control": "no-store" } },
		);
	}

	attemptsByIp.delete(ip);
	return Response.json(
		{ ok: true, redirectTo: safeOperatorRedirect(parsed.data.next) },
		{
			status: 200,
			headers: {
				"Set-Cookie": operatorSessionCookieHeader(token, isSecureRequest(request)),
				"Cache-Control": "no-store",
			},
		},
	);
}
