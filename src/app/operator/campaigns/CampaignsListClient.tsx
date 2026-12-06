"use client";

import { useState } from "react";
import Link from "next/link";
import { Gavel, Server } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { MjpSessionPublicView } from "@/lib/referral/mjp/repository";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { MjpSessionPanel } from "./MjpSessionPanel";
import { RebuildCampaignsButton } from "./RebuildCampaignsButton";

export type CampaignListItem = {
	id: string;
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

const INDICATOR_LABEL: Record<string, string> = {
	operator_server: "operator server",
	payment_receiver: "payment receiver",
	delivery_command: "delivery command",
	kit_fingerprint: "kit file",
};

function mjpBadgeLabel(summary: NonNullable<CampaignListItem["mjpSummary"]>): string {
	if (summary.caseReference) return `MJP Az. ${summary.caseReference}`;
	if (summary.remoteStatus === "MANUAL") return "MJP manuell";
	if (summary.latestStatus === "sent") return `MJP ${summary.remoteStatus?.toLowerCase() ?? "versendet"}`;
	if (summary.latestStatus === "queued") return "MJP eingereiht";
	if (summary.latestStatus === "sending") return "MJP sendet";
	return "MJP fehlgeschlagen";
}

export function CampaignsListClient({
	campaigns,
	mjpSession,
}: {
	campaigns: CampaignListItem[];
	mjpSession: MjpSessionPublicView;
}) {
	const [filter, setFilter] = useState<"all" | "de">("all");
	const germanCount = campaigns.filter((c) => c.hasGermanServer).length;
	const visible = filter === "de" ? campaigns.filter((c) => c.hasGermanServer) : campaigns;

	return (
		<div className="space-y-6">
			<div className="flex flex-wrap items-end justify-between gap-4">
				<div className="space-y-1">
					<h1 className="text-2xl font-semibold tracking-tight">Campaigns</h1>
					<p className="text-sm text-muted-foreground">
						Confirmed sites grouped by a data drop, payment receiver or kit file only one operator has.
					</p>
				</div>
				<RebuildCampaignsButton />
			</div>

			<MjpSessionPanel initialSession={mjpSession} />

			<div className="flex flex-wrap items-center gap-2">
				<Button size="sm" variant={filter === "all" ? "default" : "outline"} onClick={() => setFilter("all")}>
					All campaigns ({campaigns.length})
				</Button>
				<Button size="sm" variant={filter === "de" ? "default" : "outline"} onClick={() => setFilter("de")}>
					<Server className="h-3.5 w-3.5" />
					German server (DE) ({germanCount})
				</Button>
			</div>

			{visible.length === 0 ? (
				<Card>
					<CardContent className="py-10 text-center text-sm text-muted-foreground">
						{filter === "de"
							? "No campaigns with German (DE) infrastructure detected."
							: "No campaign yet. Sites join one once their report is resolved."}
					</CardContent>
				</Card>
			) : (
				<div className="grid gap-3">
					{visible.map((summary) => (
						<Link
							key={summary.id}
							href={`/operator/campaigns/${summary.id}`}
							className="block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							<Card className="transition-colors hover:border-primary/40">
								<CardHeader className="gap-1 pb-2">
									<CardTitle className="flex flex-wrap items-center gap-2 text-base">
										Campaign {summary.id}
										<Badge variant="secondary">
											{summary.memberCount} {summary.memberCount === 1 ? "site" : "sites"}
										</Badge>
										{summary.hasGermanServer && (
											<Badge variant="outline" className="border-emerald-300 bg-emerald-50 text-emerald-800">
												<Server className="mr-1 h-3 w-3" />
												DE server{summary.germanHosts.length ? `: ${summary.germanHosts.slice(0, 2).join(", ")}` : ""}
											</Badge>
										)}
										{summary.mjpSummary && (
											<Badge variant="outline" className="border-blue-300 bg-blue-50 text-blue-800">
												<Gavel className="mr-1 h-3 w-3" />
												{mjpBadgeLabel(summary.mjpSummary)}
											</Badge>
										)}
										{Object.entries(summary.linkingIndicators).map(([kind, count]) => (
											<Badge key={kind} variant="outline">
												{count} {INDICATOR_LABEL[kind] ?? kind}
												{count === 1 ? "" : "s"}
											</Badge>
										))}
									</CardTitle>
									<CardDescription>
										{formatUtcDateTime(summary.firstSeenAt)} – {formatUtcDateTime(summary.lastSeenAt)}
									</CardDescription>
								</CardHeader>
								<CardContent className="space-y-1 pt-0">
									{summary.sampleUrls.map((url) => (
										<p key={url} className="truncate font-mono text-xs text-muted-foreground">
											{url}
										</p>
									))}
								</CardContent>
							</Card>
						</Link>
					))}
				</div>
			)}
		</div>
	);
}
