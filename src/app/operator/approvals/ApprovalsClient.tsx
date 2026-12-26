"use client";

import { useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, ArrowUpRight, CheckCircle2, Clock, ExternalLink, Gavel, Inbox, Mail, MessageSquare, RefreshCw, ShieldQuestion, Undo2, X } from "lucide-react";

import { formatMinutes } from "@/components/provider_stats/labels";
import { SearchInput } from "@/components/SearchInput";
import { Button } from "@/components/ui/button";
import type { OperatorInbox, OperatorTask } from "@/lib/abuse/approval/inbox";
import { cn } from "@/lib/util/cn";
import { plural } from "@/lib/util/values";
import { formatUtcDateTime, minutesBetween } from "@/lib/util/date_time";
import { DraftEditor, MAIL_KIND_LABEL } from "../DraftedMail";
import { OperatorPageHeader, SegmentedFilter } from "../OperatorUI";
import { ManualReview, ReferralReview } from "./EscalationReview";
import { CorrectionReview, MalwareReview, OwnershipReview, type Notice } from "./EvidenceReview";
import { ProviderReview } from "./ProviderReview";
import { UpcomingSteps } from "./UpcomingSteps";

const CATEGORIES = { all: "All tasks", correction: "Corrections", provider: "Providers", evidence: "Evidence", mail: "Drafts", escalation: "Escalations" } as const;
type Category = keyof typeof CATEGORIES;
type Workspace = "review" | "scheduled";

function describeTask(task: OperatorTask) {
	switch (task.kind) {
		case "correction":
			return { group: "correction", title: task.correction.status === "in_flight" ? "Verify correction" : "Retry correction", icon: Undo2, context: task.correction.provider };
		case "provider": {
			const question = task.route.kind === "question";
			const title = question ? "Provider question" : task.route.kind === "blocked" ? "Manual submission" : task.route.kind === "reply_receipt" ? "Verify reply" : "Verify receipt";
			return { group: "provider", title, icon: question ? MessageSquare : AlertCircle, context: task.route.provider, keywords: [task.route.routeId, task.route.reason] };
		}
		case "ownership":
			return { group: "evidence", title: "Verify ownership", icon: ShieldQuestion, context: task.ownership.brand };
		case "malware":
			return { group: "evidence", title: "Review malware evidence", icon: ShieldQuestion, context: "Independent proof missing", keywords: task.hold.payloads.flatMap((p) => [p.sha256, p.fileName]) };
		case "mail":
			return { group: "mail", title: MAIL_KIND_LABEL[task.mail.kind] ?? "Draft mail", icon: Mail, context: task.mail.recipientLabel, keywords: [task.mail.subject, task.mail.recipient] };
		case "manual":
			return task.step.kind === "retraction"
				? { group: "correction", title: "Send correction", icon: Undo2, context: task.step.provider ?? "Manual withdrawal", keywords: [task.step.contact] }
				: { group: "escalation", title: "ICANN complaint", icon: Gavel, context: task.step.registrar ?? "Registrar" };
		case "referral":
			return { group: "escalation", title: "Review referral", icon: Gavel,
				context: task.campaignId ? `Campaign #${task.campaignId}` : "Escalation exhausted",
				keywords: [...task.steps.map((step) => step.target), ...task.authorities.filter((recipient) => recipient.hasComplaint).flatMap((recipient) => [recipient.name, recipient.caseReference])] };
	}
}

function taskSummary(task: OperatorTask) {
	const { keywords, ...labels } = describeTask(task);
	const search = [task.target, labels.title, labels.context, task.key, ...(keywords ?? [])].join(" ").toLowerCase();
	return { task, search, ...labels };
}

function TaskPanel({ task, selected, notify }: { task: OperatorTask; selected: boolean; notify: (notice: Notice) => void }) {
	switch (task.kind) {
		case "provider": return <ProviderReview route={task.route} selected={selected} notify={notify} />;
		case "correction": return <CorrectionReview correction={task.correction} notify={notify} />;
		case "ownership": return <OwnershipReview review={task.ownership} />;
		case "malware": return <MalwareReview hold={task.hold} notify={notify} />;
		case "referral": return <ReferralReview task={task} />;
		case "manual": return <ManualReview step={task.step} />;
		case "mail": return <div className="space-y-4 text-sm">
			<p>To <strong>{task.mail.recipientLabel}</strong> &lt;{task.mail.recipient}&gt;</p>
			{task.mail.reason && <p className="text-muted-foreground">{task.mail.reason}</p>}
			{task.mail.context.label === "campaign" && <a className="inline-flex items-center gap-1 text-primary hover:underline" href={`${task.caseHref}#mail-${task.mail.routeId}`} target="_blank" rel="noreferrer">Review campaign attachments <ExternalLink className="size-3.5" /></a>}
			<DraftEditor mail={task.mail} />
		</div>;
	}
}

