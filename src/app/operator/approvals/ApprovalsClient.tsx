"use client";

import { useMemo, useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink, Flag, Mail, Send, ShieldAlert, Undo2, X } from "lucide-react";

import { SearchInput } from "@/components/SearchInput";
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
import { SegmentedFilter } from "../OperatorUI";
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

type SectionFilter = "all" | "malware" | "mails" | "steps" | "upcoming";

function ContextLink({ href, label }: { href: string; label: string }) {
	return <a href={href} className="text-primary underline-offset-4 hover:underline">{label}</a>;
}

/** One mail waiting: whom it goes to and why at a glance; the mail itself opens to be read, edited and approved. */
function MailCard({ mail }: { mail: DraftedMailView }) {
	return (
		<Card className="min-w-0 overflow-hidden shadow-2xs">
			<CardHeader className="gap-1.5 p-4 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
					<Mail className="size-4 shrink-0 text-muted-foreground" />
					<span>{KIND_LABEL[mail.kind] ?? mail.kind}</span>
					{mail.target && <Badge variant="secondary" className="max-w-full truncate font-mono">{mail.target}</Badge>}
				</CardTitle>
				<p className="min-w-0 break-words text-sm">
					To <span className="font-medium">{mail.recipientLabel}</span> &lt;{mail.recipient}&gt;
				</p>
				{mail.reason && <CardDescription className="min-w-0 break-words text-xs">{mail.reason}</CardDescription>}
				<CardDescription className="text-xs">
					Drafted {formatUtcDateTime(mail.createdAt)}
					{" · "}<ContextLink href={mail.context.href} label={mail.context.label === "campaign" ? "Open campaign (attachments)" : "Open case"} />
				</CardDescription>
			</CardHeader>
			<CardContent className="min-w-0 p-4 pt-0">
				<details className="group min-w-0 overflow-hidden rounded-lg border bg-muted/25">
					<summary className="cursor-pointer truncate px-3 py-2 text-xs">
						<span className="font-medium text-foreground">Review and approve</span>{" "}
						<span className="text-muted-foreground">· {mail.subject}</span>
					</summary>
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
				{filed && <Button size="sm" disabled={busy} onClick={() => settle("filed")}><Check className="size-3.5" />{filed}</Button>}
				<Button size="sm" variant="ghost" disabled={busy} onClick={() => settle("dismissed")}><X className="size-3.5" />Dismiss{scope}</Button>
			</div>
			<ErrorLine error={error} />
		</div>
	);
}

