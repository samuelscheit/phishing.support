"use client";

import { ExternalLink, Send, Store } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { BrandCardView, CampaignBrandsView, UnknownBrandView } from "@/lib/brand_report/overview";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { ErrorLine, useOperatorAction } from "../../DraftedMail";

const MAIL_STATUS: Record<string, string> = {
	verified: "queued",
	queued: "queued",
	running: "sending",
	awaiting_provider_reply: "sent, no reply",
	acknowledged: "answered",
	provider_rejected: "rejected",
	delivery_failed: "bounced",
	unknown_external_state: "delivery unknown",
};

const DISCOVERY_STATUS: Record<string, string> = {
	found: "channel found",
	none: "the brand names no channel",
	rejected: "candidates failed verification",
	failed: "search failed",
};

function channelLine(channel: BrandCardView["channel"]) {
	if (channel.kind === "email") return <span className="font-mono text-xs">{channel.address}</span>;
	if (channel.kind === "form") return <a href={channel.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline">Web form<ExternalLink className="h-3 w-3" /></a>;
	return <span className="text-xs text-muted-foreground">{channel.advice}</span>;
}

function BrandCard({ brand, campaignId }: { brand: BrandCardView; campaignId: string }) {
	const { busy, error, run } = useOperatorAction();
	const url = `/api/operator/campaigns/${campaignId}/brand-reports`;
	return (
		<div className="flex flex-col gap-3 rounded-lg border bg-background p-4">
			<div className="space-y-1">
				<div className="flex flex-wrap items-center gap-2 font-medium leading-snug">
					{brand.name}
					<Badge variant="outline" className={brand.confidence === "verified" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-300 bg-amber-50 text-amber-900"}>{brand.confidence}</Badge>
				</div>
				{channelLine(brand.channel)}
			</div>
			<p className="text-sm">
				{brand.siteCount} {brand.siteCount === 1 ? "site" : "sites"} · {brand.unreportedCount === 0 ? "all reported" : `${brand.unreportedCount} not reported yet`}
			</p>
			{brand.lastMail && (
				<p className="text-xs text-muted-foreground">
					Last mail ({brand.lastMail.kind === "brand_supplement" ? "supplement" : "report"}) {formatUtcDateTime(brand.lastMail.createdAt)}: {MAIL_STATUS[brand.lastMail.status] ?? brand.lastMail.status.replaceAll("_", " ")}
					{brand.nextSupplementAt ? ` · next supplement from ${formatUtcDateTime(brand.nextSupplementAt)}` : ""}
				</p>
			)}
			{brand.formText && (
				<textarea readOnly value={brand.formText} rows={Math.min(6, brand.formText.split("\n").length)} className="w-full rounded-md border bg-muted/30 p-2 font-mono text-xs" aria-label={`Sites to file in ${brand.name}'s form`} />
			)}
			<div className="mt-auto flex flex-wrap items-center gap-2">
				{brand.channel.kind === "email" ? (
					<Button size="sm" variant="outline" disabled={busy || brand.unreportedCount === 0} onClick={() => run(url, { action: "send", brandId: brand.id })}>
						<Send />{brand.unreportedCount === 0 ? "Has every site" : brand.lastMail ? `Send supplement now (${brand.unreportedCount})` : "Send report now"}
					</Button>
				) : brand.channel.kind === "form" && (
					<Button size="sm" variant="outline" disabled={busy || brand.unreportedCount === 0} onClick={() => run(url, { action: "form_filed", brandId: brand.id })}>
						{brand.unreportedCount === 0 ? "Filed for every site" : `Mark form filed (${brand.unreportedCount})`}
					</Button>
				)}
				<a href={brand.source} target="_blank" rel="noreferrer" title={brand.quote} className="text-xs text-muted-foreground underline-offset-4 hover:underline">Source</a>
			</div>
			<ErrorLine error={error} />
		</div>
	);
}

function UnknownBrand({ brand }: { brand: UnknownBrandView }) {
	const discovery = brand.discovery;
	return (
		<li className="flex flex-col gap-0.5 px-4 py-2 text-sm sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
			<span>{brand.name} <span className="font-mono text-xs text-muted-foreground">{brand.domain}</span> · {brand.siteCount} {brand.siteCount === 1 ? "site" : "sites"}</span>
			<span className="text-xs text-muted-foreground" title={discovery?.rejection}>
				{discovery
					? `${DISCOVERY_STATUS[discovery.status] ?? discovery.status} ${formatUtcDateTime(discovery.checkedAt)}${discovery.nextAttemptAt ? `, again from ${formatUtcDateTime(discovery.nextAttemptAt)}` : ""}`
					: "search queued"}
			</span>
		</li>
	);
}

/**
 * The brands the campaign imitates: the mails each got (sent on their own,
 * at most weekly), the operator's send-now, form-only brands to file by
 * hand, and the brands discovery is still looking for.
 */
export function BrandOwners({ view, campaignId }: { view: CampaignBrandsView; campaignId: string }) {
	if (!view.brands.length && !view.unknown.length) return null;
	return (
		<section className="space-y-3">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 className="flex items-center gap-2 text-lg font-semibold"><Store className="h-5 w-5" />Brand owners</h2>
				<a href="/operator/brands" className="text-xs text-muted-foreground underline-offset-4 hover:underline">Brand directory</a>
			</div>
			{view.brands.length > 0 && (
				<div className="grid gap-3 md:grid-cols-3">
					{view.brands.map((brand) => <BrandCard key={brand.id} brand={brand} campaignId={campaignId} />)}
				</div>
			)}
			{view.unknown.length > 0 && (
				<div className="rounded-lg border bg-background">
					<p className="border-b px-4 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Not in the directory yet</p>
					<ul className="divide-y">{view.unknown.map((brand) => <UnknownBrand key={brand.domain} brand={brand} />)}</ul>
				</div>
			)}
		</section>
	);
}
