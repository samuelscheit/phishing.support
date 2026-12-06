"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowLeft, Download, FileText, Gavel, Inbox, Mail, Server, Share2, ShieldCheck } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { campaignDisplayTitle, formatCampaignDateRange, INDICATOR_DETAIL_LABEL } from "@/lib/campaign/display";
import type { CampaignOverview, ReferralMailView } from "@/lib/referral/overview";
import { cn } from "@/lib/util/cn";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { DraftEditor, ErrorLine, useOperatorAction } from "../../DraftedMail";
import { OperatorPageHeader } from "../../OperatorUI";
import { BrandOwners } from "./BrandOwners";
import { MjpReferralSection } from "./MjpReferralSection";

const KIND_LABEL: Record<string, string> = {
	complaint: "Criminal complaint",
	supplement: "Supplement",
	preservation_notice: "Preservation notice",
	brand_report: "Brand report",
	brand_supplement: "Brand supplement",
	sharing_report: "Campaign shared",
	sharing_supplement: "Campaign update",
};

const STATUS_LABEL: Record<string, string> = {
	awaiting_approval: "awaiting approval",
	discarded: "discarded",
	verified: "queued",
	running: "sending",
	awaiting_provider_reply: "sent, no reply yet",
	acknowledged: "answered",
	provider_rejected: "rejected",
	delivery_failed: "delivery failed",
	unknown_external_state: "delivery unknown",
};

function statusClass(status: string): string {
	if (status === "awaiting_approval") return "border-amber-300 bg-amber-50 text-amber-900";
	if (["acknowledged", "awaiting_provider_reply"].includes(status)) return "border-emerald-200 bg-emerald-50 text-emerald-800";
	if (["provider_rejected", "delivery_failed", "unknown_external_state"].includes(status)) return "border-red-200 bg-red-50 text-red-800";
	return "border-slate-200 bg-slate-50 text-slate-700";
}

function AuthorityCard({ authority, campaignId }: { authority: CampaignOverview["authorities"][number]; campaignId: string }) {
	const { busy, error, run } = useOperatorAction();
	const action = authority.hasComplaint ? "supplement" : "complaint";
	const disabled = busy || authority.hasDraftAwaitingApproval || (authority.hasComplaint && authority.unreportedSiteCount === 0);
	return (
		<div className="flex min-w-0 flex-col gap-3 rounded-xl border bg-background p-4 shadow-2xs">
			<div className="min-w-0 space-y-1">
				<p className="text-sm font-medium leading-snug">{authority.name}</p>
				<p className="truncate font-mono text-xs text-muted-foreground" title={authority.email}>{authority.email}</p>
				<p className="text-xs leading-relaxed text-muted-foreground">{authority.scope}</p>
			</div>
			{authority.caseReference && (
				<p className="text-xs text-muted-foreground">
					Aktenzeichen: <span className="font-mono font-medium text-foreground">{authority.caseReference}</span>
				</p>
			)}
			<div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
				<Button
					size="sm"
					variant={authority.hasComplaint ? "outline" : "default"}
					disabled={disabled}
					onClick={() => run(`/api/operator/campaigns/${campaignId}/referrals`, { action, authorityId: authority.id })}
				>
					<Gavel className="size-3.5" />
					{authority.hasDraftAwaitingApproval
						? "Draft awaiting approval"
						: authority.hasComplaint
							? authority.unreportedSiteCount > 0 ? `Draft supplement (${authority.unreportedSiteCount} new)` : "All sites reported"
							: "Draft complaint"}
				</Button>
				<a href={authority.source} target="_blank" rel="noreferrer" className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
					Source
				</a>
			</div>
			<ErrorLine error={error} />
		</div>
	);
}

