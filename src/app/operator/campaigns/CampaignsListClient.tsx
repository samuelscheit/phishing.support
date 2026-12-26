"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ChevronRight, Gavel, Server } from "lucide-react";

import { SearchInput } from "@/components/SearchInput";
import {
	campaignDisplayTitle,
	formatCampaignDateRange,
	formatCampaignIndicator,
	formatDisplayUrl,
	shortCampaignId,
} from "@/lib/campaign/display";
import type { MjpSessionPublicView } from "@/lib/referral/mjp/repository";
import { cn } from "@/lib/util/cn";
import { OperatorPageHeader, SegmentedFilter } from "../OperatorUI";
import { MjpSessionPanel } from "./MjpSessionPanel";
import { RebuildCampaignsButton } from "./RebuildCampaignsButton";

export type CampaignListItem = {
	id: string;
	title?: string;
	memberCount: number;
	firstSeenAt: string;
	lastSeenAt: string;
	linkingIndicators: Record<string, number>;
	sampleUrls: string[];
	hasGermanServer: boolean;
	germanHosts: string[];
	mjpSummary?: {
		count: number;
		latestStatus: string;
		remoteStatus?: string;
		caseReference?: string;
		authorityName: string;
	};
};

type CampaignFilter = "all" | "de" | "mjp";

function mjpBadge(summary: NonNullable<CampaignListItem["mjpSummary"]>): { label: string; className: string } {
	if (summary.latestStatus === "discarded") return { label: "MJP · canceled", className: "bg-muted text-muted-foreground" };
	if (summary.latestStatus === "paused") {
		return { label: "MJP · review required", className: "border-amber-200 bg-amber-50 text-amber-800" };
	}
	if (summary.caseReference && summary.latestStatus === "sent" && summary.remoteStatus !== "SENDING") {
		return {
			label: `MJP · Az. ${summary.caseReference}`,
			className: "border-blue-200 bg-blue-50 text-blue-700",
		};
	}
	if (summary.remoteStatus === "MANUAL") {
		return { label: "MJP · manual", className: "border-blue-200 bg-blue-50 text-blue-700" };
	}
	if (summary.latestStatus === "sent") {
		return {
			label: `MJP · ${summary.remoteStatus?.toLowerCase() ?? "sent"}`,
			className: "border-blue-200 bg-blue-50 text-blue-700",
		};
	}
	if (summary.latestStatus === "queued") {
		return { label: "MJP · queued", className: "border-amber-200 bg-amber-50 text-amber-800" };
	}
	if (summary.latestStatus === "sending") {
		return { label: "MJP · sending", className: "border-amber-200 bg-amber-50 text-amber-800" };
	}
	return { label: "MJP · failed", className: "border-red-200 bg-red-50 text-red-700" };
}

function matchesSearch(item: CampaignListItem, query: string): boolean {
	if (!query) return true;
	const q = query.toLowerCase();
	if (item.id.includes(q)) return true;
	if (item.title?.toLowerCase().includes(q)) return true;
	if (item.sampleUrls.some((url) => url.toLowerCase().includes(q))) return true;
	if (item.germanHosts.some((host) => host.toLowerCase().includes(q))) return true;
	if (item.mjpSummary?.caseReference?.toLowerCase().includes(q)) return true;
	if (item.mjpSummary?.authorityName.toLowerCase().includes(q)) return true;
	return false;
}

