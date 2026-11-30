import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { COPY as CAMPAIGN_COPY } from "@/app/campaigns/[id]/copy";
import { AlertBanner } from "@/components/case_page/AlertBanner";
import type { Locale } from "@/lib/i18n/locale";
import type { SubmissionDetail } from "@/lib/submissions/details";

/**
 * The way from a case to a campaign one of its sites belongs to, whose page
 * tells a visitor what to do and lists the group's other sites; `#host`
 * makes that page name the case's site.
 */
export function CampaignLink({ campaign, locale }: { campaign: SubmissionDetail["campaigns"][number]; locale: Locale }) {
	const copy = CAMPAIGN_COPY[locale];
	return (
		<AlertBanner
			tone="soft"
			lang={locale}
			title={copy.caseCard(campaign.siteCount)}
			action={
				<Link href={`/campaigns/${campaign.id}?lang=${locale}#${campaign.host}`} className="inline-flex shrink-0 items-center gap-2 rounded-xl border bg-background px-4 py-2 text-sm font-medium shadow-sm transition-colors hover:bg-accent">
					{copy.caseCardButton(campaign.siteCount)}<ArrowRight className="size-4" />
				</Link>
			}
		/>
	);
}