function ShareCard({ recipient, campaignId }: { recipient: CampaignOverview["sharing"][number]; campaignId: string }) {
	const { busy, error, run } = useOperatorAction();
	const disabled = busy || recipient.hasDraftAwaitingApproval || recipient.unsharedSiteCount === 0;
	return (
		<div className="flex min-w-0 flex-col gap-3 rounded-xl border bg-background p-4 shadow-2xs">
			<div className="min-w-0 space-y-1">
				<p className="text-sm font-medium leading-snug">{recipient.name}</p>
				<p className="truncate font-mono text-xs text-muted-foreground" title={recipient.email}>{recipient.email}</p>
				<p className="text-xs leading-relaxed text-muted-foreground">
					{recipient.automaticBecause.length
						? `Drafted automatically when sharing is enabled: ${recipient.automaticBecause.join(", ")}.`
						: "Not drafted automatically for this campaign; share manually."}
					{recipient.lastSentAt ? ` Last mail ${formatUtcDateTime(recipient.lastSentAt)}.` : ""}
				</p>
			</div>
			<div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
				<Button
					size="sm"
					variant={recipient.hasSent ? "outline" : "default"}
					disabled={disabled}
					onClick={() => run(`/api/operator/campaigns/${campaignId}/sharing`, { recipient: recipient.id })}
				>
					<Share2 className="size-3.5" />
					{recipient.hasDraftAwaitingApproval
						? "Draft awaiting approval"
						: recipient.unsharedSiteCount === 0
							? "All sites shared"
							: recipient.hasSent ? `Send supplement (${recipient.unsharedSiteCount} new)` : `Share with ${recipient.name}`}
				</Button>
				{recipient.source && (
					<a href={recipient.source} target="_blank" rel="noreferrer" className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
						Source
					</a>
				)}
			</div>
			<ErrorLine error={error} />
		</div>
	);
}

function Attachments({ mail, reportId }: { mail: ReferralMailView; reportId?: string }) {
	if (!mail.attachments.length || !reportId) return null;
	return (
		<div className="flex flex-wrap items-center gap-2 text-xs">
			<span className="text-muted-foreground">Attachments:</span>
			{mail.attachments.map((attachment) => (
				<a
					key={attachment.id}
					href={`/api/operator/referral-attachments/${attachment.id}?report=${reportId}`}
					className="inline-flex max-w-full items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 text-primary hover:bg-muted hover:underline"
				>
					<FileText className="size-3 shrink-0" />
					<span className="truncate">{attachment.name}</span>
				</a>
			))}
		</div>
	);
}

function CaseReferenceEditor({ mail }: { mail: ReferralMailView }) {
	const { busy, error, run } = useOperatorAction();
	const [value, setValue] = useState(mail.caseReference ?? "");
	const url = `/api/operator/drafted-mails/${mail.routeId}`;
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<Input
					value={value}
					onChange={(event) => setValue(event.target.value)}
					placeholder="Aktenzeichen, e.g. 401 UJs 12345/26"
					className="h-8 max-w-xs font-mono text-xs"
					maxLength={60}
				/>
				<Button
					size="sm"
					variant="outline"
					disabled={busy || value === (mail.caseReference ?? "")}
					onClick={() => run(url, { action: "case_reference", caseReference: value || null })}
				>
					Save Aktenzeichen
				</Button>
			</div>
			{mail.caseReferenceCandidates.length > 0 && (
				<div className="flex flex-wrap items-center gap-2 text-xs">
					<span className="text-muted-foreground">Suggested from reply:</span>
					{mail.caseReferenceCandidates.map((candidate) => (
						<button
							key={candidate}
							type="button"
							onClick={() => setValue(candidate)}
							className="rounded-md border px-2 py-0.5 font-mono hover:bg-muted"
						>
							{candidate}
						</button>
					))}
				</div>
			)}
			<ErrorLine error={error} />
		</div>
	);
}