function taskName(task: OperatorTask) {
	return task.kind === "referral" && task.steps.length > 1 ? `${task.steps.length} sites still online` : task.target;
}

function Scheduled({ inbox, notify }: { inbox: OperatorInbox; notify: (notice: Notice) => void }) {
	const [query, setQuery] = useState("");
	const text = query.trim().toLowerCase();
	const visible = (fields: (string | undefined)[]) => fields.join(" ").toLowerCase().includes(text);
	const steps = inbox.scheduled.filter((step) => visible([step.target, step.provider, step.to?.name, step.to?.address, step.step]));
	const checks = inbox.checks.filter((hold) => visible([hold.target, hold.reportId, ...hold.payloads.flatMap((p) => [p.sha256, p.fileName])]));
	return <div className="space-y-5">
		<SearchInput value={query} onChange={setQuery} placeholder="Search scheduled work" ariaLabel="Search scheduled work" shortcut className="max-w-md" />
		{!checks.length && !steps.length && <p className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">{text ? "No scheduled work matches your search." : "No automatic checks or escalations scheduled."}</p>}
		{checks.length > 0 && <section className="space-y-2">
			<h2 className="font-semibold">Malware checks</h2>
			<p className="text-sm text-muted-foreground">These reports stay on hold while independent checks run.</p>
			{checks.map((hold) => <details key={hold.reportId} className="rounded-lg border bg-background p-4">
				<summary className="cursor-pointer text-sm"><span className="font-medium">{hold.target}</span> · {hold.checking ? "Checking now" : formatUtcDateTime(hold.nextCheckAt)}</summary>
				<div className="mt-4 space-y-3">
					<a className="text-sm text-primary hover:underline" href={hold.caseHref}>Open case</a>
					<MalwareReview hold={hold} notify={notify} />
				</div>
			</details>)}
		</section>}
		{steps.length > 0 && <UpcomingSteps steps={steps} now={inbox.now} />}
	</div>;
}

export function ApprovalsClient({ inbox }: { inbox: OperatorInbox }) {
	const router = useRouter();
	const [workspace, setWorkspace] = useState<Workspace>("review");
	const [category, setCategory] = useState<Category>("all");
	const [search, setSearch] = useState("");
	const [selection, setSelection] = useState<string>();
	const [visited, setVisited] = useState<Set<string>>(new Set());
	const [notice, notify] = useState<Notice>();
	const entries = inbox.tasks.map(taskSummary);
	const query = search.trim().toLowerCase();
	const shown = entries.filter((entry) => (category === "all" || category === entry.group) && entry.search.includes(query));
	const selected = shown.find(({ task }) => task.key === selection) ?? shown[0];
	const scheduled = inbox.checks.length + inbox.scheduled.length;
	const { metrics, now } = inbox;
	const age = (at: string) => formatMinutes(minutesBetween(at, now));

	// Keep edited panels mounted when switching tasks, applying a filter or
	// checking the schedule. The server still owns the latest task list.
	const remember = (key: string) => setVisited((current) => current.has(key) ? current : new Set([...current, key]));
	const choose = (key: string) => {
		setSelection(key);
		remember(key);
	};
	const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!selected || event.altKey || event.metaKey || event.ctrlKey) return;
		const index = shown.indexOf(selected);
		const last = shown.length - 1;
		const next = { ArrowDown: Math.min(last, index + 1), ArrowUp: Math.max(0, index - 1), Home: 0, End: last }[event.key];
		if (next === undefined) return;
		event.preventDefault();
		choose(shown[next]!.task.key);
		event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')[next]?.focus();
	};

	return <div className="min-w-0 space-y-5">
		<OperatorPageHeader title="Inbox"
			meta={<div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
				{metrics.oldestAt && <span>Oldest open task · {age(metrics.oldestAt)}</span>}
				{metrics.decisions > 0 && <span title="Elapsed time between opening a task and the recorded decision. Includes manual steps, provider reviews and mail decisions.">
					Median wait · {formatMinutes(metrics.medianMinutes)} across {plural(metrics.decisions, "decision", "decisions")} in 7 days
				</span>}
				{metrics.providerReview && <span title="Estimated from foreground interaction on provider reviews and replies over 7 days. Gaps between interactions count for at most a minute.">
					Active provider review · ~{metrics.providerReview.minutesPerCase} min per case ({metrics.providerReview.cases})
				</span>}
			</div>}
		/>
		<div className="flex min-w-0 items-center justify-between gap-2">
			<SegmentedFilter<Workspace> ariaLabel="Inbox view" value={workspace} onChange={setWorkspace} options={[
				{ value: "review", label: "Needs review", icon: <Inbox className="size-3.5" />, count: entries.length },
				{ value: "scheduled", label: "Scheduled", icon: <Clock className="size-3.5" />, count: scheduled },
			]} />
			<Button size="sm" variant="outline" onClick={() => router.refresh()} aria-label="Refresh inbox"><RefreshCw /><span className="hidden sm:inline">Refresh</span></Button>
		</div>
		{notice && <div role="status" className="flex items-center gap-2 rounded-lg border bg-background p-3 text-sm">
			<CheckCircle2 className="size-4 shrink-0" />
			<div className="flex-1">{notice.text} {notice.href && <a className="text-primary underline" href={notice.href}>Open existing report</a>}</div>
			<Button size="icon" variant="ghost" aria-label="Dismiss notice" onClick={() => notify(undefined)}><X /></Button>
		</div>}
		{workspace === "scheduled" && <Scheduled inbox={inbox} notify={notify} />}
		<div hidden={workspace !== "review"}>
			{!entries.length ? <div className="rounded-xl border border-dashed py-12 text-center">
				<CheckCircle2 className="mx-auto mb-2 size-6 text-muted-foreground" />
				<p className="font-medium">Nothing needs your review.</p>
				{scheduled > 0 && <button className="mt-2 text-sm text-primary hover:underline" onClick={() => setWorkspace("scheduled")}>View scheduled work</button>}
			</div> : <div className="grid min-w-0 overflow-hidden rounded-xl border bg-background shadow-2xs lg:grid-cols-[minmax(19rem,34%)_1fr]">
				<div className="min-w-0 border-b lg:border-r lg:border-b-0">
					<div className="flex flex-wrap gap-2 border-b p-3">
						<SearchInput value={search} onChange={setSearch} placeholder="Search inbox" ariaLabel="Search inbox" shortcut={workspace === "review"} className="min-w-32 flex-1" />
						<select aria-label="Filter by task type" value={category} onChange={(event) => setCategory(event.target.value as Category)} className="h-9 max-w-full rounded-lg border bg-background px-2 text-sm">
							{Object.entries(CATEGORIES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
						</select>
					</div>
					<div role="listbox" aria-label="Tasks needing review" onKeyDown={navigate} className="max-h-[34vh] divide-y overflow-y-auto overscroll-contain lg:max-h-[65vh]">
						{shown.map(({ task, title, icon: Icon, context, group }) => {
							const active = task.key === selected?.task.key;
							return <button key={task.key} role="option" aria-selected={active} tabIndex={active ? 0 : -1}
								onClick={() => choose(task.key)}
								className={cn("flex w-full min-w-0 items-start gap-2.5 border-l-[3px] p-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary",
									active ? "border-l-primary bg-primary/5" : "border-l-transparent hover:bg-muted/50")}>
								<Icon className={cn("mt-0.5 size-4 shrink-0", group === "correction" ? "text-destructive" : active ? "text-primary" : "text-muted-foreground")} />
								<span className="min-w-0 flex-1 space-y-0.5">
									<span className="flex items-center justify-between gap-2">
										<span className="truncate text-sm font-medium">{title}</span>
										<time className="shrink-0 text-xs tabular-nums text-muted-foreground" dateTime={task.at} title={formatUtcDateTime(task.at)}>{age(task.at)}</time>
									</span>
									<span className="block truncate text-sm">{taskName(task)}</span>
									<span className="block truncate text-xs text-muted-foreground">{context}</span>
								</span>
							</button>;
						})}
					</div>
					{!shown.length && <button onClick={() => { setSearch(""); setCategory("all"); }} className="p-3 text-sm text-primary hover:underline">Clear filters</button>}
				</div>
				<div className="min-w-0 p-4 sm:p-5">
					{!selected && <p className="text-sm text-muted-foreground">No tasks match these filters.</p>}
					{entries.map(({ task, title }) => {
						const active = task.key === selected?.task.key;
						if (!active && !visited.has(task.key)) return null;
						return <section key={task.key} hidden={!active} aria-label={title} onFocusCapture={() => remember(task.key)}>
							<div className="mb-4 space-y-2 border-b pb-4">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<h2 className="font-semibold">{title}</h2>
									<a className="inline-flex items-center gap-1 text-sm text-primary hover:underline" href={task.caseHref} target="_blank" rel="noreferrer">{(task.kind === "referral" && task.campaignId) || task.caseHref.startsWith("/operator/campaigns/") ? "Open campaign" : "Open case"}<ArrowUpRight className="size-4" /></a>
								</div>
								<p className="font-mono text-sm">{taskName(task)}</p>
								<p className="text-xs text-muted-foreground">Waiting since {formatUtcDateTime(task.at)}</p>
							</div>
							<TaskPanel task={task} selected={active && workspace === "review"} notify={notify} />
						</section>;
					})}
				</div>
			</div>}
		</div>
	</div>;
}
