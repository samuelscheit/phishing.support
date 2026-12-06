"use client";

import { useState } from "react";
import { ChevronRight, Clock, ExternalLink, Send, SkipForward } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { UpcomingEscalationStep } from "@/lib/abuse/escalation/manual";
import { groupUpcomingSteps, groupWindow, upcomingStepId, upcomingWindow } from "@/lib/abuse/escalation/step_groups";
import { cn } from "@/lib/util/cn";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { ErrorLine, useOperatorAction } from "../DraftedMail";

const STEP_LABEL: Record<UpcomingEscalationStep["step"], string> = {
	follow_up: "Follow-up",
	next_contact: "Next contact",
	upstream: "BGP-connected network",
	oversight: "Oversight drafts",
	exhausted: "Your decision",
};

/** What the step does, in a line: to whom, or what it prepares. */
function what(step: UpcomingEscalationStep): string {
	const to = step.to ? `${step.to.name}${step.to.address !== step.to.name ? ` <${step.to.address}>` : ""}` : undefined;
	switch (step.step) {
		case "follow_up": return `${step.to && !step.to.address.includes("@") ? `Again through ${step.to.address}` : `Again to ${to ?? step.provider}`}, with proof the site still serves it`;
		case "next_contact": return `New report to ${to}, ${step.provider}'s next published contact`;
		case "upstream": return `Draft report to ${to}, BGP-connected to ${step.provider}, for your approval`;
		case "oversight": return "Drafts to the national CERT and an EU host's DSA notice, and the ICANN complaint, for your approval";
		case "exhausted": return "Nothing automatic is left: decide on a criminal referral";
	}
}

function StepTime({ step, now }: { step: UpcomingEscalationStep; now: string }) {
	return (
		<span title={formatUtcDateTime(step.at)} className={cn("inline-flex items-center gap-1 text-xs tabular-nums", step.due ? "text-amber-700" : "text-muted-foreground")}>
			<Clock className="h-3 w-3" aria-hidden />
			{upcomingWindow(step, now)}{step.advanced ? " · brought forward" : ""}
		</span>
	);
}

/**
 * Send now and Skip for one step or a whole group: each step is taken or
 * refused on its own (`operatorBatch`). Send now takes only the steps not
 * due yet: a due one goes out with its escalation's next run already, as the
 * backend says when asked.
 */
function StepActions({ steps, action, grouped = false }: { steps: UpcomingEscalationStep[]; action: ReturnType<typeof useOperatorAction>; grouped?: boolean }) {
	const pending = steps.filter((step) => !step.due);
	const post = (kind: "send_now" | "skip", chosen: UpcomingEscalationStep[]) => action.run("/api/operator/escalation-plan", { action: kind, steps: chosen.map((step) => ({ targetId: step.targetId, step: step.key })) });
	const count = (chosen: UpcomingEscalationStep[]) => (grouped && chosen.length > 0 ? ` (${chosen.length})` : "");
	return (
		<span className="flex gap-2">
			<Button size="sm" variant="outline" disabled={action.busy || pending.length === 0} onClick={() => post("send_now", pending)}><Send />Send now{count(pending)}</Button>
			<Button size="sm" variant="ghost" disabled={action.busy} onClick={() => post("skip", steps)}><SkipForward />Skip{count(steps)}</Button>
		</span>
	);
}

function CaseLink({ href }: { href: string }) {
	return <a href={href} className="inline-flex items-center gap-1 text-xs text-primary underline-offset-4 hover:underline"><ExternalLink className="h-3 w-3" />Case</a>;
}

function HoldNote({ step }: { step: UpcomingEscalationStep }) {
	return step.heldUntil ? <p className="text-xs text-muted-foreground">On hold until {formatUtcDateTime(step.heldUntil)}: the last check did not find the reported content.</p> : null;
}

/** One step alone: what it does, for which site, when, and its actions; its text lines up with the groups' beside their chevron. */
function StepRow({ step, now }: { step: UpcomingEscalationStep; now: string }) {
	const action = useOperatorAction();
	return (
		<li className="flex flex-col gap-2 py-3 pl-10 pr-4 sm:flex-row sm:items-start sm:justify-between">
			<div className="min-w-0 space-y-1">
				<div className="flex flex-wrap items-center gap-2 text-sm">
					<span className="font-medium">{STEP_LABEL[step.step]}</span>
					<span className="text-muted-foreground">{step.provider ?? "whole site"}</span>
					<Badge variant="secondary" className="max-w-full truncate font-mono">{step.target}</Badge>
					<CaseLink href={step.caseHref} />
				</div>
				<p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">{what(step)}</p>
				<HoldNote step={step} />
				<ErrorLine error={action.error} />
			</div>
			<div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
				<StepTime step={step} now={now} />
				<StepActions steps={[step]} action={action} />
			</div>
		</li>
	);
}