function MailCard({ mail, reportId }: { mail: ReferralMailView; reportId?: string }) {
	const awaiting = mail.status === "awaiting_approval";
	return (
		<Card className={cn("min-w-0 overflow-hidden shadow-2xs", awaiting && "border-amber-300")}>
			<CardHeader className="gap-1 p-4 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
					{mail.kind === "preservation_notice" ? <ShieldCheck className="size-4 shrink-0 text-muted-foreground" /> : <Mail className="size-4 shrink-0 text-muted-foreground" />}
					<span>{KIND_LABEL[mail.kind] ?? mail.kind}</span>
					<Badge variant="outline" className={statusClass(mail.status)}>{STATUS_LABEL[mail.status] ?? mail.status.replaceAll("_", " ")}</Badge>
					{mail.caseReference && <Badge variant="secondary" className="font-mono">{mail.caseReference}</Badge>}
				</CardTitle>
				<CardDescription className="min-w-0 break-words text-xs">
					To {mail.recipientLabel} &lt;{mail.recipient}&gt; · {mail.siteCount} {mail.siteCount === 1 ? "site" : "sites"} · drafted {formatUtcDateTime(mail.createdAt)}
					{mail.approvedAt ? ` · ${mail.kind.startsWith("brand_") ? "sent automatically" : "approved"} ${formatUtcDateTime(mail.approvedAt)}` : ""}
				</CardDescription>
			</CardHeader>
			<CardContent className="min-w-0 space-y-4 p-4 pt-0">
				{awaiting ? (
					<DraftEditor mail={mail}>
						<Attachments mail={mail} reportId={reportId} />
					</DraftEditor>
				) : (
					<>
						{mail.body && (
							<details className="min-w-0 overflow-hidden rounded-lg border bg-muted/25">
								<summary className="cursor-pointer truncate px-3 py-2 text-xs font-medium">{mail.subject}</summary>
								<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words border-t bg-background px-3 py-2.5 font-mono text-xs leading-relaxed">
									{mail.body}
								</pre>
							</details>
						)}
						<Attachments mail={mail} reportId={reportId} />
						{mail.authorityId && mail.status !== "discarded" && <CaseReferenceEditor mail={mail} />}
					</>
				)}
				{mail.messages.filter((message) => message.direction === "inbound").map((message) => (
					<div key={message.id} className="min-w-0 space-y-1.5 rounded-lg border bg-muted/20 p-3">
						<p className="flex flex-wrap items-center gap-2 text-xs font-medium">
							<Inbox className="size-3.5 shrink-0 text-muted-foreground" />
							<span className="break-all">Reply from {message.from ?? "unknown sender"}</span>
							<span className="font-normal text-muted-foreground">
								{formatUtcDateTime(message.occurredAt)}
								{message.classification ? ` · ${message.classification.replaceAll("_", " ")}` : ""}
							</span>
						</p>
						{message.subject && <p className="text-xs font-medium text-foreground">{message.subject}</p>}
						{message.text && (
							<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
								{message.text}
							</pre>
						)}
					</div>
				))}
			</CardContent>
		</Card>
	);
}

