"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCopy } from "@/components/useCopy";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Label } from "@/components/ui/label";
import { AlertCircle, CheckCircle2, ChevronDown, Copy, ExternalLink, Link as LinkIcon, Loader2, Mail, Upload, X } from "lucide-react";
import { MAX_SNAPSHOT_BYTES, receiptLink } from "@/lib/submissions/receipt_link";
import { postJson } from "@/lib/http/client";
import { cn } from "@/lib/util/cn";
import { instructionsDraft, ReporterInstructionsFields } from "@/components/ReporterInstructionsFields";

type EmailUploadItem = {
	key: string;
	file: File;
	status: "queued" | "uploading" | "submitted" | "error";
	streamId?: string;
	error?: string;
};

const EMAIL_UPLOAD_CONCURRENCY = 4;

function isEmlFile(file: File): boolean {
	return file.name.toLowerCase().endsWith(".eml") || file.type.toLowerCase() === "message/rfc822";
}

function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function Options({ label, selection, children }: { label: string; selection?: string; children: ReactNode }) {
	return (
		<details className="group min-w-0 rounded-md border">
			<summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
				<span className="shrink-0">{label}</span>
				<span aria-live="polite" className="min-w-0 flex-1 truncate text-right text-xs text-primary">{selection}</span>
				<ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
			</summary>
			<div className="space-y-4 border-t p-3">{children}</div>
		</details>
	);
}

function SubmissionNotice({ kind }: { kind: "website" | "email" }) {
	return (
		<p id={`${kind}-notice`} className="text-sm leading-relaxed text-muted-foreground">
			<strong className="font-medium text-foreground">Public case.</strong>{" "}
			{kind === "website"
				? "Anyone can see your link, instructions and evidence. Leave out personal sign-in or reset links."
				: "The email, its links and attachments may be visible to anyone. Only send mail you can share publicly."}
			{" "}We automatically report confirmed threats to the relevant providers.
		</p>
	);
}

