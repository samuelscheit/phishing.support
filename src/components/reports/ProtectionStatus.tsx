import Link from "next/link";
import { Fragment } from "react";
import { SITE_STATE_LABEL } from "@/components/provider_stats/labels";
import { protectionLabel } from "@/lib/liveness/protection";
import type { SubmissionReport, WatchFollowUp } from "@/lib/submissions/details";
import { shortUtc, type TakedownSummary } from "@/lib/submissions/report_view";
import { cn } from "@/lib/util/cn";

/** The same result in the case header, progress card and full report. */
export function ProtectionStatus({ summary, reports }: { summary: TakedownSummary; reports: readonly SubmissionReport[] }) {
	if (summary.moved) return <span className="text-orange-700">{summary.moved.text}</span>;
	if (summary.protection === "none") {
		if (reports.some((report) => report.status === "investigating")) return <>Collecting evidence before contacting providers.</>;
		if (reports.some((report) => report.status === "awaiting_malware_proof")) return <>Waiting for independent malware verification.</>;
		if (reports.some((report) => ["accepted", "resolving", "verifying", "queued"].includes(report.status))) return <>Finding the responsible providers.</>;
	}
	return <span className={cn("font-medium", summary.takenDown && "text-emerald-700", summary.partiallyTakenDown && "text-amber-700", summary.protection === "recurrence" && "text-destructive")}>
		{protectionLabel[summary.protection]}
		{summary.partiallyTakenDown ? ` · ${summary.partiallyTakenDown.reason}` : null}
	</span>;
}

export function ProtectionHistory({ summary }: { summary: TakedownSummary }) {
	const { firstDownAt, latestCheck, nextCheckAt } = summary;
	return <>
		{firstDownAt && <span>First removal observed {shortUtc(firstDownAt)} UTC</span>}
		{latestCheck && <span>Last check {shortUtc(latestCheck.checkedAt)} UTC · {SITE_STATE_LABEL[latestCheck.state]}</span>}
		{nextCheckAt && <span>Next check scheduled for {shortUtc(nextCheckAt)} UTC</span>}
	</>;
}

export function DestinationLinks({ reports, items }: { reports: readonly SubmissionReport[]; items?: readonly WatchFollowUp[] }) {
	if (!items?.length) return null;
	const total = reports.reduce((sum, report) => sum + (report.rotations?.total ?? 0), 0);
	return (
		<span>
			{total > items.length ? `Latest ${items.length} of ${total} destinations · ` : "Rotated to "}
			{items.map((item, index) => (
				<Fragment key={item.id}>
					{index > 0 ? ", " : null}
					<Link href={`/submissions/${item.id}`} className="font-medium text-primary hover:underline">{item.destinationHost}</Link>
				</Fragment>
			))}
		</span>
	);
}
