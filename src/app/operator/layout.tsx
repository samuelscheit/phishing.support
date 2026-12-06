import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { isOperatorAuthorization, isOperatorSessionToken, OPERATOR_SESSION_COOKIE } from "@/lib/http/operator_auth";
import { OperatorNav } from "./OperatorNav";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	title: "Operator",
	robots: { index: false, follow: false },
};

/** Every operator page checks the login itself; the proxy redirects first. */
export default async function OperatorLayout({ children }: { children: React.ReactNode }) {
	const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
	const authenticated = isOperatorSessionToken(cookieStore.get(OPERATOR_SESSION_COOKIE)?.value)
		|| isOperatorAuthorization(headerStore.get("authorization"));
	if (!authenticated) redirect("/login");
	return (
		<div className="min-h-screen overflow-x-clip bg-muted/30">
			<OperatorNav />
			<main className="mx-auto w-full max-w-6xl min-w-0 px-4 py-6 sm:py-8">{children}</main>
		</div>
	);
}
