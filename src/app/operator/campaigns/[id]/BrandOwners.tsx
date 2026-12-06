"use client";

import Link from "next/link";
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
	none: "names no channel",
	rejected: "candidates failed verification",
	failed: "search failed",
};

function channelLine(channel: BrandCardView["channel"]) {
	if (channel.kind === "email") return <span className="block truncate font-mono text-xs text-muted-foreground" title={channel.address}>{channel.address}</span>;
	if (channel.kind === "form") {
		return (
			<a href={channel.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
				Web form<ExternalLink className="size-3" />
			</a>
		);
	}
	return <span className="text-xs text-muted-foreground">{channel.advice}</span>;
}

function BrandCard({ brand, campaignId }: { brand: BrandCardView; campaignId: string }) {
	const { busy, error, run } = useOperatorAction();
	const url = `/api/operator/campaigns/${campaignId}/brand-reports`;
	return (
		<div className="flex min-w-0 flex-col gap-3 rounded-xl border bg-background p-4 shadow-2xs">
			<div className="min-w-0 space-y-1">
				<div className="flex flex-wrap items-center gap-2 text-sm font-medium leading-snug">
					<span className="truncate">{brand.name}</span>
					<Badge
						variant="outline"
						className={brand.confidence === "verified" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-900"}
					>
						{brand.confidence}
					</Badge>
				</div>
				{channelLine(brand.channel)}
			</div>
			<p className="text-xs text-foreground">
				{brand.siteCount} {brand.siteCount === 1 ? "site" : "sites"} ·{" "}
				<span className="text-muted-foreground">
					{brand.unreportedCount === 0 ? "all reported" : `${brand.unreportedCount} unreported`}
				</span>
			</p>
			{brand.lastMail && (
				<p className="text-xs text-muted-foreground">
					Last mail ({brand.lastMail.kind === "brand_supplement" ? "supplement" : "report"}) {formatUtcDateTime(brand.lastMail.createdAt)}:{" "}
					{MAIL_STATUS[brand.lastMail.status] ?? brand.lastMail.status.replaceAll("_", " ")}
					{brand.nextSupplementAt ? ` · next supplement from ${formatUtcDateTime(brand.nextSupplementAt)}` : ""}
				</p>
			)}
			{brand.formText && (
				<textarea
					readOnly
					value={brand.formText}
					rows={Math.min(6, brand.formText.split("\n").length)}
					className="w-full min-w-0 rounded-md border bg-muted/30 p-2 font-mono text-xs"
					aria-label={`Sites to file in ${brand.name}'s form`}
				/>
			)}
			<div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
				{brand.channel.kind === "email" ? (
					<Button size="sm" variant="outline" disabled={busy || brand.unreportedCount === 0} onClick={() => run(url, { action: "send", brandId: brand.id })}>
						<Send className="size-3.5" />
						{brand.unreportedCount === 0 ? "All sites reported" : brand.lastMail ? `Send supplement (${brand.unreportedCount})` : "Send report now"}
					</Button>
				) : brand.channel.kind === "form" && (
					<Button size="sm" variant="outline" disabled={busy || brand.unreportedCount === 0} onClick={() => run(url, { action: "form_filed", brandId: brand.id })}>
						{brand.unreportedCount === 0 ? "Filed for all sites" : `Mark form filed (${brand.unreportedCount})`}
					</Button>
				)}
				<a href={brand.source} target="_blank" rel="noreferrer" title={brand.quote} className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
					Source
				</a>
			</div>
			<ErrorLine error={error} />
		</div>
	);
}

function UnknownBrand({ brand }: { brand: UnknownBrandView }) {
	const discovery = brand.discovery;
	return (
		<li className="flex min-w-0 flex-col gap-0.5 px-4 py-2.5 text-sm sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
			<span className="min-w-0 break-words">
				{brand.name} <span className="font-mono text-xs text-muted-foreground">{brand.domain}</span> · {brand.siteCount} {brand.siteCount === 1 ? "site" : "sites"}
			</span>
			<span className="shrink-0 text-xs text-muted-foreground" title={discovery?.rejection}>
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
		<section className="min-w-0 space-y-3">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
					<Store className="size-4 text-muted-foreground" />
					Brand owners
				</h2>
				<Link href="/operator/brands" className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
					Brand directory
				</Link>
			</div>
			{view.brands.length > 0 && (
				<div className="grid gap-3 md:grid-cols-3">
					{view.brands.map((brand) => (
						<BrandCard key={brand.id} brand={brand} campaignId={campaignId} />
					))}
				</div>
			)}
			{view.unknown.length > 0 && (
				<div className="min-w-0 overflow-hidden rounded-xl border bg-background shadow-2xs">
					<p className="border-b bg-muted/25 px-4 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
						Not in the directory yet
					</p>
					<ul className="divide-y">
						{view.unknown.map((brand) => (
							<UnknownBrand key={brand.domain} brand={brand} />
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
