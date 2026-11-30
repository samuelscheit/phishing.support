import { ShieldAlert } from "lucide-react";

import { BrandAddressCompare } from "@/components/case_page/BrandAddressCompare";
import { TakedownProgressCard } from "@/components/case_page/TakedownProgressCard";
import type { PublicCampaign, PublicCampaignSite, SiteTakedown } from "@/lib/campaign/public_view";
import type { Locale } from "@/lib/i18n/locale";
import { COPY, type Basis } from "./copy";
import { TAKEDOWN_STYLE, takedownCounts } from "./site_facts";
import type { Finding } from "./visitor";

const LABEL = "text-[11px] font-medium uppercase tracking-wide text-muted-foreground";

/**
 * The campaign's verdict, as the case page's verdict panel: what the sites
 * are, whom they pose as, the real address against the picked fake one,
 * what they ask for, and the page's own words as evidence.
 */
export function VerdictCard({ campaign, finding, basis, shown, locale }: { campaign: PublicCampaign; finding: Finding; basis: Basis; shown: PublicCampaignSite; locale: Locale }) {
	const copy = COPY[locale];
	const { brand, kinds } = campaign.visitor;
	const n = campaign.sites.length;
	// The picked site's words, or any site's when it has none.
	const quoted = shown.verdict?.quote ? shown : campaign.sites.find((site) => site.verdict?.quote);
	return (
		<section className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
			<p className="flex items-center gap-2 text-sm font-semibold text-destructive"><ShieldAlert className="size-4 shrink-0" />{copy.verdictTitle(finding, basis)}</p>
			{brand && <p className="mt-2 text-sm">{copy.impersonates} <span className="font-medium">{brand.name}</span><span className="text-muted-foreground"> · {copy.officialSite} {brand.domain}</span></p>}
			<p className="mt-1 text-pretty text-sm text-muted-foreground">{copy.lede(n, brand?.name, basis)}</p>
			{brand && (
				<BrandAddressCompare
					heading={copy.tellApart}
					realLabel={copy.real}
					fakeLabel={copy.fake}
					realUrl={brand.signInHost ? `https://${brand.signInHost}/` : brand.officialUrl}
					fakeUrl={shown.url}
					rule={brand.signInHost ? copy.ruleSignIn(brand.name, brand.signInHost) : copy.ruleGeneric(brand.name, brand.domain)}
				/>
			)}
			{kinds.length > 0 && (
				<>
					<p className={`${LABEL} mt-3`}>{copy.asksFor}</p>
					<ul className="mt-1 flex flex-wrap gap-1.5 text-xs">{kinds.map((kind) => <li key={kind} className="rounded-md border bg-background px-2 py-0.5">{copy.kind[kind]}</li>)}</ul>
				</>
			)}
			{quoted?.verdict?.quote && (
				<>
					<p className={`${LABEL} mt-3`}>{copy.evidence} <span className="normal-case tracking-normal">· {copy.quoteFrom(quoted.host)}</span></p>
					<blockquote className="mt-1 border-l-2 pl-2 text-xs text-muted-foreground">“{quoted.verdict.quote}”</blockquote>
				</>
			)}
		</section>
	);
}

/** How far the takedown got, site by site: taken down, blocklisted but up, reported, not reported; and the way to every report. */
export function TakedownCard({ sites, locale, onShowReports }: { sites: PublicCampaignSite[]; locale: Locale; onShowReports: () => void }) {
	const copy = COPY[locale];
	const n = sites.length;
	const parts = takedownCounts(sites);
	const count = (state: SiteTakedown) => parts.find((part) => part.state === state)?.count ?? 0;
	const reports = sites.reduce((total, site) => total + site.reports.length, 0);
	return (
		<TakedownProgressCard
			title={copy.takedown}
			subtitle={copy.takedownSub(count("taken_down"), n, n - count("none"))}
			reportsLabel={reports > 0 ? copy.reportsLink(reports) : undefined}
			onShowReports={reports > 0 ? onShowReports : undefined}
			segments={parts.map((part) => ({
				key: part.state,
				count: part.count,
				label: copy.takedownState[part.state],
				dotClassName: TAKEDOWN_STYLE[part.state].dot,
			}))}
		/>
	);
}
