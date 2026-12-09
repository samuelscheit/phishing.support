import { Download, ExternalLink, FileCode2, FileText, Mail, Paperclip } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { SubmissionReportArtifact } from "@/lib/submissions/abuse_details";
import { formatUtcDateTime } from "@/lib/util/date_time";

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

export function isInlineImageMime(mimeType: string | null | undefined): boolean {
	if (!mimeType) return false;
	return INLINE_IMAGE_TYPES.has(mimeType.split(";")[0]!.trim().toLowerCase());
}

const ARTIFACT_KIND_LABELS: Record<string, string> = {
	user_evidence_original: "Evidence",
	outbound_mail_attachment: "Sent attachment",
	outbound_provider_attachment: "Form attachment",
	provider_submission_attachment: "Submitted file",
	inbound_mail_attachment: "Provider attachment",
	outbound_mail_mime: "Sent email (.eml)",
	inbound_mail_mime: "Received email (.eml)",
	origin_host_evidence: "Origin-host evidence",
	host_move_evidence: "Hosting change",
	exfiltration_network_capture: "Network capture",
	decision_follow_up_transcript: "Follow-up log",
	browser_task_record: "Browser task log",
	referral_attachment: "Referral attachment",
	original_request: "Report request",
};

export function artifactKindLabel(kind: string): string {
	return ARTIFACT_KIND_LABELS[kind] ?? kind.replaceAll("_", " ");
}

