"use client";

import { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useCopy } from "@/components/useCopy";
import type { OperatorTask } from "@/lib/abuse/approval/inbox";
import type { OpenEscalationStep } from "@/lib/abuse/escalation/manual";
import { plural } from "@/lib/util/values";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { Confirmed, ErrorLine, useOperatorAction } from "../DraftedMail";
import { filingAction } from "../campaigns/filing_action";

export function ManualReview({ step }: { step: OpenEscalationStep }) {
	const action = useOperatorAction();
	const { copied, copy } = useCopy();
	const retracting = step.kind === "retraction";
	const settle = (resolution: "filed" | "dismissed") => action.run("/api/operator/escalation-steps", { resolution, eventIds: [step.eventId] });
	return (
		<div className="space-y-3 text-sm">
			{retracting ? (
				<p>This case was retracted as a false positive. Send the correction to {step.provider ?? "the provider"} manually{step.contact ? ` (${step.contact})` : ""}.</p>
			) : <ol className="list-decimal space-y-1 pl-5">
				<li>Check that {step.registrar ?? "the registrar"} is the accredited registrar of {step.target} at lookup.icann.org.</li>
				<li>Open ICANN’s form and choose “Abuse/DNS Abuse (Registrar)”.</li>
				<li>Paste the text below and attach the screenshots from the case.</li>
			</ol>}
			<label className="block space-y-1">
				<span className="text-xs font-medium text-muted-foreground">{retracting ? "Correction" : "Complaint"} text</span>
				<Textarea readOnly value={step.text ?? ""} className="max-h-[55vh] [field-sizing:content] font-mono text-xs leading-relaxed" />
			</label>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" variant="outline" onClick={() => copy(step.text ?? "")}>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy text"}</Button>
				{step.formUrl && !retracting && <Button size="sm" variant="outline" asChild><a href={step.formUrl} target="_blank" rel="noreferrer"><ExternalLink />Open ICANN form</a></Button>}
				<Button size="sm" disabled={action.busy} onClick={() => settle("filed")}>{retracting ? "Mark as sent" : "Mark as filed"}</Button>
				<Button size="sm" variant="ghost" disabled={action.busy} onClick={() => settle("dismissed")}>Dismiss</Button>
			</div>
			<ErrorLine error={action.error} />
		</div>
	);
}

/** Scope each action to the reviewed event ids. A regrouping is checked
 * again per event under the database lock, including partial refusals. */
export function ReferralReview({ task }: { task: Extract<OperatorTask, { kind: "referral" }> }) {
	const { authorities, campaignId, steps } = task;
	const [chosen, setChosen] = useState(authorities[0]?.id);
	const authority = authorities.find(({ id }) => id === chosen) ?? authorities[0];
	const action = useOperatorAction();
	const dismiss = (items: OpenEscalationStep[]) => action.run("/api/operator/escalation-steps", {
		resolution: "dismissed", eventIds: items.map((item) => item.eventId), campaignId,
	});
	return (
		<div className="space-y-4 text-sm">
			<p>Automatic escalation ended while the reported content was still online. Review the campaign before filing a complaint or supplement.</p>
			{authority && <div className="space-y-3 rounded-lg border bg-muted/30 p-3">
				<label className="block space-y-1">
					<span className="text-xs font-medium">Authority</span>
					<select value={authority.id} onChange={(event) => setChosen(event.target.value)} className="h-9 w-full min-w-0 rounded-md border bg-background px-2">
						{authorities.map((item) => <option key={item.id} value={item.id}>{item.name}{item.hasComplaint ? ` · ${item.reported} filed` : ""}</option>)}
					</select>
				</label>
				<p className="tabular-nums">{plural(authority.reported, "site", "sites")} filed · {authority.newSites} new{authority.caseReference && <> · {authority.caseReference}</>}</p>
				<Button variant="outline" size="sm" asChild>
					<a href={authority.href}>{filingAction(authority).label}<ExternalLink /></a>
				</Button>
				{authority.pending && <p className="text-xs text-muted-foreground">Pending sites are excluded from both counts.</p>}
			</div>}
			{!campaignId && <p className="text-muted-foreground">No campaign is linked to this site. Review the case individually.</p>}
			<ul className="divide-y rounded-lg border">
				{steps.map((step) => <li key={step.eventId} className="flex flex-wrap items-center justify-between gap-2 p-3">
					<div className="min-w-0">
						<a href={step.caseHref} className="font-medium text-primary hover:underline">{step.target}</a>
						<p className="text-xs text-muted-foreground">Since {formatUtcDateTime(step.at)}</p>
						<ErrorLine error={action.failures.get(step.eventId)} />
					</div>
					<Button size="sm" variant="ghost" disabled={action.busy} onClick={() => dismiss([step])}>Dismiss</Button>
				</li>)}
			</ul>
			{campaignId && steps.length > 1 && <Confirmed
				trigger={<Button size="sm" disabled={action.busy} variant="outline">Dismiss {steps.length} decisions</Button>}
				title="Dismiss these decisions?"
				description={<p>This closes the {steps.length} listed decisions for campaign #{campaignId}. It does not file a complaint.</p>}
				action="Dismiss listed decisions"
				onConfirm={() => dismiss(steps)}
			/>}
			<ErrorLine error={action.error} />
		</div>
	);
}
