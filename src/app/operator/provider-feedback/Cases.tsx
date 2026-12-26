import { ArrowUpRight } from "lucide-react";

import { formatMinutes, SITE_STATE_LABEL, VERDICT_LABEL } from "@/components/provider_stats/labels";
import { Pagination } from "@/components/provider_stats/PageShell";
import { Button } from "@/components/ui/button";
import { reportHref } from "@/lib/abuse/report_href";
import { protectionLabel } from "@/lib/liveness/protection";
import type { SelectedGroup } from "@/lib/provider_stats/feedback/review";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { plural } from "@/lib/util/values";
import { casesHref, feedbackPath, selectClass, topicLabel } from "./presentation";

type Entry = SelectedGroup["cases"][number];

function Time({ at }: { at: Date }) {
	return <time dateTime={at.toISOString()} className="block text-xs tabular-nums text-muted-foreground">{formatUtcDateTime(at)}</time>;
}

function evidence(value: Entry["initial"]) {
	if (!value) return "Contents unavailable";
	const parts: string[] = [];
	if ("text" in value && value.text) parts.push(value.exactUrl ? "Reported URL in text" : "Text");
	for (const [type, files] of Map.groupBy(value.files, (file) => file)) {
		parts.push(files.length === 1 ? type : `${type} × ${files.length}`);
	}
	return parts.join(" · ") || "No details recorded";
}

function latestObservation(check: NonNullable<Entry["latestCheck"]>, recurrenceAt?: Date) {
	if (check.content === "replaced") return protectionLabel.replaced;
	if (recurrenceAt) return protectionLabel.recurrence;
	if (check.content === "harmful") return "Harmful content confirmed";
	if (check.state === "removed") return "Removal unconfirmed";
	return SITE_STATE_LABEL[check.state];
}

function Checks({ entry }: { entry: Entry }) {
	const { latestCheck, removedAt, removalMinutes, alreadyRemoved, recurrenceAt } = entry;
	return (
		<div className="space-y-1">
			<dt className="font-medium">Independent checks</dt>
			{alreadyRemoved && <dd>Removal already observed at delivery</dd>}
			{removedAt && <dd>Removal observed after {formatMinutes(removalMinutes)}<Time at={removedAt} /></dd>}
			{latestCheck ? (
				<dd>Latest · {latestObservation(latestCheck, recurrenceAt)}<Time at={latestCheck.checkedAt} /></dd>
			) : <dd>No check after delivery</dd>}
		</div>
	);
}

function Correspondence({ entry }: { entry: Entry }) {
	if (!entry.questions.length) return <>No request recorded</>;
	const steps = [
		...entry.questions.map(({ at, topics }) => ({ at, label: topics.map((topic) => topicLabel[topic]).join(" · ") })),
		...entry.answers.map((answer) => ({ at: answer.sentAt, label: `Follow-up · ${evidence(answer)}` })),
	].sort((a, b) => a.at.getTime() - b.at.getTime());
	return (
		<>
			<ol className="space-y-1.5">
				{steps.map(({ at, label }, index) => <li key={index}>{label}<Time at={at} /></li>)}
			</ol>
			{entry.answers.length === 0 && <p>No sent follow-up recorded</p>}
		</>
	);
}

function Case({ entry }: { entry: Entry }) {
	const { submissionId, reportId, withdrawnAt } = entry;
	const decisionAt = entry.verdict === "needs_more_information" ? entry.questions.at(-1)?.at : entry.decisionAt;
	return (
		<article className="space-y-3 rounded-xl border bg-background p-4 text-sm">
			<header className="flex flex-wrap items-center justify-between gap-2">
				<h3 className="min-w-0">
					<a href={reportHref(entry)} className="inline-flex max-w-full items-center gap-1 font-semibold hover:underline">
						<span className="break-all">{submissionId ? `Case ${submissionId}` : `Report ${reportId}`}</span>
						<ArrowUpRight aria-hidden className="size-4 shrink-0" />
					</a>
				</h3>
				{withdrawnAt && <p className="font-medium text-destructive">Withdrawn as a false positive<Time at={withdrawnAt} /></p>}
			</header>
			<dl className={entry.group.siteTarget ? "grid gap-4 sm:grid-cols-2 lg:grid-cols-4" : "grid gap-4 sm:grid-cols-3"}>
				<div className="space-y-1">
					<dt className="font-medium">Original delivery</dt>
					<dd>{evidence(entry.initial)}<Time at={entry.sentAt} /></dd>
				</div>
				<div className="space-y-1">
					<dt className="font-medium">Evidence requested</dt>
					<dd className="space-y-1.5"><Correspondence entry={entry} /></dd>
				</div>
				<div className="space-y-1">
					<dt className="font-medium">Provider response</dt>
					<dd>{VERDICT_LABEL[entry.verdict]}{decisionAt && <Time at={decisionAt} />}</dd>
				</div>
				{entry.group.siteTarget && <Checks entry={entry} />}
			</dl>
		</article>
	);
}

function CaseFilters({ selected }: { selected: SelectedGroup }) {
	return (
		<form action={`${feedbackPath}#cases`} method="get" className="flex flex-col gap-2 sm:flex-row sm:items-end">
			<input type="hidden" name="group" value={selected.group.id} />
			<label className="grid min-w-0 gap-1 text-xs font-medium">
				Correspondence
				<select name="show" defaultValue={selected.show} className={selectClass}>
					<option value="all">All deliveries</option>
					<option value="requested">Asked for more</option>
					<option value="no-request">No request recorded</option>
					<option value="withdrawn">False-positive withdrawals</option>
					{selected.topics.map(({ topic }) => <option key={topic} value={topic}>{topicLabel[topic]}</option>)}
				</select>
			</label>
			{selected.change && (
				<label className="grid min-w-0 gap-1 text-xs font-medium">
					Delivery date
					<input type="hidden" name="change" value={selected.change} />
					<select name="period" defaultValue={selected.period} className={selectClass}>
						<option value="all">All dates</option>
						<option value="before">Before {selected.change}</option>
						<option value="after">On or after {selected.change}</option>
					</select>
				</label>
			)}
			<Button variant="outline" type="submit">Show cases</Button>
		</form>
	);
}

export function Cases({ selected }: { selected: SelectedGroup }) {
	return (
		<section id="cases" className="scroll-mt-32 space-y-3 sm:scroll-mt-20">
			<div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
				<h2 className="text-lg font-semibold tracking-tight">Comparable cases · {plural(selected.total, "delivery", "deliveries")}</h2>
				<CaseFilters selected={selected} />
			</div>
			<p className="text-sm text-muted-foreground">
				These filters show the full history of matching deliveries, up to withdrawal. They leave the first-week comparison unchanged.
			</p>
			{!selected.total && (
				<p className="rounded-xl border border-dashed bg-background p-6 text-sm">
					No deliveries match these filters.{" "}
					<a className="font-medium underline underline-offset-4" href={casesHref(selected, { period: "all", show: "all" })}>Show all cases</a>
				</p>
			)}
			{selected.cases.map((entry) => <Case key={String(entry.routeId)} entry={entry} />)}
			<Pagination page={selected.page} pageCount={selected.pageCount} href={(page) => casesHref(selected, { page })} />
		</section>
	);
}
