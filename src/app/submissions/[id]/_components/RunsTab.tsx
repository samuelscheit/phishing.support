import { AnalysisLogs } from "@/components/AnalysisLogs";
import { caseRetraction } from "@/lib/submissions/retraction";
import type { SubmissionDetail } from "@/lib/submissions/details";
import { cn } from "@/lib/util/cn";

function UnvisitedNote({ text }: { text: string }) {
	return <div className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">{text}</div>;
}

export function RunsTab({ submission, runs, isRunning }: { submission: SubmissionDetail; runs: SubmissionDetail["analysisRuns"]; isRunning: boolean }) {
	const retraction = caseRetraction(submission);
	if (runs.length > 0) {
		const logs = runs.map((run) => (
			<div key={run.id} className={isRunning ? "overflow-hidden" : "overflow-hidden flex flex-col h-[90vh]"}>
				<div className={cn(isRunning ? "p-0" : "p-0 flex-1 min-h-0", "pt-2")}>
					<AnalysisLogs
						streamId={run.id}
						progressStreamId={isRunning ? submission.id : undefined}
						status={run.status}
						output={run.output}
						className={isRunning ? undefined : "h-full"}
					/>
				</div>
			</div>
		));
		// The analysis is kept as it ran; its verdict is the one we retracted.
		return retraction ? (
			<>
				<div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
					<span className="font-medium">Retracted.</span> This analysis wrongly found the site malicious; we withdrew its reports. {retraction.reason}
				</div>
				{logs}
			</>
		) : logs;
	}
	if (isRunning) return <AnalysisLogs streamId={submission.id} status={submission.status} progressOnly />;
	if (submission.status === "queued") return <UnvisitedNote text="Analysis will appear here when it starts." />;
	if (submission.kind === "website" && submission.status === "collected" && submission.analysisRuns.length === 0) return <UnvisitedNote text="No analysis: the site was not visited, because it was added to an existing report." />;
	return <div className="text-center py-10 text-muted-foreground">No analysis runs yet.</div>;
}