function IcannCard({ step }: { step: OpenEscalationStep }) {
	const { copied, copy } = useCopy();
	return (
		<Card className="min-w-0 overflow-hidden shadow-2xs">
			<CardHeader className="gap-1 p-4 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
					<Flag className="size-4 shrink-0 text-muted-foreground" />
					<span>ICANN complaint against {step.registrar ?? "the registrar"}</span>
					<Badge variant="secondary" className="max-w-full truncate font-mono">{step.target}</Badge>
				</CardTitle>
				<CardDescription className="text-xs">
					Prepared {formatUtcDateTime(step.at)} · <ContextLink href={step.caseHref} label="Open case" />
				</CardDescription>
			</CardHeader>
			<CardContent className="min-w-0 space-y-3 p-4 pt-0">
				<ol className="list-decimal space-y-1 pl-5 text-xs leading-relaxed text-muted-foreground">
					<li>Check that {step.registrar ?? "the registrar"} is the ICANN-accredited registrar of {step.target}, not a reseller (lookup.icann.org).</li>
					<li>Open ICANN&apos;s form and choose &quot;Abuse/DNS Abuse (Registrar)&quot;; ICANN takes no complaints by mail.</li>
					<li>Paste the text below and attach the screenshots from the case.</li>
				</ol>
				<label className="block space-y-1">
					<span className="text-xs font-medium text-muted-foreground">Complaint text (read-only, copy it into the form)</span>
					<Textarea readOnly value={step.text ?? ""} className="max-h-[60vh] [field-sizing:content] font-mono text-xs leading-relaxed" />
				</label>
				<StepActions steps={[step]} filed="Mark as filed">
					<Button size="sm" variant="outline" onClick={() => copy(step.text ?? "")}>{copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{copied ? "Copied" : "Copy text"}</Button>
					{step.formUrl && <Button size="sm" variant="outline" asChild><a href={step.formUrl} target="_blank" rel="noreferrer"><ExternalLink className="size-3.5" />Open ICANN form</a></Button>}
				</StepActions>
			</CardContent>
		</Card>
	);
}

function RetractionCard({ step }: { step: OpenEscalationStep }) {
	const { copied, copy } = useCopy();
	return (
		<Card className="min-w-0 overflow-hidden shadow-2xs">
			<CardHeader className="gap-1 p-4 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
					<Undo2 className="size-4 shrink-0 text-muted-foreground" />
					<span>Withdraw the report at {step.provider ?? "the provider"}</span>
					<Badge variant="secondary" className="max-w-full truncate font-mono">{step.target}</Badge>
				</CardTitle>
				<CardDescription className="min-w-0 break-words text-xs">
					The case was retracted as a false positive, and {step.provider ?? "this provider"} takes no message about a filed report. Tell it by hand{step.contact ? <> ({step.contact})</> : null}. Since {formatUtcDateTime(step.at)} · <ContextLink href={step.caseHref} label="Open case" />
				</CardDescription>
			</CardHeader>
			<CardContent className="min-w-0 space-y-3 p-4 pt-0">
				<label className="block space-y-1">
					<span className="text-xs font-medium text-muted-foreground">Retraction text (read-only, copy it)</span>
					<Textarea readOnly value={step.text ?? ""} className="max-h-[60vh] [field-sizing:content] font-mono text-xs leading-relaxed" />
				</label>
				<StepActions steps={[step]} filed="Mark as sent">
					<Button size="sm" variant="outline" onClick={() => copy(step.text ?? "")}>{copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{copied ? "Copied" : "Copy text"}</Button>
				</StepActions>
			</CardContent>
		</Card>
	);
}

const STEP_CARDS = { icann_complaint: IcannCard, decision: DecisionCard, retraction: RetractionCard } satisfies Record<OpenEscalationStep["kind"], (props: { step: OpenEscalationStep }) => ReactNode>;

function DecisionCard({ step }: { step: OpenEscalationStep }) {
	return (
		<Card className="min-w-0 overflow-hidden shadow-2xs">
			<CardHeader className="gap-1 p-4 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
					<Flag className="size-4 shrink-0 text-muted-foreground" />
					<span>Still online after every escalation</span>
					<Badge variant="secondary" className="max-w-full truncate font-mono">{step.target}</Badge>
				</CardTitle>
				<CardDescription className="text-xs">
					Two weeks after the first report the site still serves what was reported, and nothing automatic is left. Consider a criminal referral of its campaign. Since {formatUtcDateTime(step.at)}.
				</CardDescription>
			</CardHeader>
			<CardContent className="p-4 pt-0">
				<StepActions steps={[step]}>
					<Button size="sm" variant="outline" asChild><a href={step.caseHref}><ExternalLink className="size-3.5" />Open case</a></Button>
				</StepActions>
			</CardContent>
		</Card>
	);
}

/** One site of a decision group: its case, since when, and its own Dismiss. */
function DecisionMember({ step, refusal }: { step: OpenEscalationStep; refusal?: string }) {
	const action = useOperatorAction();
	return (
		<li className="flex min-w-0 flex-col gap-1.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
			<div className="min-w-0 space-y-1">
				<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
					<Badge variant="secondary" className="max-w-full truncate font-mono">{step.target}</Badge>
					<ContextLink href={step.caseHref} label="Open case" />
					<span>since {formatUtcDateTime(step.at)}</span>
				</div>
				<ErrorLine error={action.error ?? refusal} />
			</div>
			<Button size="sm" variant="ghost" className="self-start sm:self-auto" disabled={action.busy} onClick={() => action.run("/api/operator/escalation-steps", { resolution: "dismissed", eventIds: [step.eventId] })}><X className="size-3.5" />Dismiss</Button>
		</li>
	);
}

/** Every site still online after its whole ladder, as one decision: each site with its case, Dismiss for all or one. */
function DecisionGroupCard({ steps }: { steps: OpenEscalationStep[] }) {
	const action = useOperatorAction();
	return (
		<Card className="min-w-0 overflow-hidden shadow-2xs">
			<CardHeader className="gap-1 p-4 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
					<Flag className="size-4 shrink-0 text-muted-foreground" />
					<span>Still online after every escalation</span>
					<Badge variant="outline" className="tabular-nums">{steps.length} sites</Badge>
				</CardTitle>
				<CardDescription className="text-xs">
					Two weeks after the first report these sites still serve what was reported, and nothing automatic is left. Consider a criminal referral of their campaigns.
				</CardDescription>
			</CardHeader>
			<CardContent className="min-w-0 space-y-3 p-4 pt-0">
				<ul className="divide-y rounded-lg border bg-muted/25">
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
		<Card className="min-w-0 overflow-hidden shadow-2xs">
			<CardHeader className="gap-1.5 p-4 pb-3">
				<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
					<ShieldAlert className="size-4 shrink-0 text-amber-600" />
					<span>Malware report held for proof</span>
					{hold.target && <Badge variant="secondary" className="max-w-full truncate font-mono">{hold.target}</Badge>}
				</CardTitle>
				<p className="min-w-0 break-words text-sm">{hold.reason}</p>
				<CardDescription className="text-xs">
					Held {formatUtcDateTime(hold.heldAt)}
					{hold.lastCheckedAt && <> · Last checked {formatUtcDateTime(hold.lastCheckedAt)} ({hold.checkCount})</>}
					{hold.nextCheckAt && <> · Next check {formatUtcDateTime(hold.nextCheckAt)}</>}
					{" · "}<ContextLink href={hold.caseHref} label="Open case" />
				</CardDescription>
			</CardHeader>
			<CardContent className="min-w-0 space-y-3 p-4 pt-0">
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
							<Send className="size-3.5" />Send anyway (bypass proof)
						</Button>
						<Button size="sm" variant="ghost" disabled={busy} onClick={() => run(url, { action: "dismiss" })}>
							<X className="size-3.5" />Dismiss
						</Button>
					</div>
					<ErrorLine error={error} />
				</div>
			</CardContent>
		</Card>
	);
}

function matchesQuery(fields: Array<string | undefined | null>, query: string): boolean {
	if (!query) return true;
	const q = query.toLowerCase();
	return fields.some((field) => field?.toLowerCase().includes(q));
}

export function ApprovalsClient({
	malwareHolds,
	mails,
	steps,
	upcoming,
	now,
}: {
	malwareHolds: MalwareProofHoldView[];
	mails: DraftedMailView[];
	steps: OpenEscalationStep[];
	upcoming: UpcomingEscalationStep[];
	now: string;
}) {
	const [section, setSection] = useState<SectionFilter>("all");
	const [search, setSearch] = useState("");
	const query = search.trim();

	const filteredHolds = useMemo(
		() =>
			malwareHolds.filter((hold) =>
				matchesQuery([hold.target, hold.reason, hold.reportId, ...hold.payloads.flatMap((p) => [p.fileName, p.sha256])], query),
			),
		[malwareHolds, query],
	);
	const filteredMails = useMemo(
		() =>
			mails.filter((mail) =>
				matchesQuery([mail.target, mail.recipient, mail.recipientLabel, mail.subject, mail.reason, KIND_LABEL[mail.kind]], query),
			),
		[mails, query],
	);
	const filteredSteps = useMemo(
		() =>
			steps.filter((step) =>
				matchesQuery([step.target, step.provider, step.registrar, step.contact, step.kind], query),
			),
		[steps, query],
	);
	const filteredUpcoming = useMemo(
		() =>
			upcoming.filter((step) =>
				matchesQuery([step.target, step.provider, step.to?.name, step.to?.address, step.step], query),
			),
		[upcoming, query],
	);

	const totalCount = malwareHolds.length + mails.length + steps.length + upcoming.length;
	const showHolds = (section === "all" || section === "malware") && filteredHolds.length > 0;
	const showMails = (section === "all" || section === "mails") && filteredMails.length > 0;
	const showSteps = (section === "all" || section === "steps") && filteredSteps.length > 0;
	const showUpcoming = (section === "all" || section === "upcoming") && filteredUpcoming.length > 0;
	const hasAnyVisible = showHolds || showMails || showSteps || showUpcoming;

	return (
		<div className="min-w-0 space-y-6">
			<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<SegmentedFilter
					value={section}
					onChange={setSection}
					ariaLabel="Filter approval sections"
					options={[
						{ value: "all", label: "All", count: totalCount },
						...(malwareHolds.length > 0 ? [{ value: "malware" as const, label: "Malware holds", count: malwareHolds.length }] : []),
						...(mails.length > 0 ? [{ value: "mails" as const, label: "Mails", count: mails.length }] : []),
						...(steps.length > 0 ? [{ value: "steps" as const, label: "Manual steps", count: steps.length }] : []),
						...(upcoming.length > 0 ? [{ value: "upcoming" as const, label: "Upcoming", count: upcoming.length }] : []),
					]}
				/>
				<SearchInput
					value={search}
					onChange={setSearch}
					placeholder="Search target, recipient, provider, hash…"
					ariaLabel="Search approvals"
					shortcut
					className="w-full sm:w-80"
				/>
			</div>

			{!hasAnyVisible ? (
				<div className="rounded-xl border border-dashed bg-background py-12 text-center text-sm text-muted-foreground space-y-2">
					<p>{query ? `No approval items match “${query}”.` : "No items in this section."}</p>
					{(query || section !== "all") && (
						<button
							type="button"
							onClick={() => {
								setSearch("");
								setSection("all");
							}}
							className="text-xs font-medium text-primary underline underline-offset-4 hover:text-primary/80"
						>
							Clear filters
						</button>
					)}
				</div>
			) : (
				<div className="min-w-0 space-y-8">
					{showHolds && (
						<section className="min-w-0 space-y-3">
							<h2 className="text-base font-semibold tracking-tight">
								Malware reports awaiting third-party proof{" "}
								<span className="font-normal text-muted-foreground">({filteredHolds.length})</span>
							</h2>
							<div className="space-y-3">
								{filteredHolds.map((hold) => <MalwareProofCard key={hold.reportId} hold={hold} />)}
							</div>
						</section>
					)}
					{showMails && (
						<section className="min-w-0 space-y-3">
							<h2 className="text-base font-semibold tracking-tight">
								Drafted mails awaiting approval{" "}
								<span className="font-normal text-muted-foreground">({filteredMails.length})</span>
							</h2>
							<div className="space-y-3">
								{filteredMails.map((mail) => <MailCard key={mail.routeId} mail={mail} />)}
							</div>
						</section>
					)}
					{showSteps && (
						<section className="min-w-0 space-y-3">
							<h2 className="text-base font-semibold tracking-tight">
								Manual steps{" "}
								<span className="font-normal text-muted-foreground">({filteredSteps.length})</span>
							</h2>
							<div className="space-y-3">
								{groupOpenSteps(filteredSteps).map(({ key, steps: group }) => {
									if (group.length > 1) return <DecisionGroupCard key={key} steps={group} />;
									const [step] = group as [OpenEscalationStep];
									const StepCard = STEP_CARDS[step.kind];
									return <StepCard key={key} step={step} />;
								})}
							</div>
						</section>
					)}
					{showUpcoming && <UpcomingSteps steps={filteredUpcoming} now={now} />}
				</div>
			)}
		</div>
	);
}
