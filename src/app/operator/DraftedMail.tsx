"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Check, Send, Trash2 } from "lucide-react";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { postJson, type PostResult } from "@/lib/http/client";
import type { ReviewedDraft } from "@/lib/abuse/approval/drafted_mail";
import { asRecord } from "@/lib/util/values";
import type { OperatorBatchFailure } from "@/lib/http/operator_handler";

export const MAIL_KIND_LABEL: Record<string, string> = {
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

/**
 * One operator action against an API route: busy while it runs, its refusal
 * shown, the page refreshed after it, also after a failure (a batch,
 * `operatorBatch`, may have taken some of its items). A batch keeps why each
 * item it did not take was refused in `failures`, by item id.
 */
export function useOperatorAction() {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map());
	const run = async (url: string, body: unknown, options?: {
		onResult?: (result: PostResult<Record<string, unknown>>) => void;
		refreshOnFailure?: boolean;
		refreshOnSuccess?: boolean;
	}) => {
		setBusy(true);
		setError(undefined);
		setFailures(new Map());
		const result = await postJson<Record<string, unknown>>(url, body);
		const items = (result.ok ? result.data : result.details)?.failures;
		const refused = Array.isArray(items) ? items.filter((item): item is OperatorBatchFailure =>
			typeof item?.id === "string" && typeof item.error === "string") : [];
		setBusy(false);
		if (refused.length) setFailures(new Map(refused.map((failure) => [failure.id, failure.error])));
		if (!result.ok) setError(result.error);
		else if (refused.length) setError(`${refused.length} ${refused.length === 1 ? "item needs" : "items need"} another review.`);
		options?.onResult?.(result);
		if (result.ok ? options?.refreshOnSuccess !== false : options?.refreshOnFailure !== false) router.refresh();
		return result.ok && !refused.length;
	};
	return { busy, error, failures, run, clearError: () => setError(undefined) };
}

export function ErrorLine({ error }: { error?: string }) {
	return error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null;
}