export function CampaignPageClient({ overview }: { overview: CampaignOverview }) {
	const { dossier } = overview;
	const preservation = useOperatorAction();
	const linking = overview.indicators.filter((indicator) => indicator.links);
	const servers = overview.indicators.filter((indicator) => indicator.kind === "origin_ip");
	const emailAuthorities = overview.authorities.filter((authority) => authority.supportsEmail);
	const heading = campaignDisplayTitle({
		id: overview.campaignId,
		title: overview.title,
		impersonates: dossier.impersonates,
		sampleUrls: dossier.sites.map((site) => site.url),
	});
	const dateRange = formatCampaignDateRange(dossier.firstSeenAt, dossier.lastSeenAt);

	return (
		<div className="min-w-0 space-y-8">
			<OperatorPageHeader
				breadcrumb={
					<Link
						href="/operator/campaigns"
						className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
					>
						<ArrowLeft className="size-3.5" />
						Campaigns
					</Link>
				}
				title={
					<>
						<span className="min-w-0 break-words">{heading}</span>
						{overview.hasGermanInfrastructure && (
							<Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-emerald-700 text-xs font-medium">
								<Server className="mr-1 size-3" />
								DE
							</Badge>
						)}
					</>
				}
				description={
					<>
						<span className="font-mono text-xs">#{overview.campaignId}</span>
						{" · "}
						{dossier.sites.length} {dossier.sites.length === 1 ? "site" : "sites"}
						{dateRange ? ` · ${dateRange}` : ""}
						{dossier.impersonates.length ? ` · impersonates ${dossier.impersonates.join(", ")}` : ""}
					</>
				}
				meta={
					overview.mergedInto ? (
						<p className="text-amber-700">
							Merged into{" "}
							<Link className="underline underline-offset-4" href={`/operator/campaigns/${overview.mergedInto}`}>
								campaign #{overview.mergedInto}
							</Link>
							; its referrals remain here.
						</p>
					) : undefined
				}
				action={
					<Button asChild variant="outline" size="sm">
						<a href={`/campaigns/${overview.campaignId}/evidence.zip`}>
							<Download className="size-3.5" />
							Evidence dossier (ZIP)
						</a>
					</Button>
				}
			/>

			<BrandOwners view={overview.brandOwners} campaignId={overview.campaignId} />

			<section className="min-w-0 space-y-4">
				<h2 className="text-base font-semibold tracking-tight">Criminal referral</h2>
				<MjpReferralSection overview={overview} />
				{overview.canPreparePreservation && (
					<div className="flex flex-wrap items-center gap-3">
						<Button
							size="sm"
							variant="outline"
							disabled={preservation.busy}
							onClick={() => preservation.run(`/api/operator/campaigns/${overview.campaignId}/referrals`, { action: "preservation" })}
						>
							<ShieldCheck className="size-3.5" />
							Draft preservation notices to providers
						</Button>
						<ErrorLine error={preservation.error} />
					</div>
				)}
				{emailAuthorities.length > 0 && (
					<div className="space-y-2.5 pt-1">
						<h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Legacy e-mail referral (Bavaria)</h3>
						<div className="grid gap-3 md:grid-cols-3">
							{emailAuthorities.map((authority) => (
								<AuthorityCard key={authority.id} authority={authority} campaignId={overview.campaignId} />
							))}
						</div>
					</div>
				)}
			</section>

			{overview.sharing.length > 0 && (
				<section className="min-w-0 space-y-3">
					<h2 className="text-base font-semibold tracking-tight">Sharing</h2>
					<div className="grid gap-3 md:grid-cols-3">
						{overview.sharing.map((recipient) => (
							<ShareCard key={recipient.id} recipient={recipient} campaignId={overview.campaignId} />
						))}
					</div>
				</section>
			)}

			{overview.mails.length > 0 && (
				<section className="min-w-0 space-y-3">
					<h2 className="text-base font-semibold tracking-tight">
						Campaign mails <span className="font-normal text-muted-foreground">({overview.mails.length})</span>
					</h2>
					<div className="space-y-3">
						{overview.mails.map((mail) => (
							<MailCard key={mail.routeId} mail={mail} reportId={overview.reportId} />
						))}
					</div>
				</section>
			)}

			<section className="min-w-0 space-y-3">
				<h2 className="text-base font-semibold tracking-tight">
					Linking indicators &amp; infrastructure{" "}
					<span className="font-normal text-muted-foreground">({linking.length + servers.length})</span>
				</h2>
				<Card className="min-w-0 overflow-hidden shadow-2xs">
					<CardContent className="divide-y p-0">
						{[...linking, ...servers].map((indicator) => (
							<div
								key={`${indicator.kind}:${indicator.value}`}
								className="flex min-w-0 flex-col gap-1 px-4 py-3 sm:flex-row sm:items-baseline sm:gap-4"
							>
								<span className="w-36 shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground">
									{INDICATOR_DETAIL_LABEL[indicator.kind] ?? indicator.kind.replaceAll("_", " ")}
								</span>
								<span className="min-w-0 break-words text-sm">{indicator.description}</span>
							</div>
						))}
						{linking.length === 0 && servers.length === 0 && (
							<p className="px-4 py-6 text-sm text-muted-foreground">No indicators on record.</p>
						)}
					</CardContent>
				</Card>
			</section>

			<section className="min-w-0 space-y-3">
				<h2 className="text-base font-semibold tracking-tight">
					Sites <span className="font-normal text-muted-foreground">({dossier.sites.length})</span>
				</h2>
				<Card className="min-w-0 overflow-hidden shadow-2xs">
					<CardContent className="divide-y p-0">
						{dossier.sites.map((site) => (
							<div key={site.key} className="min-w-0 space-y-1 px-4 py-3">
								<div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
									<Link
										href={`/submissions/${site.submissionId}`}
										className="min-w-0 break-all font-mono text-xs text-primary hover:underline sm:text-sm"
									>
										{site.url}
									</Link>
									<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
										{formatUtcDateTime(site.firstSeenAt)}
									</span>
								</div>
								<p className="min-w-0 break-words text-xs text-muted-foreground">
									{site.reports.length
										? site.reports.map((report) => `${report.provider}: ${report.status.replaceAll("_", " ")}`).join(" · ")
										: "Not reported to a provider"}
								</p>
							</div>
						))}
					</CardContent>
				</Card>
			</section>
		</div>
	);
}
