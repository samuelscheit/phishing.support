"use client";

import { useState } from "react";
import { Check, Send } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { MalwareProofHoldView } from "@/lib/abuse/approval/malware_proof";
import type { OwnershipReviewView } from "@/lib/abuse/approval/ownership";
import type { PendingCorrection } from "@/lib/abuse/retraction/progress";
import { payloadLookupUrl } from "@/lib/malware/payload_evidence";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { Confirmed, ErrorLine, useOperatorAction } from "../DraftedMail";

export type Notice = { text: string; href?: string };

export function CorrectionReview({ correction, notify }: { correction: PendingCorrection; notify: (notice: Notice) => void }) {
	const { busy, error, run } = useOperatorAction();
	const failed = correction.status === "failed";
	const retry = () => run(`/api/operator/submissions/${correction.submissionId}/retraction`, { retryRouteId: correction.routeId }, {
		onResult: (result) => {
			if (!result.ok) return;
			const messages: Record<string, string> = {
				in_flight: "Delivery remains uncertain. Check the existing correspondence.",
				manual_step: "This provider needs a manual correction.",
				covered: "Another notice covers this report.",
				retraction_sent: "Correction sent.",
				canceled: "The original report was canceled.",
				already_retracted: "The correction is already on record.",
			};
			notify({ text: messages[String(result.data.action)] ?? "Correction status updated." });
		},
	});
	return <div className="space-y-3 text-sm">
		<p className="font-medium">{correction.provider}</p>
		<p>{correction.reason}</p>
		{failed ? <Confirmed
			trigger={<Button size="sm" disabled={busy}>Retry correction</Button>}
			title="Send this correction again?"
			description={<p>Only {correction.provider} will receive the original correction for {correction.target}.</p>}
			action="Retry correction"
			onConfirm={retry}
		/> : <Button size="sm" disabled={busy} onClick={retry}>Check progress</Button>}
		<ErrorLine error={error} />
	</div>;
}

export function OwnershipReview({ review }: { review: OwnershipReviewView }) {
	const [reason, setReason] = useState("");
	const { busy, error, run } = useOperatorAction();
	const disabled = busy || !reason.trim();
	const decide = (decision: "report" | "dismiss") => run(`/api/operator/ownership/${review.id}`, { decision, reason: reason.trim() });
	return <div className="space-y-4 text-sm">
		<div className="space-y-1">
			<p>{review.reason}</p>
			<p className="text-muted-foreground">{review.attempts} ownership checks · {review.brand}</p>
		</div>
		<dl className="space-y-3 rounded-lg bg-muted/50 p-3">
			<div><dt className="text-xs font-medium text-muted-foreground">Brand website</dt><dd className="font-mono">{review.officialUrl}</dd></div>
			<div><dt className="text-xs font-medium text-muted-foreground">Captured evidence</dt><dd className="whitespace-pre-wrap">{review.evidenceQuote}</dd></div>
		</dl>
		<label className="block space-y-1.5">
			<span className="font-medium">Reason for your decision</span>
			<Textarea disabled={busy} value={reason} maxLength={2_000} onChange={(event) => setReason(event.target.value)} />
		</label>
		<div className="flex flex-wrap gap-2">
			<Confirmed trigger={<Button size="sm" disabled={disabled}>Approve report</Button>}
				title="Report this page?"
				description={<><p>This will release the report for {review.url}.</p><p>{reason}</p></>}
				action="Approve and queue"
				onConfirm={() => decide("report")}
			/>
			<Button size="sm" variant="outline" disabled={disabled} onClick={() => decide("dismiss")}><Check />Dismiss</Button>
		</div>
		<ErrorLine error={error} />
	</div>;
}

export function MalwareReview({ hold, notify }: { hold: MalwareProofHoldView; notify: (notice: Notice) => void }) {
	const { busy, error, run } = useOperatorAction();
	const [justification, setJustification] = useState("");
	const url = `/api/operator/malware-proof/${hold.reportId}`;
	return <div className="min-w-0 space-y-3 text-sm">
		<p>{hold.reason}</p>
		<p className="text-xs text-muted-foreground">
			Held {formatUtcDateTime(hold.heldAt)}
			{hold.lastCheckedAt && <> · Last checked {formatUtcDateTime(hold.lastCheckedAt)} ({hold.checkCount})</>}
			{hold.checking ? " · Checking now" : hold.nextCheckAt && <> · Next check {formatUtcDateTime(hold.nextCheckAt)}</>}
		</p>
		{hold.payloads.length > 0 && <ul className="space-y-1 text-xs">
			{hold.payloads.map((payload) => <li key={payload.sha256}>
				{payload.fileName && <span className="font-medium">{payload.fileName} · </span>}
				<a href={payloadLookupUrl(payload.sha256)} target="_blank" rel="noreferrer" className="break-all font-mono text-primary hover:underline">
					{payload.sha256}
				</a>
			</li>)}
		</ul>}
		<label className="block space-y-1.5">
			<span className="text-sm font-medium">Reason for sending without proof</span>
			<Textarea value={justification} disabled={busy} maxLength={2_000} onChange={(event) => setJustification(event.target.value)} />
		</label>
		<div className="flex flex-wrap items-center gap-2">
			<Confirmed
				trigger={<Button size="sm" variant="outline" disabled={busy || !justification.trim()}><Send />Send without proof</Button>}
				title="Release without independent proof?"
				description={<><p>{hold.target} has no independent malicious verdict. This releases the report for delivery unless an existing report covers it.</p><p>{justification.trim()}</p></>}
				action="Release report"
				onConfirm={() => run(url, { action: "bypass", justification: justification.trim() }, {
					onResult: (result) => {
						if (!result.ok) return;
						if (result.data.outcome === "superseded" && typeof result.data.href === "string") {
							notify({ text: "An existing report already covers this site. No duplicate was sent.", href: result.data.href });
						} else notify({ text: "Report released for delivery." });
					},
				})}
			/>
			<Button size="sm" variant="ghost" disabled={busy} onClick={() => run(url, { action: "dismiss" })}>Dismiss</Button>
		</div>
		<ErrorLine error={error} />
	</div>;
}
