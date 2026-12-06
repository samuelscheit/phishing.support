import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { isOperatorAuthorization, isOperatorSessionToken, OPERATOR_SESSION_COOKIE, safeOperatorRedirect } from "@/lib/http/operator_auth";
import { LoginForm } from "./LoginForm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	title: "Operator Login",
	robots: { index: false, follow: false },
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
	const [params, cookieStore, headerStore] = await Promise.all([searchParams, cookies(), headers()]);
	const rawNext = typeof params.next === "string" ? params.next : undefined;
	const nextPath = safeOperatorRedirect(rawNext);

	const authenticated = isOperatorSessionToken(cookieStore.get(OPERATOR_SESSION_COOKIE)?.value)
		|| isOperatorAuthorization(headerStore.get("authorization"));
	if (authenticated) redirect(nextPath);

	return (
		<div className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-12">
			<LoginForm nextPath={nextPath} />
		</div>
	);
}
