"use client";

/**
 * The public page of one campaign, laid out as a case page: the header with
 * the verdict badge, the warning a visitor must see, then the sites in a
 * browser frame with the record in tabs, beside the verdict, the takedown
 * and what to do. On a phone the side column comes first. A `#host` link
 * names the visitor's site in the warning and opens it in the browser.
 */
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowDown, Layers } from "lucide-react";

import { AlertBanner } from "@/components/case_page/AlertBanner";
import { CasePage } from "@/components/case_page/CasePage";
import { LanguageSwitch } from "@/components/LanguageSwitch";
import { SubmissionStatus } from "@/components/SubmissionStatus";
import { Badge } from "@/components/ui/badge";
import type { PublicCampaign, PublicCampaignSite } from "@/lib/campaign/public_view";
import { formatDate, type Locale } from "@/lib/i18n/locale";
import { cn } from "@/lib/util/cn";
import { COPY } from "./copy";
import { TakedownCard, VerdictCard } from "./Outcome";
import { CampaignReports } from "./CampaignReports";
import { scrollToId } from "./site_facts";
import { SiteBrowser } from "./SitePicture";
import { SiteTable } from "./SiteTable";
import { EvidenceRecord, TechnicalRecord } from "./TechnicalRecord";
import { ActiveBadge, Timeline } from "./Timeline";
import { basisOf, campaignReportedAs, findingOf, representativeSite } from "./visitor";
import { WhatToDo } from "./WhatToDo";

/** The visitor's site from a `#host` link; read after mount, since the server never sees the hash. */
function useLinkedSite(sites: PublicCampaignSite[]): PublicCampaignSite | undefined {
	const [site, setSite] = useState<PublicCampaignSite>();
	useEffect(() => {
		const read = () => {
			// A truncated shared link can carry a malformed escape; it must name no site, never break the page.
			let host = window.location.hash.slice(1);
			try {
				host = decodeURIComponent(host);
			} catch {
				// Keep the raw value.
			}
			setSite(sites.find((candidate) => candidate.host === host.toLowerCase()));
		};
		read();
		window.addEventListener("hashchange", read);
		return () => window.removeEventListener("hashchange", read);
	}, [sites]);
	return site;
}

export function CampaignView({ campaign, locale }: { campaign: PublicCampaign; locale: Locale }) {
	const copy = COPY[locale];
	const { brand } = campaign.visitor;
	// Newest first: the sites a visitor most likely came from.
	const [sites] = useState(() => [...campaign.sites].sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt)));
	const n = sites.length;
	const linked = useLinkedSite(sites);
	const [picked, setPicked] = useState<PublicCampaignSite>();
	const [tab, setTab] = useState("sites");
	useEffect(() => setPicked(linked), [linked]);
	const shown = picked ?? linked ?? representativeSite(campaign) ?? sites[0]!;
	const basis = basisOf(campaign);
	const headline = copy.headline(brand?.name, basis, campaign.title);
	const languages = new Set(sites.map((site) => site.language).filter(Boolean)).size;
	const openSite = (site: PublicCampaignSite) => {
		setPicked(site);
		scrollToId("site-browser");
	};
	const showReports = () => {
		setTab("reports");
		scrollToId("campaign-tabs");
	};
	// Every provider report of every site, and each brand owner told about the campaign.
	const reportCount = sites.reduce((total, site) => total + site.reports.length, 0) + campaign.brandReports.length;

	return (
		<CasePage
			breadcrumb={{ href: "/", back: copy.back, current: headline }}
			actions={<LanguageSwitch locale={locale} />}
			icon={<Layers className="size-6 shrink-0 text-muted-foreground" />}
			title={headline}
			meta={<p className="text-sm text-muted-foreground">{copy.facts(n, campaign.platform, languages)}</p>}
			badges={
				<>
					<Badge variant="outline" className="text-[10px] font-normal text-muted-foreground">
						{formatDate(campaign.firstSeenAt, locale)}
						{campaign.firstSeenAt.slice(0, 10) !== campaign.lastSeenAt.slice(0, 10) ? ` – ${formatDate(campaign.lastSeenAt, locale)}` : ""}
					</Badge>
					<ActiveBadge campaign={campaign} locale={locale} />
					<SubmissionStatus status="reported" reportedAs={campaignReportedAs(campaign)} />
				</>
			}
			banner={
				<AlertBanner
					tone={linked ? "solid" : "soft"}
					title={
						<>
							{linked && <AlertTriangle className="mt-0.5 size-4 shrink-0" />}
							{linked ? copy.hostBanner(linked.host) : copy.verdict(n)}
						</>
					}
					subtitle={copy.trust(brand?.name)}
					action={
						<button
							type="button"
							onClick={() => scrollToId("what-to-do")}
							className={cn(
								"inline-flex min-h-10 shrink-0 items-center gap-2 rounded-xl border px-4 py-2 text-sm font-medium shadow-sm transition-colors",
								linked ? "border-white bg-white text-red-700 hover:bg-red-50" : "bg-background hover:bg-accent",
							)}
						>
							{copy.whatToDoButton}
							<ArrowDown className="size-4" />
						</button>
					}
				/>
			}
			main={<SiteBrowser sites={sites} selected={shown} onSelect={setPicked} linkedHost={linked?.host} locale={locale} />}
			tabsId="campaign-tabs"
			activeTab={tab}
			onTabChange={setTab}
			tabs={[
				{
					value: "sites",
					label: copy.tabSites(n),
					content: (
						<>
							{n > 1 && <Timeline campaign={campaign} locale={locale} onOpen={openSite} />}
							<SiteTable sites={sites} selected={shown} onSelect={setPicked} linkedHost={linked?.host} brandDomain={brand?.domain} locale={locale} />
						</>
					),
				},
				{
					value: "reports",
					label: copy.tabReports(reportCount),
					content: <CampaignReports sites={sites} brands={campaign.brandReports} highlight={shown.host} locale={locale} />,
				},
				{
					value: "technical",
					label: copy.tabTechnical,
					content: <TechnicalRecord campaign={campaign} locale={locale} />,
				},
				{
					value: "evidence",
					label: copy.tabEvidence,
					content: <EvidenceRecord campaign={campaign} locale={locale} />,
				},
			]}
			side={
				<>
					<VerdictCard campaign={campaign} finding={findingOf(campaign)} basis={basis} shown={shown} locale={locale} />
					<TakedownCard sites={sites} locale={locale} onShowReports={showReports} />
					<WhatToDo visitor={campaign.visitor} basis={basis} locale={locale} brandsTold={campaign.brandReports.filter((brand) => brand.state !== "not_delivered").map((brand) => brand.name)} />
				</>
			}
		/>
	);
}
