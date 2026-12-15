"use client";

import Link from "next/link";
import { ChevronRight, Download } from "lucide-react";

import { ROLE_LABEL, SITE_STATE_LABEL } from "@/components/provider_stats/labels";
import { Card } from "@/components/ui/card";
import type { WebsiteSubmissionData } from "@/lib/db/schema";
import { TAKEN_DOWN_STATES } from "@/lib/liveness/schema";
import type { SubmissionReport } from "@/lib/submissions/abuse_details";
import type { WatchFollowUp } from "@/lib/submissions/details";
import { nextPerTarget, nextStep, plannedStepText, rankedRoutes, routeBuckets, shortUtc, subjectLabel, takedownSummary, type RouteEntry, type TakedownSummary } from "@/lib/submissions/report_view";
import { cn } from "@/lib/util/cn";
import { ArtifactChips, isInlineImageMime, reportArtifactHref, toDisplayReportArtifact, type DisplayArtifact } from "./ArtifactList";
import { PlannedChip, PlannedStep } from "./planned";
import { RouteTimeline } from "./RouteTimeline";
import { ProviderAvatar } from "./ProviderAvatar";
import { BUCKET_STYLE, StandingPill, Steps } from "./standing";

type Investigation = NonNullable<WebsiteSubmissionData["investigation"]>;

const capitalised = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** "10 minutes", "2 hours", "3 days" after the report. */
function elapsed(from: Date | string, to: Date | string): string {
	const minutes = Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 60_000));
	if (minutes < 90) return plural(minutes, "minute");
	if (minutes < 48 * 60) return plural(Math.round(minutes / 60), "hour");
	return plural(Math.round(minutes / 1440), "day");
}

function targetName(report: SubmissionReport): string {
	return report.funnelParty?.site ?? report.target ?? `Report ${report.id}`;
}

function CaseLinks({ ids }: { ids: string[] }) {
	return ids.map((id, index) => (
		<span key={id}>{index > 0 ? ", " : null}<Link href={`/submissions/${id}`} className="text-primary hover:underline">case {id}</Link></span>
	));
}

/** The headline: the strongest outcome any provider reached, said plainly. */
function Headline({ summary, reports }: { summary: TakedownSummary; reports: readonly SubmissionReport[] }) {
	const best = summary.best;
	const open = summary.counts.received + summary.counts.unconfirmed + summary.counts.waiting;
	if (summary.moved) {
		const { move, text } = summary.moved;
		const bypassed = rankedRoutes(reports).find((entry) => entry.report === summary.moved!.report && entry.standing.bucket === "bypassed");
		return (
			<>
				<h3 className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">
					<span className="text-orange-700">{text}</span> <span className="font-normal text-muted-foreground">· {targetName(summary.moved.report)}</span>
				</h3>
				<p className="text-sm text-muted-foreground">
					{bypassed ? `${bypassed.route.organisation} had acted on it. ` : null}
					{`${capitalised(elapsed(summary.moved.report.createdAt, move.at))} after the report, a check found the site had left ${move.from.name}.`}
					{open ? ` ${plural(open, "report")} ${open === 1 ? "is" : "are"} still open.` : null}
				</p>
			</>
		);
	}
	if (summary.takenDown) {
		const { state, checkedAt, report: downReport } = summary.takenDown;
		return (
			<>
				<h3 className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">
					<span className="text-emerald-700">Taken down</span> · {SITE_STATE_LABEL[state]} <span className="font-normal text-muted-foreground">· {targetName(downReport)}</span>
				</h3>
				<p className="text-sm text-muted-foreground">
					Confirmed at {shortUtc(checkedAt, downReport.createdAt)} UTC ({elapsed(downReport.createdAt, checkedAt)} after the report).
					{best?.standing.bucket === "action_taken" ? ` ${best.standing.label} by ${best.route.organisation}.` : null}
					{open ? ` ${plural(open, "report")} ${open === 1 ? "is" : "are"} still open.` : null}
				</p>
			</>
		);
	}
	if (summary.partiallyTakenDown) {
		const { primary, reason } = summary.partiallyTakenDown;
		return (
			<>
				<h3 className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">
					<span className="text-amber-700">Partially taken down</span> · {SITE_STATE_LABEL[primary.state]} <span className="font-normal text-muted-foreground">· {targetName(primary.report)}</span>
				</h3>
				<p className="text-sm text-muted-foreground">
					{reason}. Confirmed at {shortUtc(primary.checkedAt, primary.report.createdAt)} UTC.
					{open ? ` ${plural(open, "report")} ${open === 1 ? "is" : "are"} still open.` : null}
				</p>
			</>
		);
	}
	if (!best) return null;
	const { standing, route, report } = best;
	if (standing.bucket === "action_taken") {
		return (
			<>
				<h3 className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">
					<span className="text-emerald-700">{standing.label}</span> by {route.organisation} <span className="font-normal text-muted-foreground">· {targetName(report)}</span>
				</h3>
				<p className="text-sm text-muted-foreground">
					{standing.at ? `At ${shortUtc(standing.at)} UTC, ${elapsed(report.createdAt, standing.at)} after the report.` : null}
					{open ? ` ${plural(open, "other report")} ${open === 1 ? "is" : "are"} still open.` : null}
				</p>
			</>
		);
	}
	const text = standing.bucket === "bypassed" ? "A provider acted, and the site moved on"
		: standing.bucket === "received" ? `Received by ${plural(summary.counts.received, "provider")}, no decision yet`
		: standing.bucket === "declined" ? "No provider has acted yet"
		: standing.bucket === "unconfirmed" || standing.bucket === "waiting" ? "Reports sent, waiting for answers"
		: "No report has reached a provider";
	return (
		<>
			<h3 className="text-lg font-semibold tracking-tight">{text}</h3>
			{summary.counts.declined ? <p className="text-sm text-muted-foreground">{plural(summary.counts.declined, "provider")} found no threat or declined.</p> : null}
		</>
	);
}

