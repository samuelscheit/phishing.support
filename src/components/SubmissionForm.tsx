"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCopy } from "@/components/useCopy";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Label } from "@/components/ui/label";
import { AlertCircle, CheckCircle2, ChevronDown, ExternalLink, Link as LinkIcon, Loader2, Mail, Upload, X } from "lucide-react";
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

function fileKey(file: File): string {
	return `${file.name}:${file.size}:${file.lastModified}`;
}

function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The report form; `defaultTab` opens it on the email or the website tab. */
export function SubmissionForm({ defaultTab = "url" }: { defaultTab?: "email" | "url" }) {
	const router = useRouter();
	const [url, setUrl] = useState("");
	const [emailItems, setEmailItems] = useState<EmailUploadItem[]>([]);
	const [isDraggingEml, setIsDraggingEml] = useState(false);
	const [emailNotice, setEmailNotice] = useState<string | null>(null);
	const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
	const [showWebsiteSnapshotInput, setShowWebsiteSnapshotInput] = useState(false);
	const [websiteSnapshotFile, setWebsiteSnapshotFile] = useState<File | null>(null);
	const [showInstructions, setShowInstructions] = useState(false);
	const [instructions, setInstructions] = useState(instructionsDraft);
	const [urlError, setUrlError] = useState<string | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const email = "report@phishing.support";
	const websiteSnapshotInputRef = useRef<HTMLInputElement | null>(null);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key !== "Shift" || e.repeat) return;

			const el = document.activeElement as HTMLElement | null;
			const tag = el?.tagName?.toLowerCase();
			const isTypingTarget = tag === "input" || tag === "textarea" || el?.isContentEditable;
			if (isTypingTarget) return;

			setShowWebsiteSnapshotInput((v) => !v);
		};

		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	useEffect(() => {
		if (!showWebsiteSnapshotInput) {
			setWebsiteSnapshotFile(null);
			return;
		}
		websiteSnapshotInputRef.current?.focus();
	}, [showWebsiteSnapshotInput]);

	const fileToDataUrl = (f: File) =>
		new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onerror = () => reject(new Error("Failed to read file"));
			reader.onload = () => resolve(String(reader.result || ""));
			reader.readAsDataURL(f);
		});

	const { copy } = useCopy();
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
		setEmailItems((current) => {
			const seen = new Set(current.map((item) => item.key));
			const added: EmailUploadItem[] = [];
			for (const file of valid) {
				const key = fileKey(file);
				if (seen.has(key)) continue;
				seen.add(key);
				added.push({ key, file, status: "queued" });
			}
			return added.length > 0 ? [...current, ...added] : current;
		});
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
			if (showWebsiteSnapshotInput && websiteSnapshotFile) {
				const MAX_MHTML_BYTES = 25 * 1024 * 1024;
				if (websiteSnapshotFile.size > MAX_MHTML_BYTES) {
					throw new Error("MHTML snapshot too large");
				}
				mhtml_base64 = await fileToDataUrl(websiteSnapshotFile);
			}

			// The snapshot field is the reporter's expert mode: there a site that
			// already has a case is analyzed and reported again in a new one.
			const result = await postJson<{ stream_id?: string }>("/api/submissions/website", { url, mhtml_base64, rereport: showWebsiteSnapshotInput, instructions });
			if (!result.ok) throw new Error(result.error);
			if (result.data.stream_id) router.push(`/submissions/${result.data.stream_id}`);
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
				<CardTitle>Submit Phishing Threat</CardTitle>
				<CardDescription>Submit a suspicious website URL or email for analysis and to report it.</CardDescription>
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
									placeholder="https://suspicious-site.com/login"
									value={url}
									onChange={(e) => setUrl(e.target.value)}
									required
								/>
							</div>

							{showWebsiteSnapshotInput ? (
								<div className="space-y-2">
									<div className="flex items-center justify-between gap-2">
										<Label htmlFor="websiteSnapshot">Website snapshot (optional)</Label>
										<span className="text-xs text-muted-foreground">
											Press Shift to {showWebsiteSnapshotInput ? "hide" : "show"}
										</span>
									</div>
									<Input
										ref={websiteSnapshotInputRef}
										id="websiteSnapshot"
										type="file"
										accept=".mhtml,.mht"
										onChange={(e) => setWebsiteSnapshotFile(e.target.files?.[0] || null)}
									/>
									{websiteSnapshotFile ? (
										<p className="text-xs text-muted-foreground">Selected: {websiteSnapshotFile.name}</p>
									) : (
										<p className="text-xs text-muted-foreground">
											Upload an MHTML snapshot to analyze without loading the live site.
										</p>
									)}
								</div>
							) : undefined}
							<div className="rounded-md border">
								<button
									type="button"
									className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm font-medium"
									aria-expanded={showInstructions}
									aria-controls="website-instructions"
									onClick={() => setShowInstructions((v) => !v)}
								>
									<span>
										Instructions <span className="font-normal text-muted-foreground">(optional)</span>
									</span>
									<ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", showInstructions && "rotate-180")} />
								</button>
								{showInstructions ? (
									<div id="website-instructions" className="border-t px-3 pb-3 pt-3">
										<ReporterInstructionsFields value={instructions} onChange={setInstructions} disabled={isSubmitting} />
									</div>
								) : null}
							</div>
							<Button type="submit" className="w-full" disabled={isSubmitting}>
								{isSubmitting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
								{showWebsiteSnapshotInput ? "Report Website (again)" : "Report Website"}
							</Button>
							{urlError ? <p className="text-sm text-destructive">{urlError}</p> : null}
						</form>
					</TabsContent>
					<TabsContent value="email">
						<form onSubmit={handleFileSubmit} className="space-y-4 pt-4">
							<div className="space-y-2">
								<div className="flex items-center justify-between gap-2">
									<Label htmlFor="file">Email Files (.eml)</Label>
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
											"flex flex-col items-center justify-center w-full h-32 border-2 border-dashed rounded-lg cursor-pointer transition-colors bg-muted/50 hover:bg-muted",
											isDraggingEml && "border-primary bg-muted",
											isSubmitting && "pointer-events-none opacity-60",
										)}
									>
										<div className="flex flex-col items-center justify-center pt-5 pb-6">
											<Upload className="w-8 h-8 mb-2 text-muted-foreground" />
											<p className="mb-2 text-sm text-muted-foreground">
												<span className="font-semibold">Click to upload</span> or drag and drop
											</p>
											<p className="text-xs text-muted-foreground">One or more .eml files</p>
										</div>
										<Input
											id="file"
											type="file"
											multiple
											className="hidden"
											accept=".eml,message/rfc822"
											disabled={isSubmitting}
											onChange={(e) => {
												if (e.target.files) addEmailFiles(e.target.files);
												e.target.value = "";
											}}
										/>
									</label>
								</div>
								{emailNotice ? <p className="text-xs text-destructive">{emailNotice}</p> : null}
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
															className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
														>
															<X className="h-3.5 w-3.5" />
														</button>
													) : null}
												</div>
											</li>
										))}
									</ul>
								) : null}
								{submittedCount > 0 && !isSubmitting && pendingCount === 0 ? (
									<p className="text-xs text-muted-foreground">
										Submitted {submittedCount} {submittedCount === 1 ? "email" : "emails"}. Open any case above or add more `.eml` files.
									</p>
								) : null}
							</div>
							<Button type="submit" className="w-full" disabled={isSubmitting || pendingCount === 0}>
								{isSubmitting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
								{emailSubmitLabel}
							</Button>
						</form>

						{/* Notice: forwarding instructions for users who prefer email forwarding */}
						<div className="mt-6 flex justify-center">
							{/* Prominent clickable email block - copies address on click */}
							<div
								role="button"
								tabIndex={0}
								onKeyDown={(e: React.KeyboardEvent) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										copyEmail();
									}
								}}
								className={`cursor-pointer w-full px-6 py-4 rounded-lg shadow-sm border transition-colors bg-blue-50 text-center text-blue-800 border-blue-200 hover:bg-blue-100`}
								onClick={() => copyEmail()}
							>
								<p className={`text-sm text-blue-900 font-medium select-none"}`}>
									You can also forward phishing emails directly to:
								</p>
								<p className={`select-all mt-1 text-lg sm:text-xl font-semibold text-blue-900`}>report@phishing.support</p>
								<p className={`text-sm mt-1 text-blue-800 select-none"}`}>
									Right click on the original mail and choose "Forward as Attachment" (.eml) for best results.
								</p>
							</div>
						</div>
					</TabsContent>
				</Tabs>
			</CardContent>
		</Card>
	);
}
