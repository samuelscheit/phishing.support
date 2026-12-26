"use client";

import { useState } from "react";
import { FileCheck2, Send } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { ReplyPreview } from "@/lib/abuse/approval/answer";
import type { ProviderTask } from "@/lib/abuse/approval/provider_tasks";
import type { Notice } from "./EvidenceReview";
import { useReviewTime } from "./review_time";
import { Confirmed, ErrorLine, useOperatorAction } from "../DraftedMail";

export function ProviderReview({ route, selected, notify }: { route: ProviderTask; selected: boolean; notify: (notice: Notice) => void }) {
	const { interact, activeMs } = useReviewTime(selected);
	const [note, setNote] = useState("");
	const [body, setBody] = useState("");
	const [preview, setPreview] = useState<ReplyPreview>();
	const { busy, error, run } = useOperatorAction();
	const url = `/api/operator/provider-tasks/${route.routeId}`;
	const key = route.key;
	const confirm = (text: string) => ({ onResult: (result: { ok: boolean }) => {
		if (result.ok) notify({ text });
	} });
	return (
		<div className="space-y-4" onKeyDownCapture={interact} onPointerDownCapture={interact} onScrollCapture={interact}>
			<h3 className="font-medium">{route.provider}</h3>
			{route.kind === "question" ? <>
				<blockquote className="space-y-2 rounded-lg border-l-2 border-primary bg-muted/50 p-3 text-sm">
					<p className="font-medium">{route.subject}</p>
					<p className="max-h-64 overflow-auto whitespace-pre-wrap">{route.reason}</p>
				</blockquote>
				{route.previousAnswer && (
					<details className="group text-sm">
						<summary className="cursor-pointer font-medium">Previous answer</summary>
						<p className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap text-muted-foreground">{route.previousAnswer}</p>
					</details>
				)}
				<label className="block space-y-1.5">
					<span className="text-sm font-medium">Reply in this thread</span>
					<Textarea value={body} disabled={busy} maxLength={20_000} className="min-h-28" onChange={(event) => {
						setBody(event.target.value);
						setPreview(undefined);
					}} />
				</label>
				{preview ? (
					<section aria-label="Reply preview" className="space-y-2 rounded-lg border bg-muted/20 p-3 text-sm">
						<p>To <strong>{preview.to}</strong> · {preview.channel === "email" ? "Email" : "Provider form"}</p>
						<p className="font-medium">{preview.subject}</p>
						<p className="max-h-60 overflow-auto whitespace-pre-wrap">{preview.body}</p>
						<Confirmed
							trigger={<Button size="sm" disabled={busy}><Send />Approve reply</Button>}
							title="Queue this reply?"
							description={<p>The reviewed text will go to {preview.to} in the existing thread.</p>}
							action="Approve and queue"
							onConfirm={() => run(url, { action: "approve_reply", key, body, revision: preview.revision, activeMs: activeMs() }, {
								onResult: (result) => {
									setPreview(undefined);
									if (result.ok) {
										setBody("");
										notify({ text: `Reply queued for ${preview.to}.` });
									}
								},
							})}
						/>
					</section>
				) : (
					<Button size="sm" disabled={busy || !body.trim()} onClick={() => run(url, { action: "preview", key, body }, {
						refreshOnSuccess: false,
						onResult: (result) => { if (result.ok) setPreview(result.data as ReplyPreview); },
					})}>Preview reply</Button>
				)}
			</> : <>
				<p className="text-sm whitespace-pre-wrap">{route.reason}</p>
				{route.kind === "receipt" && route.canLookUp && (
					<Button size="sm" disabled={busy} onClick={() => run(url, { action: "lookup", key }, confirm("Receipt check queued. The report will not be sent again."))}>
						<FileCheck2 />Check provider receipt
					</Button>
				)}
				{route.kind !== "blocked" && <p className="text-sm text-muted-foreground">Verify the existing record. No new submission will be made.</p>}
			</>}
			<details className="border-t pt-3">
				<summary className="cursor-pointer text-sm font-medium">Record a manual review</summary>
				<div className="mt-3 space-y-2">
					<label className="block space-y-1">
						<span className="text-sm">How did you resolve this?</span>
						<Textarea value={note} maxLength={2_000} disabled={busy} onChange={(event) => setNote(event.target.value)} />
					</label>
					<p className="text-xs text-muted-foreground">This closes only this task. The provider’s status stays unchanged.</p>
					<Button variant="outline" size="sm" disabled={busy || !note.trim()} onClick={() => run(url, { action: "review", key, note, activeMs: activeMs() }, confirm("Review recorded. The provider status is unchanged."))}>Record and close</Button>
				</div>
			</details>
			<ErrorLine error={error} />
		</div>
	);
}