const SUMMARY_EVIDENCE_KINDS = new Set([
	"user_evidence_original",
	"origin_host_evidence",
	"host_move_evidence",
	"exfiltration_network_capture",
	"referral_attachment",
	"provider_submission_attachment",
	"outbound_provider_attachment",
	"outbound_mail_attachment",
	"inbound_mail_attachment",
]);

/** What went with the reports: the payloads checked before reporting, all unique evidence/attachments, and an expandable list of every report artifact. */
function Evidence({ reports, investigation }: { reports: readonly SubmissionReport[]; investigation?: Investigation }) {
	const summaryFiles = new Map<string, { reportId: bigint; id: bigint; name: string; mimeType: string }>();
	const allArtifacts: DisplayArtifact[] = [];
	for (const report of reports) {
		const routeNames = new Map(report.routes.map((route) => [String(route.id), route.organisation]));
		const reportTarget = targetName(report);
		for (const artifact of report.artifacts) {
			const routeName = artifact.routeId != null ? routeNames.get(String(artifact.routeId)) : undefined;
			const context = [reports.length > 1 ? reportTarget : null, routeName].filter(Boolean).join(" · ") || undefined;
			allArtifacts.push(toDisplayReportArtifact(report.id, artifact, context));
			if (SUMMARY_EVIDENCE_KINDS.has(artifact.kind)) {
				const dedupeKey = artifact.sha256 ? `${artifact.sha256}:${artifact.name}` : `${String(report.id)}:${artifact.name}`;
				if (!summaryFiles.has(dedupeKey)) summaryFiles.set(dedupeKey, { reportId: report.id, id: artifact.id, name: artifact.name, mimeType: artifact.mimeType });
			}
		}
	}
	const payloads = investigation?.payloads ?? [];
	if (!summaryFiles.size && !allArtifacts.length && !payloads.length && !investigation) return null;
	return (
		<div className="space-y-2 border-t bg-muted/30 px-4 py-3 text-xs text-muted-foreground sm:px-5">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
				<span className="font-medium text-foreground">Evidence & attachments</span>
				{investigation && investigation.status !== "completed" ? <span>Pre-report investigation {investigation.status === "failed" ? "could not finish; the reports went with the evidence already captured" : "running"}</span> : null}
				{payloads.map((payload) => (
					<span key={payload.url} className="inline-flex flex-wrap items-center gap-x-2 gap-y-1" title={payload.url}>
						{payload.sha256 ? <span>Payload <span className="font-mono">{payload.sha256.slice(0, 8)}…{payload.sha256.slice(-5)}</span>{payload.sizeBytes ? ` · ${Math.round(payload.sizeBytes / 1024)} KB` : ""}</span> : <span>Payload not downloaded{payload.error ? `: ${payload.error}` : ""}</span>}
						{payload.verdict ? <span className="rounded-full border border-red-200 bg-red-50 px-1.5 py-px text-red-700">{payload.verdict.replace(/^virustotal:/i, "VirusTotal:")}</span> : null}
					</span>
				))}
				{[...summaryFiles.values()].map((file) => {
					const inline = isInlineImageMime(file.mimeType);
					return (
						<a
							key={`${String(file.reportId)}:${String(file.id)}`}
							href={reportArtifactHref(file.reportId, file.id)}
							{...(inline ? { target: "_blank", rel: "noopener noreferrer" } : { download: file.name })}
							className="inline-flex items-center gap-1 text-primary hover:underline"
						>
							<Download className="h-3 w-3" />{file.name}
						</a>
					);
				})}
			</div>
			{allArtifacts.length > 0 ? (
				<details className="group/artifacts">
					<summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
						<span className="inline-block transition-transform group-open/artifacts:rotate-90" aria-hidden>▸</span> All report artifacts ({allArtifacts.length})
					</summary>
					<div className="mt-2">
						<ArtifactChips artifacts={allArtifacts} showKind />
					</div>
				</details>
			) : null}
		</div>
	);
}

