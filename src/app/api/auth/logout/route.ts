import { operatorClearSessionCookieHeader } from "@/lib/http/operator_auth";

function isSecureRequest(request: Request): boolean {
	const proto = request.headers.get("x-forwarded-proto");
	if (proto) return proto.split(",")[0]?.trim() === "https";
	return request.url.startsWith("https://") || process.env.NODE_ENV === "production";
}

export async function POST(request: Request): Promise<Response> {
	return Response.json(
		{ ok: true },
		{
			status: 200,
			headers: {
				"Set-Cookie": operatorClearSessionCookieHeader(isSecureRequest(request)),
				"Cache-Control": "no-store",
			},
		},
	);
}
