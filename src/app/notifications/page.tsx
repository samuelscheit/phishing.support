import type { Metadata } from "next";
import Link from "next/link";
import { Mail } from "lucide-react";

import { requestLocale } from "@/lib/i18n/server";
import { SITE_NAME } from "@/lib/seo/site";
import { NotificationAction } from "./NotificationAction";

export const metadata: Metadata = {
	title: "Email updates",
	robots: { index: false, follow: false },
	referrer: "no-referrer",
};

export default async function NotificationsPage({ searchParams }: { searchParams: Promise<{ lang?: string | string[] }> }) {
	const locale = await requestLocale((await searchParams).lang);
	return (
		<main lang={locale} className="mx-auto max-w-lg space-y-6 px-5 py-12 sm:py-20">
			<Link href="/" className="text-sm font-medium text-primary underline-offset-4 hover:underline">{SITE_NAME}</Link>
			<section className="space-y-4 rounded-lg border bg-card p-5 sm:p-6">
				<h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
					<Mail aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
					{locale === "de" ? "E-Mails zu deinem Fall" : "Case email updates"}
				</h1>
				<NotificationAction locale={locale} />
				<noscript>{locale === "de" ? "Aktiviere JavaScript, um den Link zu verwenden." : "Enable JavaScript to use this private link."}</noscript>
			</section>
		</main>
	);
}