/** The case's takedown status: the strongest outcome, the reports by standing, who they reached, and what went with them. */
function Summary({
	reports,
	caseId,
	investigation,
	submittedHost,
	watchFollowUps,
}: {
	reports: readonly SubmissionReport[];
	caseId?: string;
	investigation?: Investigation;
	submittedHost?: string | null;
	watchFollowUps?: readonly WatchFollowUp[];
}) {
	const summary = takedownSummary(reports, caseId, { submittedHost, watchFollowUps });
	const present = routeBuckets.filter((bucket) => summary.counts[bucket] > 0);
	return (
		<Card className="overflow-hidden">
			<div className="flex flex-col gap-4 p-4 sm:flex-row sm:items-start sm:justify-between sm:p-5">
				<div className="min-w-0 flex-1 space-y-1">
					<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Takedown status</div>
					<Headline summary={summary} reports={reports} />
					<div className="flex h-2 gap-0.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={present.map((bucket) => `${summary.counts[bucket]} ${BUCKET_STYLE[bucket].legend}`).join(", ")}>
						{present.map((bucket) => <span key={bucket} className={BUCKET_STYLE[bucket].fill} style={{ flexGrow: summary.counts[bucket] }} />)}
					</div>
					<ul className="flex flex-wrap gap-x-4 gap-y-1 pt-1 text-xs text-muted-foreground">
						{present.map((bucket) => (
							<li key={bucket} className="inline-flex items-center gap-1.5">
								<span className={cn("h-2 w-2 rounded-sm", BUCKET_STYLE[bucket].fill)} aria-hidden />
								<span className="font-semibold text-foreground">{summary.counts[bucket]}</span> {BUCKET_STYLE[bucket].legend}
							</li>
						))}
					</ul>
				</div>
				<div className="flex shrink-0 flex-col items-start gap-1.5 text-xs text-muted-foreground sm:items-end sm:text-right">
					{summary.takenDown ? (
						<StandingPill bucket="action_taken">Taken down</StandingPill>
					) : summary.partiallyTakenDown ? (
						<span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-800">Partially taken down</span>
					) : summary.best ? (
						<StandingPill bucket={summary.best.standing.bucket}>{summary.best.standing.label}</StandingPill>
					) : null}
					<span>{plural(summary.total, "report")} · {plural(summary.targets, "target")} · {plural(summary.providers, "provider")}</span>
					{!summary.takenDown && summary.latestCheck ? (
						<span>Checked {shortUtc(summary.latestCheck.checkedAt)} UTC · {SITE_STATE_LABEL[summary.latestCheck.state]}</span>
					) : null}
					{watchFollowUps?.length ? (
						<span>
							Rotated to{" "}
							{watchFollowUps.map((item, index) => (
								<span key={item.id}>
									{index > 0 ? ", " : null}
									<Link href={`/submissions/${item.id}`} className="text-primary hover:underline">
										{item.destinationHost ?? `case ${item.id}`}
									</Link>
								</span>
							))}
						</span>
					) : null}
					{summary.alsoCovers.length ? <span>Also covers <CaseLinks ids={summary.alsoCovers} /></span> : null}
					{summary.coveredBy.length ? <span>Reported for <CaseLinks ids={summary.coveredBy} /></span> : null}
				</div>
			</div>
			<Evidence reports={reports} investigation={investigation} />
		</Card>
	);
}

