"use client";

import type { ReactNode } from "react";
import { Check, Copy, ExternalLink, Flag, Mail, Send, ShieldAlert, Undo2, X } from "lucide-react";

import { useCopy } from "@/components/useCopy";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import type { DraftedMailView } from "@/lib/abuse/approval/drafted_mail";
import type { MalwareProofHoldView } from "@/lib/abuse/approval/malware_proof";
import type { OpenEscalationStep, UpcomingEscalationStep } from "@/lib/abuse/escalation/manual";
import { groupOpenSteps } from "@/lib/abuse/escalation/step_groups";
import { payloadLookupUrl } from "@/lib/malware/payload_evidence";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { DraftEditor, ErrorLine, useOperatorAction } from "../DraftedMail";
import { UpcomingSteps } from "./UpcomingSteps";

const KIND_LABEL: Record<string, string> = {
	upstream: "BGP-connected network",
	cert: "National CERT",
	dsa_notice: "DSA notice to the host",
	complaint: "Criminal complaint",
	supplement: "Supplement",
	preservation_notice: "Preservation notice",
	brand_report: "Brand report",
	brand_supplement: "Brand supplement",
	sharing_report: "Campaign shared with a CERT",
	sharing_supplement: "Campaign update to a CERT",
};

function ContextLink({ href, label }: { href: string; label: string }) {
	return <a href={href} className="text-primary underline-offset-4 hover:underline">{label}</a>;
}

/** One mail waiting: whom it goes to and why at a glance; the mail itself opens to be read, edited and approved. */
function MailCard({ mail }: { mail: DraftedMailView }) {
	return (
		<Card>
			<CardHeader className="gap-1.5 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-base">
					<Mail className="h-4 w-4" />
					{KIND_LABEL[mail.kind] ?? mail.kind}
					{mail.target && <Badge variant="secondary" className="font-mono">{mail.target}</Badge>}
				</CardTitle>
				<p className="break-words text-sm">To <span className="font-medium">{mail.recipientLabel}</span> &lt;{mail.recipient}&gt;</p>
				{mail.reason && <CardDescription className="break-words">{mail.reason}</CardDescription>}
				<CardDescription>
					Drafted {formatUtcDateTime(mail.createdAt)}
					{" · "}<ContextLink href={mail.context.href} label={mail.context.label === "campaign" ? "Open campaign (attachments)" : "Open case"} />
				</CardDescription>
			</CardHeader>
			<CardContent>
				<details className="group rounded-md border bg-muted/30">
					<summary className="cursor-pointer px-3 py-2 text-sm"><span className="font-medium">Review and approve</span> <span className="text-muted-foreground">· {mail.subject}</span></summary>
					<div className="border-t bg-background p-3">
						<DraftEditor mail={mail} />
					</div>
				</details>
			</CardContent>
		</Card>
	);
}

/** Settling steps, after the steps' own tools (`children`): one step, or a group of them, each on its own (`operatorBatch`). */
function StepActions({ steps, filed, scope, action, children }: { steps: OpenEscalationStep[]; filed?: string; scope?: string; action?: ReturnType<typeof useOperatorAction>; children?: ReactNode }) {
	const own = useOperatorAction();
	const { busy, error, run } = action ?? own;
	const settle = (resolution: "filed" | "dismissed") => run("/api/operator/escalation-steps", { resolution, eventIds: steps.map((step) => step.eventId) });
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				{children}
				{filed && <Button size="sm" disabled={busy} onClick={() => settle("filed")}><Check />{filed}</Button>}
				<Button size="sm" variant="ghost" disabled={busy} onClick={() => settle("dismissed")}><X />Dismiss{scope}</Button>
			</div>
			<ErrorLine error={error} />
		</div>
	);
}

