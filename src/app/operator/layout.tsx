import type { Metadata } from "next";
import Link from "next/link";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { isOperatorAuthorization, isOperatorSessionToken, OPERATOR_SESSION_COOKIE } from "@/lib/http/operator_auth";
import { LogoutButton } from "./LogoutButton";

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
		<div className="min-h-screen bg-muted/30">
			<header className="border-b bg-background">
				<nav className="mx-auto flex max-w-6xl items-center gap-4 overflow-x-auto whitespace-nowrap px-4 py-3 text-sm sm:gap-6">
					<Link href="/" className="font-semibold">Phishing Support</Link>
					<Link href="/operator/approvals" className="text-muted-foreground hover:text-foreground">Approvals</Link>
					<Link href="/operator/campaigns" className="text-muted-foreground hover:text-foreground">Campaigns</Link>
					<Link href="/operator/brands" className="text-muted-foreground hover:text-foreground">Brands</Link>
					<Link href="/operator/retries" className="text-muted-foreground hover:text-foreground">Retried cases</Link>
					<div className="ml-auto">
						<LogoutButton />
					</div>
				</nav>
			</header>
			<main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
		</div>
	);
}
