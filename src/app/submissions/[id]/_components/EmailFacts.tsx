import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { EmailSubmissionData } from "@/lib/db/schema";
import { receiptLink } from "@/lib/submissions/receipt_link";

/** Every link gets one outcome even when a group of links shares a site case. */
export function EmailFacts({ email, retrying, retryError, onRetry }: {
	email?: EmailSubmissionData;
	retrying: boolean;
	retryError: string | null;
	onRetry: () => void;
}) {
	const links = email?.linkedWebsites ?? [];
	const failed = links.filter((link) => "error" in link);
	const pending = retrying || !!email?.retryingLinks;
	return (
		<div className="space-y-2">
			<h2 className="text-sm font-semibold">Email</h2>
			<div className="grid gap-3 sm:grid-cols-2">
				<div className="min-w-0 rounded-lg border bg-muted/30 p-3">
					<div className="text-xs text-muted-foreground">From</div>
					<div className="mt-1 font-mono text-xs wrap-anywhere">{email?.from || "—"}</div>
				</div>
				<div className="min-w-0 rounded-lg border bg-muted/30 p-3">
					<div className="text-xs text-muted-foreground">Subject</div>
					<div className="mt-1 text-sm font-medium wrap-anywhere">{email?.subject || "—"}</div>
				</div>
			</div>
			{links.length > 0 && (
				<section aria-label="Linked websites" className="space-y-2 rounded-lg border bg-muted/30 p-3">
					<h3 className="text-sm font-medium">Linked websites</h3>
					<p className="text-sm text-muted-foreground" role="status">
						{links.length - failed.length} of {links.length} linked to a case.
						{failed.length > 0 && (pending ? " Retrying failed links…" : " Retry the remaining links without resending the email report.")}
					</p>
					<ul className="divide-y">
						{links.map((link, index) => (
							<li key={index} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2">
								<bdi className="min-w-0 flex-1 basis-44 font-mono text-xs wrap-anywhere">{link.url}</bdi>
								{"submissionId" in link ? (
									<Link href={receiptLink(link.submissionId, link.receiptId)} className="py-2 text-sm font-medium text-primary underline underline-offset-2">
										Open case
									</Link>
								) : <span className="text-sm wrap-anywhere text-destructive">{link.error}</span>}
							</li>
						))}
					</ul>
					{failed.length > 0 && (
						<Button variant="outline" type="button" className="min-h-11" disabled={pending} onClick={onRetry}>
							{pending ? "Retrying failed links…" : "Retry failed links"}
						</Button>
					)}
					{failed.length > 0 && retryError && <p role="alert" className="text-sm text-destructive">{retryError}</p>}
				</section>
			)}
		</div>
	);
}