function IcannCard({ step }: { step: OpenEscalationStep }) {
	const { copied, copy } = useCopy();
	return (
		<Card>
			<CardHeader className="gap-1 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-base">
					<Flag className="h-4 w-4" />ICANN complaint against {step.registrar ?? "the registrar"}
					<Badge variant="secondary" className="font-mono">{step.target}</Badge>
				</CardTitle>
				<CardDescription>
					Prepared {formatUtcDateTime(step.at)} · <ContextLink href={step.caseHref} label="Open case" />
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				<ol className="list-decimal space-y-1 pl-5 text-sm">
					<li>Check that {step.registrar ?? "the registrar"} is the ICANN-accredited registrar of {step.target}, not a reseller (lookup.icann.org).</li>
					<li>Open ICANN&apos;s form and choose &quot;Abuse/DNS Abuse (Registrar)&quot;; ICANN takes no complaints by mail.</li>
					<li>Paste the text below and attach the screenshots from the case.</li>
				</ol>
				<label className="block space-y-1">
					<span className="text-xs font-medium text-muted-foreground">Complaint text (read-only, copy it into the form)</span>
					<Textarea readOnly value={step.text ?? ""} className="max-h-[60vh] [field-sizing:content] font-mono text-xs leading-relaxed" />
				</label>
				<StepActions steps={[step]} filed="Mark as filed">
					<Button size="sm" variant="outline" onClick={() => copy(step.text ?? "")}>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy text"}</Button>
					{step.formUrl && <Button size="sm" variant="outline" asChild><a href={step.formUrl} target="_blank" rel="noreferrer"><ExternalLink />Open ICANN form</a></Button>}
				</StepActions>
			</CardContent>
		</Card>
	);
}

function RetractionCard({ step }: { step: OpenEscalationStep }) {
	const { copied, copy } = useCopy();
	return (
		<Card>
			<CardHeader className="gap-1 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-base">
					<Undo2 className="h-4 w-4" />Withdraw the report at {step.provider ?? "the provider"}
					<Badge variant="secondary" className="font-mono">{step.target}</Badge>
				</CardTitle>
				<CardDescription>
					The case was retracted as a false positive, and {step.provider ?? "this provider"} takes no message about a filed report. Tell it by hand{step.contact ? <> ({step.contact})</> : null}. Since {formatUtcDateTime(step.at)} · <ContextLink href={step.caseHref} label="Open case" />
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				<label className="block space-y-1">
					<span className="text-xs font-medium text-muted-foreground">Retraction text (read-only, copy it)</span>
					<Textarea readOnly value={step.text ?? ""} className="max-h-[60vh] [field-sizing:content] font-mono text-xs leading-relaxed" />
				</label>
				<StepActions steps={[step]} filed="Mark as sent">
					<Button size="sm" variant="outline" onClick={() => copy(step.text ?? "")}>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy text"}</Button>
				</StepActions>
			</CardContent>
		</Card>
	);
}

const STEP_CARDS = { icann_complaint: IcannCard, decision: DecisionCard, retraction: RetractionCard } satisfies Record<OpenEscalationStep["kind"], (props: { step: OpenEscalationStep }) => ReactNode>;

function DecisionCard({ step }: { step: OpenEscalationStep }) {
	return (
		<Card>
			<CardHeader className="gap-1 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-base">
					<Flag className="h-4 w-4" />Still online after every escalation
					<Badge variant="secondary" className="font-mono">{step.target}</Badge>
				</CardTitle>
				<CardDescription>
					Two weeks after the first report the site still serves what was reported, and nothing automatic is left. Consider a criminal referral of its campaign. Since {formatUtcDateTime(step.at)}.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<StepActions steps={[step]}>
					<Button size="sm" variant="outline" asChild><a href={step.caseHref}><ExternalLink />Open case</a></Button>
				</StepActions>
			</CardContent>
		</Card>
	);
}

/** One site of a decision group: its case, since when, and its own Dismiss. */
function DecisionMember({ step, refusal }: { step: OpenEscalationStep; refusal?: string }) {
	const action = useOperatorAction();
	return (
		<li className="flex flex-col gap-1.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
			<div className="min-w-0 space-y-1">
				<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
					<Badge variant="secondary" className="max-w-full truncate font-mono">{step.target}</Badge>
					<ContextLink href={step.caseHref} label="Open case" />
					<span>since {formatUtcDateTime(step.at)}</span>
				</div>
				<ErrorLine error={action.error ?? refusal} />
			</div>
			<Button size="sm" variant="ghost" className="self-start sm:self-auto" disabled={action.busy} onClick={() => action.run("/api/operator/escalation-steps", { resolution: "dismissed", eventIds: [step.eventId] })}><X />Dismiss</Button>
		</li>
	);
}