/** One provider's report: who, its role and channel, Sent → Received → Decision, its standing in plain words and its key sentence; expands to the timeline. */
function RouteRow({ entry }: { entry: RouteEntry }) {
	const { route, report, standing } = entry;
	const next = nextStep(route, standing, report.createdAt);
	return (
		<details id={`route-${route.id}`} className="group scroll-mt-24 border-t first:border-t-0 target:bg-amber-50/40">
			<summary className="grid cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2.5 px-4 py-3 hover:bg-muted/30 [&::-webkit-details-marker]:hidden @2xl:grid-cols-[minmax(0,13rem)_7.5rem_minmax(0,1fr)_auto]">
				<div className="flex min-w-0 items-center gap-2.5">
					<ProviderAvatar name={route.organisation} icon={route.icon} />
					<div className="min-w-0">
						<div className="truncate text-sm font-medium">{route.organisation}</div>
						<div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
							{capitalised(ROLE_LABEL[route.role])} · {route.channel}{route.namedBy ? ` · named by ${route.namedBy.organisation}` : ""}
						</div>
					</div>
				</div>
				<div className="col-start-2 row-start-1 flex items-center gap-2 @2xl:col-start-4">
					{standing.at ? <time dateTime={new Date(standing.at).toISOString()} className="text-xs tabular-nums text-muted-foreground">{shortUtc(standing.at, report.createdAt)}</time> : null}
					<ChevronRight className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden />
				</div>
				<div className="col-span-2 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1">
					<Steps steps={standing.steps} />
				</div>
				<div className="col-span-2 min-w-0 space-y-0.5 @2xl:col-span-1 @2xl:col-start-3 @2xl:row-start-1">
					<div className="flex flex-wrap items-center gap-1.5">
						<StandingPill bucket={standing.bucket}>{standing.label}</StandingPill>
						{route.escalation[0] ? <PlannedChip step={route.escalation[0]} now={report.viewedAt} /> : null}
					</div>
					{standing.line ? <p className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]" title={standing.line}>{standing.quoted ? `“${standing.line}”` : standing.line}</p> : null}
				</div>
				{next ? <p className="col-span-2 text-xs text-muted-foreground @2xl:col-span-3 @2xl:col-start-2"><span className="font-medium text-foreground">Next:</span> {next}</p> : null}
			</summary>
			<div className="border-t bg-muted/20 px-4 py-4 @2xl:pl-[3.75rem]">
				<RouteTimeline route={route} report={report} />
			</div>
		</details>
	);
}

/** A route another route's answer led to comes right after it: Cloudflare, then the host it named. */
function withNextHops(entries: RouteEntry[]): RouteEntry[] {
	const named = (entry: RouteEntry) => entry.route.namedBy !== null && entries.some((other) => other.route.id === entry.route.namedBy!.routeId);
	const ordered: RouteEntry[] = [];
	const place = (entry: RouteEntry) => {
		ordered.push(entry);
		for (const hop of entries.filter((other) => other.route.namedBy?.routeId === entry.route.id)) place(hop);
	};
	for (const entry of entries.filter((candidate) => !named(candidate))) place(entry);
	return ordered;
}