/** The report form; `defaultTab` opens it on the email or the website tab. */
export function SubmissionForm({ defaultTab = "url" }: { defaultTab?: "email" | "url" }) {
	const router = useRouter();
	const [url, setUrl] = useState("");
	const [emailItems, setEmailItems] = useState<EmailUploadItem[]>([]);
	const [isDraggingEml, setIsDraggingEml] = useState(false);
	const [emailNotice, setEmailNotice] = useState<string | null>(null);
	const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
	const [recheck, setRecheck] = useState(false);
	const [websiteSnapshotFile, setWebsiteSnapshotFile] = useState<File | null>(null);
	const [instructions, setInstructions] = useState(instructionsDraft);
	const [urlError, setUrlError] = useState<string | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const email = "report@phishing.support";
	const fileToDataUrl = (f: File) =>
		new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onerror = () => reject(new Error("Failed to read file"));
			reader.onload = () => resolve(String(reader.result || ""));
			reader.readAsDataURL(f);
		});

	const { copy, copied } = useCopy();
	const copyEmail = () => copy(email);

	const addEmailFiles = (incoming: FileList | File[]) => {
		const list = Array.from(incoming);
		if (list.length === 0) return;

		const valid: File[] = [];
		const skipped: string[] = [];
		for (const file of list) {
			if (isEmlFile(file)) valid.push(file);
			else skipped.push(file.name);
		}

		setEmailNotice(skipped.length > 0 ? `Skipped non-.eml ${skipped.length === 1 ? "file" : "files"}: ${skipped.join(", ")}` : null);

		if (valid.length === 0) return;
		// Browser file metadata is not an identity. The intake worker deduplicates the actual bytes.
		const added = valid.map((file): EmailUploadItem => ({ key: crypto.randomUUID(), file, status: "queued" }));
		setEmailItems((current) => [...current, ...added]);
	};

	const removeEmailItem = (key: string) => {
		setEmailItems((current) => current.filter((item) => item.key !== key));
	};

	const clearEmailItems = () => {
		setEmailItems([]);
		setEmailNotice(null);
	};

	const handleUrlSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!url) return;

		setIsSubmitting(true);
		setUrlError(null);
		try {
			let mhtml_base64: string | undefined;
			if (websiteSnapshotFile) {
				if (!websiteSnapshotFile.size) throw new Error("The saved page is empty.");
				if (websiteSnapshotFile.size > MAX_SNAPSHOT_BYTES) {
					throw new Error("MHTML snapshot too large");
				}
				mhtml_base64 = await fileToDataUrl(websiteSnapshotFile);
			}

			const result = await postJson<{ stream_id?: string; receipt_id?: string }>("/api/submissions/website", { url, mhtml_base64, instructions, recheck });
			if (!result.ok) throw new Error(result.error);
			if (!result.data.stream_id || !result.data.receipt_id) throw new Error("The server did not return a case receipt.");
			router.push(receiptLink(result.data.stream_id, result.data.receipt_id));
		} catch (err) {
			console.error(err);
			setUrlError(err instanceof Error ? err.message : "The website could not be submitted.");
		} finally {
			setIsSubmitting(false);
		}
	};

	const updateEmailItem = (key: string, patch: Partial<EmailUploadItem>) => {
		setEmailItems((current) => current.map((item) => (item.key === key ? { ...item, ...patch } : item)));
	};

	const handleFileSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		const pending = emailItems.filter((item) => item.status === "queued" || item.status === "error");
		if (pending.length === 0) return;

		const redirectOnSingleSuccess = emailItems.length === 1 && pending.length === 1;

		setIsSubmitting(true);
		setEmailNotice(null);
		setUploadProgress({ done: 0, total: pending.length });

		try {
			const queue = [...pending];
			let done = 0;

			const uploadOne = async (item: EmailUploadItem) => {
				updateEmailItem(item.key, { status: "uploading", error: undefined });
				const formData = new FormData();
				formData.append("file", item.file);

				const result = await postJson<{ stream_id?: string }>("/api/submissions/email", formData, "The email could not be submitted.");
				done += 1;
				setUploadProgress({ done, total: pending.length });

				if (!result.ok || !result.data.stream_id) {
					updateEmailItem(item.key, {
						status: "error",
						error: result.ok ? "The server did not return a case id." : result.error,
					});
					return;
				}

				updateEmailItem(item.key, { status: "submitted", streamId: result.data.stream_id, error: undefined });
				if (redirectOnSingleSuccess) {
					router.push(`/submissions/${result.data.stream_id}`);
				}
			};

			const workerCount = Math.min(EMAIL_UPLOAD_CONCURRENCY, queue.length);
			await Promise.all(
				Array.from({ length: workerCount }, async () => {
					while (queue.length > 0) {
						const next = queue.shift();
						if (next) await uploadOne(next);
					}
				}),
			);
		} finally {
			setIsSubmitting(false);
			setUploadProgress(null);
		}
	};

	const queuedCount = emailItems.filter((item) => item.status === "queued").length;
	const errorCount = emailItems.filter((item) => item.status === "error").length;
	const submittedCount = emailItems.filter((item) => item.status === "submitted").length;
	const pendingCount = queuedCount + errorCount;

	const emailSubmitLabel = isSubmitting
		? uploadProgress && uploadProgress.total > 1
			? `Reporting ${uploadProgress.done}/${uploadProgress.total}…`
			: "Reporting…"
		: queuedCount === 0 && errorCount > 0
			? `Retry ${errorCount} Failed ${errorCount === 1 ? "Email" : "Emails"}`
			: pendingCount > 1
				? `Report ${pendingCount} Emails`
				: "Report Email";

	return (
		<Card className="w-full max-w-2xl mx-auto">
			<CardHeader>
				<CardTitle>Report a suspicious link or email</CardTitle>
				<CardDescription>We’ll show you what we checked and what happens next.</CardDescription>
			</CardHeader>
			<CardContent>
				<Tabs defaultValue={defaultTab} className="w-full">
					<TabsList className="grid w-full grid-cols-2">
						<TabsTrigger value="url">
							<LinkIcon className="w-4 h-4 mr-2" />
							Website URL
						</TabsTrigger>
						<TabsTrigger value="email">
							<Mail className="w-4 h-4 mr-2" />
							Phishing Email
						</TabsTrigger>
					</TabsList>
					<TabsContent value="url">
						<form onSubmit={handleUrlSubmit} className="space-y-4 pt-4">
							<div className="space-y-2">
								<Label htmlFor="url">Website URL</Label>
								<Input
									id="url"
									inputMode="url"
									autoCapitalize="none"
									autoCorrect="off"
									spellCheck={false}
									disabled={isSubmitting}
									placeholder="https://suspicious-site.com/login"
									value={url}
									onChange={(e) => setUrl(e.target.value)}
									required
								/>
							</div>

							<Options label="Visit options" selection={websiteSnapshotFile?.name ?? (recheck ? "Exact link check" : undefined)}>
								<label className="flex items-start gap-2 text-sm">
									<input
										className="mt-0.5 size-4 shrink-0 accent-primary"
										type="checkbox"
										disabled={isSubmitting || !!websiteSnapshotFile}
										checked={recheck}
										onChange={(event) => setRecheck(event.target.checked)}
									/>
									Check this exact link even if the site already has a case
								</label>
								<div className="space-y-1.5">
									<Label htmlFor="websiteSnapshot">Saved page</Label>
									<Input
										id="websiteSnapshot"
										type="file"
										accept=".mhtml,.mht"
										aria-describedby="snapshot-help"
										disabled={isSubmitting || recheck}
										onChange={(event) => setWebsiteSnapshotFile(event.target.files?.[0] ?? null)}
									/>
									<p id="snapshot-help" className="text-xs text-muted-foreground">
										Attach an MHTML file up to 25 MB for analysis in place of a live check.
									</p>
									{websiteSnapshotFile && (
										<button type="button" className="min-h-10 text-sm text-primary underline" disabled={isSubmitting} onClick={(event) => {
											const input = event.currentTarget.form?.elements.namedItem("websiteSnapshot");
											if (input instanceof HTMLInputElement) input.value = "";
											setWebsiteSnapshotFile(null);
										}}>Remove saved page</button>
									)}
								</div>
							</Options>
							<Options label="Instructions" selection={instructions.browser.trim() || instructions.analysis.trim() ? "Added" : undefined}>
								<ReporterInstructionsFields value={instructions} onChange={setInstructions} disabled={isSubmitting} />
							</Options>
							<SubmissionNotice kind="website" />
							<Button type="submit" aria-describedby="website-notice" className="h-11 w-full" disabled={isSubmitting}>
								{isSubmitting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
								Report Website
							</Button>
							{urlError ? <p role="alert" className="text-sm text-destructive">{urlError}</p> : null}
						</form>
					</TabsContent>
					<TabsContent value="email">
						<form onSubmit={handleFileSubmit} className="space-y-4 pt-4">
							<div className="space-y-2">
								<div className="flex items-center justify-between gap-2">
									<Label id="email-files-label" htmlFor="file">Email files (.eml)</Label>
									{emailItems.length > 0 ? (
										<button
											type="button"
											onClick={clearEmailItems}
											disabled={isSubmitting}
											className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
										>
											Clear all
										</button>
									) : null}
								</div>
								<div className="flex items-center justify-center w-full">
									<label
										htmlFor="file"
										onDragEnter={(e) => {
											e.preventDefault();
											e.stopPropagation();
											if (!isSubmitting) setIsDraggingEml(true);
										}}
										onDragOver={(e) => {
											e.preventDefault();
											e.stopPropagation();
											if (!isSubmitting) setIsDraggingEml(true);
										}}
										onDragLeave={(e) => {
											e.preventDefault();
											e.stopPropagation();
											if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
												setIsDraggingEml(false);
											}
										}}
										onDrop={(e) => {
											e.preventDefault();
											e.stopPropagation();
											setIsDraggingEml(false);
											if (!isSubmitting && e.dataTransfer.files.length > 0) {
												addEmailFiles(e.dataTransfer.files);
											}
										}}
										className={cn(
											"flex flex-col items-center justify-center w-full h-32 border-2 border-dashed rounded-lg cursor-pointer transition-colors bg-muted/50 hover:bg-muted focus-within:outline-2 focus-within:outline-ring focus-within:outline-offset-2",
											isDraggingEml && "border-primary bg-muted",
											isSubmitting && "pointer-events-none opacity-60",
										)}
									>
										<div className="flex flex-col items-center justify-center pt-5 pb-6">
											<Upload className="w-8 h-8 mb-2 text-muted-foreground" />
											<p className="mb-2 text-sm text-muted-foreground">
												<span className="font-semibold">Choose files</span> or drag and drop
											</p>
											<p className="text-xs text-muted-foreground">One or more .eml files</p>
										</div>
										<input
											id="file"
											aria-labelledby="email-files-label"
											type="file"
											multiple
											className="sr-only"
											accept=".eml,message/rfc822"
											disabled={isSubmitting}
											onChange={(e) => {
												if (e.target.files) addEmailFiles(e.target.files);
												e.target.value = "";
											}}
										/>
									</label>
								</div>
								<div role="status" aria-atomic="true" className="space-y-1 text-sm text-muted-foreground empty:hidden">
									{emailNotice ? <p className="wrap-anywhere text-destructive">{emailNotice}</p> : null}
									{uploadProgress ? <p>Uploading {uploadProgress.done} of {uploadProgress.total}…</p> : emailItems.length > 0 ? (
										<p>{[queuedCount && `${queuedCount} ready`, submittedCount && `${submittedCount} submitted`, errorCount && `${errorCount} failed`].filter(Boolean).join(" · ")}</p>
									) : null}
								</div>
								{emailItems.length > 0 ? (
									<ul className="divide-y rounded-md border text-sm">
										{emailItems.map((item) => (
											<li key={item.key} className="flex items-center justify-between gap-3 px-3 py-2">
												<div className="min-w-0 flex-1">
													<p className="truncate font-medium">{item.file.name}</p>
													<p className="text-xs text-muted-foreground">
														{formatFileSize(item.file.size)}
														{item.error ? <span className="text-destructive"> · {item.error}</span> : null}
													</p>
												</div>
												<div className="flex shrink-0 items-center gap-2">
													{item.status === "uploading" ? (
														<Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Uploading" />
													) : item.status === "submitted" && item.streamId ? (
														<Link
															href={`/submissions/${item.streamId}`}
															target="_blank"
															rel="noopener noreferrer"
															className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 hover:underline dark:text-emerald-400"
														>
															<CheckCircle2 className="h-3.5 w-3.5" />
															View case
															<ExternalLink className="h-3 w-3" />
														</Link>
													) : item.status === "error" ? (
														<AlertCircle className="h-4 w-4 text-destructive" aria-label="Failed" />
													) : null}
													{item.status !== "uploading" ? (
														<button
															type="button"
															onClick={() => removeEmailItem(item.key)}
															disabled={isSubmitting}
															aria-label={`Remove ${item.file.name}`}
															className="flex size-10 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
														>
															<X className="h-3.5 w-3.5" />
														</button>
													) : null}
												</div>
											</li>
										))}
									</ul>
								) : null}
							</div>
							<SubmissionNotice kind="email" />
							<Button type="submit" aria-describedby="email-notice" className="h-11 w-full" disabled={isSubmitting || pendingCount === 0}>
								{isSubmitting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
								{emailSubmitLabel}
							</Button>
						</form>

						<div className="mt-5 space-y-1 rounded-lg bg-muted/50 px-3 py-4 text-center text-sm">
							<p>Or forward the original message as an attachment to</p>
							<button type="button" className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-md px-2 font-semibold text-primary hover:underline focus-visible:outline-2" onClick={copyEmail} aria-label={`Copy ${email}`}>
								<span className="wrap-anywhere">{email}</span>
								{copied ? <CheckCircle2 className="size-4 shrink-0" aria-hidden /> : <Copy className="size-4 shrink-0" aria-hidden />}
							</button>
							<p aria-live="polite" className="text-xs text-muted-foreground">{copied ? "Address copied" : "Choose “Forward as attachment” in your email app."}</p>
						</div>
					</TabsContent>
				</Tabs>
			</CardContent>
		</Card>
	);
}