export function CampaignsListClient({
	campaigns,
	mjpSession,
}: {
	campaigns: CampaignListItem[];
	mjpSession: MjpSessionPublicView;
}) {
	const [filter, setFilter] = useState<CampaignFilter>("all");
	const [search, setSearch] = useState("");

	const germanCount = useMemo(() => campaigns.filter((c) => c.hasGermanServer).length, [campaigns]);
	const mjpCount = useMemo(() => campaigns.filter((c) => Boolean(c.mjpSummary)).length, [campaigns]);

	const trimmedSearch = search.trim();
	const visible = useMemo(() => {
		return campaigns.filter((item) => {
			if (filter === "de" && !item.hasGermanServer) return false;
			if (filter === "mjp" && !item.mjpSummary) return false;
			return matchesSearch(item, trimmedSearch);
		});
	}, [campaigns, filter, trimmedSearch]);

	const hasActiveFilters = filter !== "all" || trimmedSearch.length > 0;

	return (
		<div className="min-w-0 space-y-5">
			<OperatorPageHeader
				title="Campaigns"
				description="Confirmed sites grouped by shared operator infrastructure, payment receivers, kit files, or registered domains."
				action={<RebuildCampaignsButton />}
			/>

			<MjpSessionPanel initialSession={mjpSession} />

			<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<SegmentedFilter
					value={filter}
					onChange={setFilter}
					ariaLabel="Filter campaigns"
					options={[
						{ value: "all", label: "All", count: campaigns.length },
						{ value: "de", label: "DE server", count: germanCount, icon: <Server className="size-3" /> },
						{ value: "mjp", label: "MJP filed", count: mjpCount, icon: <Gavel className="size-3" /> },
					]}
				/>
				<SearchInput
					value={search}
					onChange={setSearch}
					placeholder="Search title, domain, host, ID…"
					ariaLabel="Search campaigns"
					shortcut
					className="w-full sm:w-80"
				/>
			</div>

			{visible.length === 0 ? (
				<div className="rounded-xl border border-dashed bg-background py-12 text-center text-sm text-muted-foreground space-y-2">
					<p>
						{trimmedSearch
							? `No campaigns match “${trimmedSearch}”.`
							: filter === "de"
								? "No campaigns with German (DE) infrastructure detected."
								: filter === "mjp"
									? "No campaigns have an MJP filing yet."
									: "No campaigns yet. Sites join one once their report is resolved."}
					</p>
					{hasActiveFilters && (
						<button
							type="button"
							onClick={() => {
								setFilter("all");
								setSearch("");
							}}
							className="text-xs font-medium text-primary underline underline-offset-4 hover:text-primary/80"
						>
							Clear filters
						</button>
					)}
				</div>
			) : (
				<div className="min-w-0 overflow-hidden rounded-xl border bg-background shadow-2xs divide-y divide-border/80">
					{visible.map((summary) => {
						const title = campaignDisplayTitle({
							id: summary.id,
							title: summary.title,
							sampleUrls: summary.sampleUrls,
						});
						const dateRange = formatCampaignDateRange(summary.firstSeenAt, summary.lastSeenAt);
						const indicatorLabels = Object.entries(summary.linkingIndicators).map(([kind, count]) =>
							formatCampaignIndicator(kind, count),
						);
						const badge = summary.mjpSummary ? mjpBadge(summary.mjpSummary) : undefined;
						const extraGermanHosts = Math.max(0, summary.germanHosts.length - 2);

						return (
							<Link
								key={summary.id}
								href={`/operator/campaigns/${summary.id}`}
								className="group block min-w-0 px-4 py-3.5 transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
							>
								<div className="flex min-w-0 items-start justify-between gap-3">
									<div className="min-w-0 flex-1 space-y-1">
										<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
											<span className="max-w-full truncate text-sm font-semibold text-foreground transition-colors group-hover:text-primary">
												{title}
											</span>
											<span
												title={`Campaign ${summary.id}`}
												className="shrink-0 font-mono text-xs text-muted-foreground"
											>
												{shortCampaignId(summary.id)}
											</span>
											{summary.hasGermanServer && (
												<span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium leading-none text-emerald-700">
													DE
												</span>
											)}
											{badge && (
												<span
													className={cn(
														"inline-flex max-w-full items-center gap-1 truncate rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-none",
														badge.className,
													)}
												>
													<Gavel className="size-2.5 shrink-0" />
													<span className="truncate">{badge.label}</span>
												</span>
											)}
										</div>

										<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
											{indicatorLabels.length > 0 && (
												<span>{indicatorLabels.join(" · ")}</span>
											)}
											{summary.hasGermanServer && summary.germanHosts.length > 0 && (
												<span
													title={summary.germanHosts.join(", ")}
													className="inline-flex min-w-0 max-w-full items-center gap-1 text-emerald-700/90"
												>
													<Server className="size-3 shrink-0" />
													<span className="truncate font-mono text-[11px]">
														{summary.germanHosts.slice(0, 2).join(", ")}
														{extraGermanHosts > 0 ? ` +${extraGermanHosts}` : ""}
													</span>
												</span>
											)}
											{dateRange && (
												<span className="sm:hidden tabular-nums">{dateRange}</span>
											)}
										</div>
									</div>

									<div className="flex shrink-0 items-center gap-3 pt-0.5">
										<span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-foreground">
											{summary.memberCount} {summary.memberCount === 1 ? "site" : "sites"}
										</span>
										{dateRange && (
											<span className="hidden whitespace-nowrap text-xs tabular-nums text-muted-foreground sm:inline">
												{dateRange}
											</span>
										)}
										<ChevronRight className="size-4 text-muted-foreground/45 transition-transform group-hover:translate-x-0.5 group-hover:text-muted-foreground" />
									</div>
								</div>

								{summary.sampleUrls.length > 0 && (
									<div className="mt-2 min-w-0 space-y-0.5">
										{summary.sampleUrls.map((url) => (
											<p
												key={url}
												title={url}
												className="min-w-0 truncate font-mono text-xs text-muted-foreground/85"
											>
												{formatDisplayUrl(url)}
											</p>
										))}
									</div>
								)}
							</Link>
						);
					})}
				</div>
			)}
		</div>
	);
}