/** An action that cannot be undone, asked once more with what it does. */
export function Confirmed({ trigger, title, description, action, destructive = false, onConfirm }: { trigger: ReactNode; title: string; description: ReactNode; action: string; destructive?: boolean; onConfirm: () => void }) {
	return (
		<AlertDialog>
			<AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>{title}</AlertDialogTitle>
					<AlertDialogDescription asChild><div className="space-y-2 text-sm text-muted-foreground">{description}</div></AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction onClick={onConfirm} className={destructive ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : undefined}>{action}</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}

function currentDraft(value: unknown): ReviewedDraft | undefined {
	const current = asRecord(value);
	if (!current || typeof current.revision !== "number" || typeof current.subject !== "string" || typeof current.body !== "string") return;
	return { revision: current.revision, subject: current.subject, body: current.body };
}

/** A single changed span between the common prefix and suffix, bounded even for long drafts. */
function ChangedText({ text, other }: { text: string; other: string }) {
	if (text === other) return text;
	const chars = Array.from(text);
	const compare = Array.from(other);
	let start = 0;
	let end = 0;
	while (start < chars.length && chars[start] === compare[start]) start++;
	while (end < Math.min(chars.length, compare.length) - start && chars.at(-end - 1) === compare.at(-end - 1)) end++;
	return <>{chars.slice(0, start).join("")}<mark className="bg-amber-200 text-amber-950">{chars.slice(start, chars.length - end).join("")}</mark>{chars.slice(chars.length - end).join("")}</>;
}

function Comparison({ local, current, onChoose }: { local: ReviewedDraft; current: ReviewedDraft; onChoose: (useLocal: boolean) => void }) {
	return (
		<section aria-label="Compare draft revisions" className="space-y-3 rounded-lg border border-amber-300 bg-amber-50/60 p-3 dark:bg-amber-950/25">
			<p role="alert" className="text-sm font-medium">The saved draft changed. Compare both versions before continuing.</p>
			<div className="grid gap-3 md:grid-cols-2">
				{[current, local].map((version) => {
					const saved = version === current;
					const other = saved ? local : current;
					return (
						<div key={version.revision} className="min-w-0 space-y-1">
							<h4 className="text-xs font-medium">{saved ? "Saved version" : "Your version"} · Revision {version.revision}</h4>
							<div className="max-h-64 space-y-2 overflow-auto rounded-md border bg-background p-2 text-sm" tabIndex={0}>
								<p className="font-medium"><ChangedText text={version.subject} other={other.subject} /></p>
								<p className="whitespace-pre-wrap"><ChangedText text={version.body} other={other.body} /></p>
							</div>
						</div>
					);
				})}
			</div>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" onClick={() => onChoose(false)}>Use saved version</Button>
				<Button size="sm" variant="outline" onClick={() => onChoose(true)}>Keep my version for review</Button>
			</div>
			<p className="text-xs text-muted-foreground">Neither choice sends or saves the mail. Review the text and confirm separately.</p>
		</section>
	);
}

/** Keep the reviewed revision with the text, even when Next refreshes an untouched tab. */
export function DraftEditor({ mail, children }: { mail: { routeId: string; draftRevision: number; subject?: string; body?: string; recipient: string; recipientLabel: string }; children?: ReactNode }) {
	const { busy, error, run, clearError } = useOperatorAction();
	const remote = { revision: mail.draftRevision, subject: mail.subject ?? "", body: mail.body ?? "" };
	const [base, setBase] = useState(remote);
	const [subject, setSubject] = useState(base.subject);
	const [body, setBody] = useState(base.body);
	const [conflict, setConflict] = useState<ReviewedDraft>();
	const latest = conflict && conflict.revision > remote.revision ? conflict : remote;
	const stale = latest.revision > base.revision;
	const changed = subject !== base.subject || body !== base.body;
	const choose = (draft: ReviewedDraft, useLocal = false) => {
		setBase(draft);
		setConflict(undefined);
		clearError();
		if (!useLocal) {
			setSubject(draft.subject);
			setBody(draft.body);
		}
	};
	const decide = (action: "approve" | "save" | "discard") => {
		if (busy || stale) return;
		void run(`/api/operator/drafted-mails/${mail.routeId}`, {
			action, revision: base.revision, ...(action === "discard" ? {} : { subject, body }),
		}, {
			refreshOnFailure: false,
			onResult: (result) => {
				const current = currentDraft(result.ok ? result.data?.current : result.details?.current);
				if (!current) return;
				if (result.ok) choose(current);
				else setConflict(current);
			},
		});
	};
	return (
		<div className="space-y-3">
			<label className="block space-y-1">
				<span className="text-xs font-medium text-muted-foreground">Subject</span>
				<Input disabled={busy} value={subject} onChange={(event) => setSubject(event.target.value)} maxLength={400} aria-label={`Subject of the mail to ${mail.recipientLabel}`} />
			</label>
			<label className="block space-y-1">
				<span className="text-xs font-medium text-muted-foreground">Text</span>
				{/* Grows with the mail, so its last lines are seen before it is approved. */}
				<Textarea disabled={busy} maxLength={20_000} value={body} onChange={(event) => setBody(event.target.value)} className="max-h-[70vh] [field-sizing:content] font-mono text-xs leading-relaxed" aria-label={`Text of the mail to ${mail.recipientLabel}`} />
			</label>
			{children}
			{stale && <Comparison current={latest} local={{ subject, body, revision: base.revision }} onChoose={(useLocal) => choose(latest, useLocal)} />}
			<div className="flex flex-wrap items-center gap-2">
				<Confirmed
					trigger={<Button size="sm" disabled={busy || stale}><Send />{changed ? "Approve with your edits and send" : "Approve and send"}</Button>}
					title="Send this mail?"
					description={<>
						<p>It goes to {mail.recipientLabel} ({mail.recipient}) exactly as written{changed ? ", with your edits" : ""}. A sent mail cannot be recalled.</p>
						<p className="font-medium text-foreground">{subject}</p>
					</>}
					action="Send"
					onConfirm={() => decide("approve")}
				/>
				<Button size="sm" variant="outline" disabled={busy || stale || !changed} onClick={() => decide("save")}>
					<Check />{changed ? "Save draft" : "Saved"}
				</Button>
				<Confirmed
					trigger={<Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={busy || stale}><Trash2 />Discard</Button>}
					title="Discard this mail?"
					description={<p>It is not sent to {mail.recipientLabel}, and the draft cannot be brought back.</p>}
					action="Discard"
					destructive
					onConfirm={() => decide("discard")}
				/>
			</div>
			{!stale && <ErrorLine error={error} />}
		</div>
	);
}
