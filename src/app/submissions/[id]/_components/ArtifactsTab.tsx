import { Download, ExternalLink, ShieldAlert } from "lucide-react";
import { isInlineImageMime, ReportArtifactsGrid, toDisplayReportArtifact, type DisplayArtifact } from "@/components/reports/ArtifactList";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { SubmissionDetail, SubmissionReport } from "@/lib/submissions/details";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { formatArtifactSize, isWebsiteArchiveArtifact } from "./helpers";

function reportDisplayArtifacts(reports: readonly SubmissionReport[]): DisplayArtifact[] {
	const items: DisplayArtifact[] = [];
	for (const report of reports) {
		const routeNames = new Map(report.routes.map((route) => [String(route.id), route.organisation]));
		const reportTarget = report.funnelParty?.site ?? report.target ?? `Report ${report.id}`;
		for (const artifact of report.artifacts) {
			const routeName = artifact.routeId !== null ? routeNames.get(String(artifact.routeId)) : undefined;
			const context = [reports.length > 1 ? reportTarget : null, routeName].filter(Boolean).join(" · ") || undefined;
			items.push(toDisplayReportArtifact(report.id, artifact, context));
		}
	}
	return items;
}

export function ArtifactsTab({
	artifacts,
	reports = [],
}: {
	artifacts: SubmissionDetail["artifacts"];
	reports?: readonly SubmissionReport[];
}) {
	const reportArtifacts = reportDisplayArtifacts(reports);
	if (artifacts.length === 0 && reportArtifacts.length === 0) {
		return <div className="py-10 text-center text-muted-foreground">No artifacts found for this submission.</div>;
	}
	return (
		<div className="space-y-6">
			{artifacts.length > 0 ? (
				<section className="space-y-3">
					{reportArtifacts.length > 0 ? (
						<h3 className="text-sm font-semibold text-foreground">Capture & submission files ({artifacts.length})</h3>
					) : null}
					<div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
						{artifacts.map((a) => {
							const isImage = isInlineImageMime(a.mimeType);
							return (
								<Card key={String(a.id)} className="overflow-hidden">
									{isImage ? (
										<a href={`/api/artifacts/${a.id}`} target="_blank" rel="noopener noreferrer" className="block aspect-video bg-muted relative" title={`Open ${a.name || a.kind}`}>
											{/* eslint-disable-next-line @next/next/no-img-element */}
											<img src={`/api/artifacts/${a.id}`} alt={a.name!} loading="lazy" className="object-cover w-full h-full" />
										</a>
									) : (
										<div className="aspect-video flex items-center justify-center bg-muted">
											<ShieldAlert className="w-10 h-10 text-muted-foreground" />
										</div>
									)}
									<CardHeader className="p-3">
										<CardTitle className="text-xs truncate" title={a.name || a.kind}>{a.name || a.kind}</CardTitle>
										<CardDescription className="text-[10px] space-y-0.5">
											<div>{a.mimeType} • {formatArtifactSize(a.size)}</div>
											{a.sha256 ? <div className="truncate font-mono" title={a.sha256}>SHA-256 {a.sha256}</div> : null}
											{isWebsiteArchiveArtifact(a) ? <div>Archived {formatUtcDateTime(a.archivedAt ?? a.createdAt) ?? "unknown date"}</div> : null}
										</CardDescription>
									</CardHeader>
									<CardContent className="flex items-center gap-3 p-3 pt-0">
										{isImage ? (
											<a href={`/api/artifacts/${a.id}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[10px] text-primary hover:underline font-medium">
												<ExternalLink className="h-3 w-3" /> Open
											</a>
										) : null}
										<a href={`/api/artifacts/${a.id}`} download={a.name} className="inline-flex items-center gap-1 text-[10px] text-primary hover:underline font-medium">
											<Download className="h-3 w-3" /> Download
										</a>
									</CardContent>
								</Card>
							);
						})}
					</div>
				</section>
			) : null}
			{reportArtifacts.length > 0 ? (
				<section className="space-y-3">
					<h3 className="text-sm font-semibold text-foreground">Report attachments & artifacts ({reportArtifacts.length})</h3>
					<ReportArtifactsGrid artifacts={reportArtifacts} />
				</section>
			) : null}
		</div>
	);
}