/** One reported target: its role for the case and every provider its reports went to. */
function TargetGroup({ reports, caseId }: { reports: SubmissionReport[]; caseId?: string }) {
	const [first] = reports;
	const retracted = reports.every((report) => report.status === "canceled");
	const entries = withNextHops(rankedRoutes(reports));
	const owners = [...new Set(reports.filter((report) => caseId !== undefined && report.submissionId !== null && String(report.submissionId) !== caseId).map((report) => String(report.submissionId)))];
	const url = first!.subject === "payload_host" ? first!.routes[0]?.observedUrls[0] : undefined;
	// The next step of each site the group's reports escalate.
	const siteSteps = retracted ? [] : nextPerTarget(reports.flatMap((report) => report.siteEscalation.map((step) => ({ ...step, report }))));
	const latestCheck = retracted
		? undefined
		: reports
			.flatMap((report) => (report.latestCheck ? [{ state: report.latestCheck.state, checkedAt: new Date(report.latestCheck.checkedAt) }] : []))
			.sort((a, b) => b.checkedAt.getTime() - a.checkedAt.getTime())[0];
	const targetTakenDown = latestCheck !== undefined && TAKEN_DOWN_STATES.includes(latestCheck.state);
	return (
		<section className={cn("space-y-2", retracted && "opacity-75")}>
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-0.5">
				<h3 className="flex min-w-0 flex-wrap items-center gap-2 text-base font-semibold">
					<span className={cn("break-all", retracted && "line-through text-muted-foreground")}>{targetName(first!)}</span>
					<span className="rounded-md border bg-background px-1.5 py-px text-[11px] font-medium text-muted-foreground">{subjectLabel(first!)}</span>
					{retracted ? (
						<span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-px text-[11px] font-medium text-amber-800">
							Retracted · false positive
						</span>
					) : null}
					{latestCheck ? (
						targetTakenDown ? (
							<span title={`Checked ${shortUtc(latestCheck.checkedAt)} UTC`} className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-px text-[11px] font-medium text-emerald-800">
								<span className="size-1.5 rounded-full bg-current" aria-hidden />
								Taken down · {SITE_STATE_LABEL[latestCheck.state]}
							</span>
						) : (
							<span title={`Checked ${shortUtc(latestCheck.checkedAt)} UTC`} className={cn("rounded-md border bg-background px-1.5 py-px text-[11px] font-medium", latestCheck.state === "online" ? "border-red-200 text-red-700" : "text-muted-foreground")}>
								{SITE_STATE_LABEL[latestCheck.state]} · {shortUtc(latestCheck.checkedAt)} UTC
							</span>
						)
					) : null}
				</h3>
				<span className="text-xs text-muted-foreground">
					{plural(entries.length, "report")}
					{url ? <> · serves <span className="break-all font-mono">{new URL(url).pathname}</span></> : null}
					{owners.length ? <> · reported for <CaseLinks ids={owners} /></> : null}
				</span>
			</div>
			<Card className="@container overflow-hidden">
				{entries.length ? entries.map((entry) => <RouteRow key={String(entry.route.id)} entry={entry} />) : <p className="px-4 py-3 text-sm text-muted-foreground">No provider has been contacted yet.</p>}
				{siteSteps.map(({ report, ...step }) => (
					<div key={`${step.targetId}:${step.key}`} className="border-t px-4 py-3">
						<PlannedStep step={step} text={plannedStepText(step, undefined, report.createdAt)} now={report.viewedAt} reference={report.createdAt} />
					</div>
				))}
			</Card>
		</section>
	);
}

/**
 * Reports tab: the takedown status of the whole case first, then each
 * reported target (the site, a payload host it led to) with one row per
 * provider. Read-only: a case page is public.
 */
export function SubmissionReports({
	reports,
	caseId,
	investigation,
	submittedHost,
	watchFollowUps,
}: {
	reports: SubmissionReport[];
	caseId?: string;
	investigation?: Investigation;
	submittedHost?: string | null;
	watchFollowUps?: readonly WatchFollowUp[];
}) {
	if (reports.length === 0) return <div className="py-10 text-center text-muted-foreground">No reports yet.</div>;
	const activeReports = reports.filter((report) => report.status !== "canceled");
	const summaryReports = activeReports.length > 0 ? activeReports : reports;
	const groups = new Map<string, SubmissionReport[]>();
	for (const report of reports) groups.set(targetName(report), [...(groups.get(targetName(report)) ?? []), report]);
	const orderedGroups = [...groups].sort(([, a], [, b]) => Number(a.every((r) => r.status === "canceled")) - Number(b.every((r) => r.status === "canceled")));
	return (
		<div className="space-y-6">
			<Summary reports={summaryReports} caseId={caseId} investigation={investigation} submittedHost={submittedHost} watchFollowUps={watchFollowUps} />
			{orderedGroups.map(([name, group]) => <TargetGroup key={name} reports={group} caseId={caseId} />)}
		</div>
	);
}
