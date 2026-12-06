import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { isOperatorRequest, operatorChallenge } from "./lib/http/operator_auth";

/** Gate `/operator/*` (HTML redirect to `/login`) and `/api/operator/*` (401 JSON); each handler checks auth again. */
export function proxy(request: NextRequest) {
	if (isOperatorRequest(request)) return NextResponse.next();
	if (request.nextUrl.pathname.startsWith("/api/")) return operatorChallenge();
	const loginUrl = request.nextUrl.clone();
	loginUrl.pathname = "/login";
	const nextPath = `${request.nextUrl.pathname}${request.nextUrl.search}`;
	loginUrl.search = nextPath && nextPath !== "/operator" ? `?next=${encodeURIComponent(nextPath)}` : "";
	return NextResponse.redirect(loginUrl);
}

export const config = {
	matcher: ["/operator/:path*", "/api/operator/:path*"],
};