export function formatBytes(value: number | bigint | null | undefined): string {
	if (value === null || value === undefined) return "";
	const bytes = typeof value === "bigint" ? Number(value) : value;
	if (!Number.isSafeInteger(bytes) || bytes < 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function reportArtifactHref(reportId: bigint | string, artifactId: bigint | string): string {
	return `/api/reports/${String(reportId)}/artifacts/${String(artifactId)}`;
}

function FileTypeIcon({ mimeType, name, className }: { mimeType: string | null | undefined; name: string; className?: string }) {
	const mime = (mimeType ?? "").split(";")[0]!.trim().toLowerCase();
	const lower = name.toLowerCase();
	if (mime === "message/rfc822" || lower.endsWith(".eml")) return <Mail className={className} aria-hidden />;
	if (mime === "application/json" || lower.endsWith(".json")) return <FileCode2 className={className} aria-hidden />;
	if (mime === "application/pdf" || mime.startsWith("text/") || lower.endsWith(".pdf") || lower.endsWith(".txt") || lower.endsWith(".csv")) {
		return <FileText className={className} aria-hidden />;
	}
	return <Paperclip className={className} aria-hidden />;
}

export type DisplayArtifact = {
	id: string;
	href: string;
	name: string;
	kind?: string;
	mimeType: string;
	size?: number;
	sha256?: string;
	createdAt?: Date | string;
	/** Provider organisation or target context when shown across routes/reports. */
	context?: string;
};

export function toDisplayReportArtifact(
	reportId: bigint | string,
	artifact: SubmissionReportArtifact,
	context?: string,
): DisplayArtifact {
	return {
		id: `${String(reportId)}:${String(artifact.id)}`,
		href: reportArtifactHref(reportId, artifact.id),
		name: artifact.name,
		kind: artifact.kind,
		mimeType: artifact.mimeType,
		size: artifact.size,
		sha256: artifact.sha256,
		createdAt: artifact.createdAt,
		...(context ? { context } : {}),
	};
}

/**
 * Compact attachment & artifact list for route timeline entries and summary bars:
 * raster images render as clickable thumbnails (opening full-size), while PDFs,
 * JSON, EML, and text files render as scannable download chips with icons and size.
 */
export function ArtifactChips({
	artifacts,
	showKind = false,
	showImagesInline = true,
}: {
	artifacts: readonly DisplayArtifact[];
	showKind?: boolean;
	showImagesInline?: boolean;
}) {
	if (!artifacts.length) return null;
	const images = showImagesInline ? artifacts.filter((item) => isInlineImageMime(item.mimeType)) : [];
	const files = showImagesInline ? artifacts.filter((item) => !isInlineImageMime(item.mimeType)) : artifacts;
	return (
		<div className="space-y-2">
			{images.length > 0 ? (
				<div className="flex flex-wrap gap-2">
					{images.map((item) => {
						const size = formatBytes(item.size);
						return (
							<div key={item.id} className="w-36 overflow-hidden rounded-md border bg-background transition-colors hover:border-primary/40">
								<a href={item.href} target="_blank" rel="noopener noreferrer" className="block bg-muted" title={`Open ${item.name}`}>
									{/* eslint-disable-next-line @next/next/no-img-element */}
									<img src={item.href} alt={item.name} loading="lazy" className="h-20 w-full object-cover" />
								</a>
								<div className="flex items-center justify-between gap-1 px-2 py-1 text-[11px]">
									<a href={item.href} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate font-medium text-foreground hover:text-primary hover:underline" title={item.name}>
										{item.name}
									</a>
									<a href={item.href} download={item.name} className="shrink-0 text-muted-foreground hover:text-foreground" title={`Download ${item.name}`} aria-label={`Download ${item.name}`}>
										<Download className="h-3 w-3" />
									</a>
								</div>
								{size || (showKind && item.kind) || item.context ? (
									<div className="truncate px-2 pb-1 text-[10px] text-muted-foreground">
										{[showKind && item.kind ? artifactKindLabel(item.kind) : null, item.context, size].filter(Boolean).join(" · ")}
									</div>
								) : null}
							</div>
						);
					})}
				</div>
			) : null}
			{files.length > 0 ? (
				<div className="flex flex-wrap gap-1.5">
					{files.map((item) => {
						const size = formatBytes(item.size);
						return (
							<a
								key={item.id}
								href={item.href}
								download={item.name}
								title={[item.name, item.kind ? artifactKindLabel(item.kind) : null, item.context, size].filter(Boolean).join(" · ")}
								className="inline-flex max-w-full items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs text-foreground transition-colors hover:border-primary/40 hover:bg-muted/40"
							>
								<FileTypeIcon mimeType={item.mimeType} name={item.name} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
								<span className="max-w-[16rem] truncate font-medium">{item.name}</span>
								{showKind && item.kind ? <span className="shrink-0 rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">{artifactKindLabel(item.kind)}</span> : null}
								{item.context ? <span className="shrink-0 text-[10px] text-muted-foreground">{item.context}</span> : null}
								{size ? <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">{size}</span> : null}
								<Download className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />
							</a>
						);
					})}
				</div>
			) : null}
		</div>
	);
}

/** Full card grid for displaying report artifacts & attachments (used in the submission Files tab and expandable all-artifacts view). */
export function ReportArtifactsGrid({ artifacts }: { artifacts: readonly DisplayArtifact[] }) {
	if (!artifacts.length) return null;
	return (
		<div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
			{artifacts.map((item) => {
				const isImage = isInlineImageMime(item.mimeType);
				const size = formatBytes(item.size);
				const timestamp = item.createdAt ? formatUtcDateTime(item.createdAt) : null;
				return (
					<Card key={item.id} className="overflow-hidden">
						{isImage ? (
							<a href={item.href} target="_blank" rel="noopener noreferrer" className="block aspect-video bg-muted relative" title={`Open ${item.name}`}>
								{/* eslint-disable-next-line @next/next/no-img-element */}
								<img src={item.href} alt={item.name} loading="lazy" className="h-full w-full object-cover" />
							</a>
						) : (
							<div className="aspect-video flex flex-col items-center justify-center gap-1.5 bg-muted text-muted-foreground">
								<FileTypeIcon mimeType={item.mimeType} name={item.name} className="h-9 w-9" />
								{item.kind ? <span className="text-[11px] font-medium">{artifactKindLabel(item.kind)}</span> : null}
							</div>
						)}
						<CardHeader className="p-3">
							<div className="flex flex-wrap items-center gap-1.5">
								{item.kind ? <span className="rounded border bg-muted/60 px-1.5 py-px text-[10px] font-medium text-muted-foreground">{artifactKindLabel(item.kind)}</span> : null}
								{item.context ? <span className="rounded border bg-background px-1.5 py-px text-[10px] text-muted-foreground">{item.context}</span> : null}
							</div>
							<CardTitle className="text-xs truncate" title={item.name}>{item.name}</CardTitle>
							<CardDescription className="text-[10px] space-y-0.5">
								<div>{[item.mimeType, size].filter(Boolean).join(" • ")}</div>
								{item.sha256 ? <div className="truncate font-mono" title={item.sha256}>SHA-256 {item.sha256}</div> : null}
								{timestamp ? <div>{timestamp}</div> : null}
							</CardDescription>
						</CardHeader>
						<CardContent className="flex items-center gap-3 p-3 pt-0">
							{isImage ? (
								<a href={item.href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[10px] font-medium text-primary hover:underline">
									<ExternalLink className="h-3 w-3" /> Open
								</a>
							) : null}
							<a href={item.href} download={item.name} className="inline-flex items-center gap-1 text-[10px] font-medium text-primary hover:underline">
								<Download className="h-3 w-3" /> Download
							</a>
						</CardContent>
					</Card>
				);
			})}
		</div>
	);
}