/** A site's row inside a group: the kind and recipient are the group's; its own time, as the group spans a day. */
function GroupMember({ step, now, refusal }: { step: UpcomingEscalationStep; now: string; refusal?: string }) {
	const action = useOperatorAction();
	return (
		<li className="flex flex-col gap-1.5 py-2 pl-10 pr-4 sm:flex-row sm:items-center sm:justify-between">
			<div className="min-w-0 space-y-1">
				<div className="flex flex-wrap items-center gap-2">
					<Badge variant="secondary" className="max-w-full truncate font-mono">{step.target}</Badge>
					<CaseLink href={step.caseHref} />
				</div>
				<HoldNote step={step} />
				<ErrorLine error={action.error ?? refusal} />
			</div>
			<div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
				<StepTime step={step} now={now} />
				<StepActions steps={[step]} action={action} />
			</div>
		</li>
	);
}

/**
 * Steps of one kind to one recipient on one day (or due), as one row: the
 * follow-ups of many sites at one registrar's mailbox. Send now and Skip act
 * on all of them (Send now on those not due yet); the row opens to each site, its case and its own actions.
 */
function GroupRow({ steps, now }: { steps: UpcomingEscalationStep[]; now: string }) {
	const action = useOperatorAction();
	const [open, setOpen] = useState(false);
	const [first] = steps as [UpcomingEscalationStep];
	const expanded = open || action.failures.size > 0;
	return (
		<li>
			<div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
				<button type="button" aria-expanded={expanded} onClick={() => setOpen(!expanded)} className="group flex min-w-0 items-start gap-2 text-left">
					<ChevronRight aria-hidden className={cn("mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform", expanded && "rotate-90")} />
					<span className="min-w-0 space-y-1">
						<span className="flex flex-wrap items-center gap-2 text-sm">
							<span className="font-medium">{STEP_LABEL[first.step]}</span>
							<span className="text-muted-foreground">{first.provider ?? "whole site"}</span>
							<Badge variant="outline" className="tabular-nums group-hover:bg-muted">{steps.length} sites</Badge>
						</span>
						<span className="block break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">{what(first)}</span>
					</span>
				</button>
				<div className="flex shrink-0 flex-wrap items-center gap-2 pl-6 sm:justify-end sm:pl-0">
					<span title={`${formatUtcDateTime(first.at)} – ${formatUtcDateTime(steps.at(-1)!.at)}`} className={cn("inline-flex items-center gap-1 text-xs tabular-nums", first.due ? "text-amber-700" : "text-muted-foreground")}>
						<Clock className="h-3 w-3" aria-hidden />
						{groupWindow(steps, now)}
					</span>
					<StepActions steps={steps} action={action} grouped />
				</div>
			</div>
			{action.error ? <div className="px-4 pb-2 pl-10"><ErrorLine error={action.error} /></div> : null}
			{expanded ? (
				<ul className="divide-y border-t bg-muted/30">
					{steps.map((step) => <GroupMember key={upcomingStepId(step)} step={step} now={now} refusal={action.failures.get(upcomingStepId(step))} />)}
				</ul>
			) : null}
		</li>
	);
}

/**
 * The next escalation step of every route and site still on a ladder,
 * soonest first, the steps of one kind to one recipient on one day grouped
 * (`groupUpcomingSteps`). Send now takes them right away (after the
 * check that the site still serves the reported content); Skip leaves them
 * out and moves on.
 */
export function UpcomingSteps({ steps, now }: { steps: UpcomingEscalationStep[]; now: string }) {
	const groups = groupUpcomingSteps(steps);
	return (
		<section className="min-w-0 space-y-3">
			<div className="space-y-1">
				<h2 className="text-base font-semibold tracking-tight">
					Upcoming escalation steps <span className="font-normal text-muted-foreground">({steps.length})</span>
				</h2>
				<p className="text-xs text-muted-foreground">Each goes out automatically when due if a re-check confirms the site is still online.</p>
			</div>
			<Card className="min-w-0 overflow-hidden p-0 shadow-2xs">
				<ul className="divide-y">
					{groups.map((group) => (group.steps.length === 1
						? <StepRow key={group.key} step={group.steps[0]!} now={now} />
						: <GroupRow key={group.key} steps={group.steps} now={now} />))}
				</ul>
			</Card>
		</section>
	);
}