/** Every site still online after its whole ladder, as one decision: each site with its case, Dismiss for all or one. */
function DecisionGroupCard({ steps }: { steps: OpenEscalationStep[] }) {
	const action = useOperatorAction();
	return (
		<Card>
			<CardHeader className="gap-1 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-base">
					<Flag className="h-4 w-4" />Still online after every escalation
					<Badge variant="outline" className="tabular-nums">{steps.length} sites</Badge>
				</CardTitle>
				<CardDescription>
					Two weeks after the first report these sites still serve what was reported, and nothing automatic is left. Consider a criminal referral of their campaigns.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				<ul className="divide-y rounded-md border bg-muted/30">
					{steps.map((step) => <DecisionMember key={step.eventId} step={step} refusal={action.failures.get(step.eventId)} />)}
				</ul>
				<StepActions steps={steps} scope={` all (${steps.length})`} action={action} />
			</CardContent>
		</Card>
	);
}

function MalwareProofCard({ hold }: { hold: MalwareProofHoldView }) {
	const { busy, error, run } = useOperatorAction();
	const url = `/api/operator/malware-proof/${hold.reportId}`;
	return (
		<Card>
			<CardHeader className="gap-1.5 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-base">
					<ShieldAlert className="h-4 w-4" />
					Malware report held for proof
					{hold.target && <Badge variant="secondary" className="font-mono">{hold.target}</Badge>}
				</CardTitle>
				<p className="break-words text-sm">{hold.reason}</p>
				<CardDescription>
					Held {formatUtcDateTime(hold.heldAt)}
					{hold.lastCheckedAt && <> · Last checked {formatUtcDateTime(hold.lastCheckedAt)} ({hold.checkCount})</>}
					{hold.nextCheckAt && <> · Next check {formatUtcDateTime(hold.nextCheckAt)}</>}
					{" · "}<ContextLink href={hold.caseHref} label="Open case" />
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				{hold.payloads.length > 0 && (
					<ul className="space-y-1 text-xs text-muted-foreground">
						{hold.payloads.map((payload) => (
							<li key={payload.sha256} className="break-all">
								{payload.fileName ? <span className="font-medium text-foreground">{payload.fileName}</span> : null}
								{payload.fileName ? " · " : null}
								<a href={payloadLookupUrl(payload.sha256)} target="_blank" rel="noreferrer" className="font-mono text-primary underline-offset-4 hover:underline">
									{payload.sha256}
								</a>
							</li>
						))}
					</ul>
				)}
				<div className="space-y-2">
					<div className="flex flex-wrap items-center gap-2">
						<Button size="sm" disabled={busy} onClick={() => run(url, { action: "bypass" })}>
							<Send />Send anyway (bypass malware proof)
						</Button>
						<Button size="sm" variant="ghost" disabled={busy} onClick={() => run(url, { action: "dismiss" })}>
							<X />Dismiss
						</Button>
					</div>
					<ErrorLine error={error} />
				</div>
			</CardContent>
		</Card>
	);
}

export function ApprovalsClient({ malwareHolds, mails, steps, upcoming, now }: { malwareHolds: MalwareProofHoldView[]; mails: DraftedMailView[]; steps: OpenEscalationStep[]; upcoming: UpcomingEscalationStep[]; now: string }) {
	return (
		<div className="space-y-8">
			{malwareHolds.length > 0 && (
				<section className="space-y-3">
					<h2 className="text-lg font-semibold">Malware reports waiting for third-party proof <span className="text-muted-foreground">({malwareHolds.length})</span></h2>
					{malwareHolds.map((hold) => <MalwareProofCard key={hold.reportId} hold={hold} />)}
				</section>
			)}
			{mails.length > 0 && (
				<section className="space-y-3">
					<h2 className="text-lg font-semibold">Mails waiting for your approval <span className="text-muted-foreground">({mails.length})</span></h2>
					{mails.map((mail) => <MailCard key={mail.routeId} mail={mail} />)}
				</section>
			)}
			{steps.length > 0 && (
				<section className="space-y-3">
					<h2 className="text-lg font-semibold">Steps only you can take <span className="text-muted-foreground">({steps.length})</span></h2>
					{groupOpenSteps(steps).map(({ key, steps: group }) => {
						if (group.length > 1) return <DecisionGroupCard key={key} steps={group} />;
						const [step] = group as [OpenEscalationStep];
						const StepCard = STEP_CARDS[step.kind];
						return <StepCard key={key} step={step} />;
					})}
				</section>
			)}
			{upcoming.length > 0 && <UpcomingSteps steps={upcoming} now={now} />}
		</div>
	);
}
