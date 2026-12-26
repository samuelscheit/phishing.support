"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Clock, Download, FileText, Send } from "lucide-react";

import {
	AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
	AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { postJson } from "@/lib/http/client";
import type { MjpSubmissionView } from "@/lib/referral/mjp/repository";
import type { CampaignOverview } from "@/lib/referral/overview";
import { authorityFilingAction } from "../filing_action";
import { ErrorLine } from "../../DraftedMail";

export function FilingDocuments({ filing }: { filing: MjpSubmissionView }) {
	if (!filing.documents.length) return <p className="text-xs text-muted-foreground">No document copies on record.</p>;
	return (
		<ul className="min-w-0 divide-y rounded-lg border bg-background">
			{filing.documents.map((doc) => {
				const href = `/api/operator/campaigns/${filing.campaignId}/mjp/pdf/${doc.kind}?submissionId=${filing.id}`;
				return (
					<li className="flex min-w-0 items-center gap-2 p-2" key={doc.kind}>
						<FileText className="size-4 shrink-0 text-muted-foreground" />
						<div className="min-w-0 flex-1">
							<a href={href} target="_blank" rel="noreferrer" aria-label={`Preview ${doc.fileName}`} className="break-all text-xs font-medium underline underline-offset-2">{doc.fileName}</a>
							<details className="mt-1 text-[11px] text-muted-foreground">
								<summary className="cursor-pointer">SHA-256</summary>
								<code className="break-all">{doc.sha256}</code>
							</details>
						</div>
						<Button asChild variant="outline" size="icon">
							<a href={`${href}&download=1`} aria-label={`Download ${doc.fileName}`}><Download /></a>
						</Button>
					</li>
				);
			})}
		</ul>
	);
}

function ConfirmFiling({ review, manual, active, busy, onConfirm }: {
	review: MjpSubmissionView;
	manual: boolean;
	active: boolean;
	busy: boolean;
	onConfirm: () => void;
}) {
	return (
		<AlertDialog>
			<AlertDialogTrigger asChild>
				<Button size="sm" variant={manual ? "outline" : "default"} disabled={busy || (!manual && !review.readerSafeId)}>
					{manual ? <CheckCircle2 /> : active ? <Send /> : <Clock />}
					{manual ? "Mark as filed manually" : active ? "Send via MJP" : "Queue for MJP dispatch"}
				</Button>
			</AlertDialogTrigger>
			<AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
				<AlertDialogHeader>
					<AlertDialogTitle>{manual ? "Record a manual filing?" : active ? "Send the reviewed PDFs?" : "Queue the reviewed PDFs?"}</AlertDialogTitle>
					<AlertDialogDescription asChild>
						<div className="space-y-2 break-words text-sm text-muted-foreground">
							<p className="font-medium text-foreground">{review.authorityName}</p>
							{review.readerSafeId && <p className="break-all font-mono text-xs">{review.readerSafeId}</p>}
							<p>{review.subject}</p>
							<p>{manual
								? "Confirm you already uploaded these files yourself. No message will be sent."
								: active
									? "The three documents you reviewed will be sent to this recipient. If the session expires, delivery will wait for reconnection."
									: "The three documents you reviewed will be sent to this recipient when you reconnect. Later additions will wait for a separate supplement."}</p>
						</div>
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction onClick={onConfirm}>{manual ? "Record filing" : active ? "Approve and send" : "Approve and queue"}</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}

/** Remounted when the recipient or reference changes. Approval names only the reviewed, immutable set. */
export function MjpReview({ campaignId, authority, caseReference, readerSafeId, active }: {
	campaignId: string;
	authority: CampaignOverview["authorities"][number];
	caseReference: string;
	readerSafeId: string;
	active: boolean;
}) {
	const router = useRouter();
	const [review, setReview] = useState<MjpSubmissionView>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [outcome, setOutcome] = useState<string>();
	const { action: kind } = authorityFilingAction(authority);
	const disabled = !kind;
	const request = async (action: "prepare" | "send" | "manual") => {
		setBusy(true);
		setError(undefined);
		const body = action === "prepare" ? {
			action, authorityId: authority.id, kind,
			...(caseReference ? { caseReference } : {}),
			...(readerSafeId ? { readerSafeId } : {}),
		} : { action, submissionId: review?.id, approvalHash: review?.approvalHash };
		const result = await postJson<{ submission: MjpSubmissionView }>(`/api/operator/campaigns/${campaignId}/mjp`, body);
		setBusy(false);
		if (!result.ok) {
			setError(result.error);
			if (action !== "prepare") router.refresh();
			return;
		}
		const { submission } = result.data;
		if (action === "prepare") {
			setReview(submission);
			return;
		}
		setReview(undefined);
		setOutcome(action === "manual" ? "Manual filing recorded."
			: submission.status === "queued" ? "Queued for MJP dispatch."
			: submission.status === "sent" ? "Handed off to MJP. Check the outbox for confirmation."
			: "Review the filing status below before continuing.");
		router.refresh();
	};

	return (
		<div className="min-w-0 space-y-3 rounded-lg border bg-muted/20 p-3 text-sm">
			{outcome ? <p role="status">{outcome}</p> : review && !disabled ? (
				<>
					<p className="font-medium">{review.subject}</p>
					<p>{review.authorityName} · {review.readerSafeId || "Manual upload only"}</p>
					<details open={review.newSites.length <= 5}>
						<summary className="cursor-pointer">{review.newSites.length} {review.newSites.length === 1 ? "new site" : "new sites"}</summary>
						<ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
							{review.newSites.map((url) => <li key={url} className="break-all font-mono text-xs">{url}</li>)}
						</ul>
					</details>
					<p className="text-xs text-muted-foreground">Review these files before approval. The annexes include the full campaign for context.</p>
					<FilingDocuments filing={review} />
					{review.reviewExpiresAt && <p className="text-xs text-muted-foreground">Unapproved copies expire {formatUtcDateTime(review.reviewExpiresAt)}.</p>}
					<div className="flex flex-wrap gap-2">
						{[false, true].map((manual) => (
							<ConfirmFiling key={String(manual)} review={review} manual={manual} active={active} busy={busy} onConfirm={() => void request(manual ? "manual" : "send")} />
						))}
					</div>
					<button type="button" className="text-xs underline underline-offset-2" disabled={busy} onClick={() => setReview(undefined)}>Start a fresh review</button>
				</>
			) : (
				<>
					{authority.filingNeedsReview
						? <p>Prior filings have conflicting or missing references. Review this authority’s case history before continuing.</p>
						: authority.filingPending ? <p>A filing for this authority is pending. Resolve it before preparing another one.</p>
						: !authority.unreportedSiteCount ? <p>All sites have been filed with this authority.</p>
						: <p>Prepare three PDFs to review or upload manually. For direct delivery, enter the recipient SAFE-ID first.</p>}
					<Button type="button" size="sm" disabled={busy || disabled} onClick={() => void request("prepare")}>
						<FileText />{busy ? "Preparing PDFs…" : "Prepare PDFs for review"}
					</Button>
				</>
			)}
			<ErrorLine error={error} />
		</div>
	);
}
