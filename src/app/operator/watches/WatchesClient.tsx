"use client";

import { useState, type FormEvent } from "react";
import { Eye, Plus, RefreshCw, Trash2 } from "lucide-react";

import type { RedirectorWatchListItem } from "@/lib/abuse/origin/redirector_watch";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

function formatUtc(iso: string | null): string {
	if (!iso) return "—";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function formatInterval(minutes: number): string {
	if (minutes < 60) return `Every ${minutes}m`;
	if (minutes % 60 === 0) return `Every ${minutes / 60}h`;
	return `Every ${minutes}m`;
}

export function WatchesClient({ initialWatches }: { initialWatches: RedirectorWatchListItem[] }) {
	const [watches, setWatches] = useState<RedirectorWatchListItem[]>(initialWatches);
	const [url, setUrl] = useState("");
	const [note, setNote] = useState("");
	const [intervalHours, setIntervalHours] = useState(24);
	const [doorway, setDoorway] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	async function handleAdd(event: FormEvent) {
		event.preventDefault();
		setError(null);
		setNotice(null);
		setSubmitting(true);
		try {
			const response = await fetch("/api/operator/watches", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url, note, intervalHours, doorway }),
			});
			const data = (await response.json()) as { error?: string; watches?: RedirectorWatchListItem[]; created?: boolean; url?: string };
			if (!response.ok) {
				setError(data.error || "Could not add watch.");
				return;
			}
			if (data.watches) setWatches(data.watches);
			setNotice(data.created ? `Watch enrolled and queued for immediate check: ${data.url}` : `Existing watch promoted to manual and queued now: ${data.url}`);
			setUrl("");
			setNote("");
			setDoorway(false);
		} catch {
			setError("Network error while adding watch.");
		} finally {
			setSubmitting(false);
		}
	}

	async function handleTrigger(id: string) {
		setError(null);
		setNotice(null);
		setBusyId(id);
		try {
			const response = await fetch(`/api/operator/watches/${id}`, { method: "POST" });
			const data = (await response.json()) as { error?: string; watches?: RedirectorWatchListItem[] };
			if (!response.ok) {
				setError(data.error || "Could not trigger check.");
				return;
			}
			if (data.watches) setWatches(data.watches);
			setNotice("Queued for an immediate browser check.");
		} catch {
			setError("Network error while triggering watch.");
		} finally {
			setBusyId(null);
		}
	}

	async function handleRemove(id: string) {
		setError(null);
		setNotice(null);
		setBusyId(id);
		try {
			const response = await fetch(`/api/operator/watches/${id}`, { method: "DELETE" });
			const data = (await response.json()) as { error?: string; watches?: RedirectorWatchListItem[] };
			if (!response.ok) {
				setError(data.error || "Could not remove watch.");
				return;
			}
			if (data.watches) setWatches(data.watches);
			setNotice("Watch removed.");
		} catch {
			setError("Network error while removing watch.");
		} finally {
			setBusyId(null);
		}
	}

	const activeCount = watches.filter((w) => w.status === "queued" || w.status === "running").length;
	const failedCount = watches.filter((w) => w.status === "failed").length;

	return (
		<div className="space-y-6">
			<form onSubmit={handleAdd} className="rounded-xl border bg-background p-4 shadow-xs space-y-3">
				<div className="flex items-center gap-2 text-sm font-medium text-foreground">
					<Eye className="h-4 w-4 text-muted-foreground" />
					Add URL or redirector to watch
				</div>
				<div className="grid gap-3 sm:grid-cols-12">
					<div className="sm:col-span-6">
						<Input
							type="url"
							required
							value={url}
							onChange={(e) => setUrl(e.target.value)}
							placeholder="https://notchy.s.gy/dev"
							aria-label="URL to watch"
						/>
					</div>
					<div className="sm:col-span-3">
						<Input
							type="text"
							value={note}
							onChange={(e) => setNote(e.target.value)}
							placeholder="Optional note (campaign / source)"
							aria-label="Optional note"
						/>
					</div>
					<div className="sm:col-span-3 flex items-center gap-2">
						<select
							value={intervalHours}
							onChange={(e) => setIntervalHours(Number(e.target.value))}
							aria-label="Check interval"
							className="h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground"
						>
							<option value={6}>Every 6h</option>
							<option value={12}>Every 12h</option>
							<option value={24}>Every 24h</option>
							<option value={48}>Every 48h</option>
						</select>
						<Button type="submit" disabled={submitting} className="flex-1 gap-1.5">
							<Plus className="h-4 w-4" />
							{submitting ? "Adding…" : "Watch"}
						</Button>
					</div>
				</div>
				<label className="inline-flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
					<input
						type="checkbox"
						checked={doorway}
						onChange={(e) => setDoorway(e.target.checked)}
						className="rounded border-input"
					/>
					Treat as interactive doorway page (watch HTML changes instead of HTTP redirects)
				</label>
				{error ? <p className="text-xs text-destructive">{error}</p> : null}
				{notice ? <p className="text-xs text-emerald-700 dark:text-emerald-400">{notice}</p> : null}
			</form>

			<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
				<span>
					{activeCount} active {activeCount === 1 ? "watch" : "watches"}
					{failedCount > 0 ? ` · ${failedCount} failed` : ""}
				</span>
			</div>

			{watches.length === 0 ? (
				<div className="rounded-xl border border-dashed bg-background py-12 text-center text-sm text-muted-foreground">
					No redirector watches are active.
				</div>
			) : (
				<div className="divide-y rounded-xl border bg-background shadow-xs">
					{watches.map((watch) => (
						<div key={watch.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
							<div className="min-w-0 space-y-1.5">
								<div className="flex flex-wrap items-center gap-1.5">
									<Badge variant={watch.status === "failed" ? "destructive" : watch.status === "running" ? "default" : "secondary"}>
										{watch.status}
									</Badge>
									{watch.manual ? <Badge variant="outline">Manual</Badge> : null}
									{watch.doorway ? <Badge variant="outline">Doorway</Badge> : null}
									<Badge variant="outline">{formatInterval(watch.intervalMinutes)}</Badge>
									{watch.reportId ? (
										<span className="text-xs text-muted-foreground">Report #{watch.reportId}</span>
									) : null}
								</div>
								<div className="break-all font-mono text-xs text-foreground">{watch.url}</div>
								{watch.note ? <p className="text-xs text-muted-foreground">{watch.note}</p> : null}
								<div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
									<span>Checks: {watch.checks}{watch.misses > 0 ? ` (${watch.misses} misses)` : ""}</span>
									<span>Next: {formatUtc(watch.nextAttemptAt)}</span>
									{watch.lastCheckedAt ? <span>Last checked: {formatUtc(watch.lastCheckedAt)}</span> : null}
									{watch.lastOutcome ? <span>Last outcome: {watch.lastOutcome}</span> : null}
								</div>
								{watch.sites.length > 0 ? (
									<div className="flex flex-wrap items-center gap-1 pt-0.5 text-xs text-muted-foreground">
										<span>Seen destinations:</span>
										{watch.sites.map((site) => (
											<code key={site} className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground">{site}</code>
										))}
									</div>
								) : null}
								{watch.lastError ? (
									<p className="text-xs text-destructive break-words">Error: {watch.lastError}</p>
								) : null}
							</div>
							<div className="flex shrink-0 items-center gap-2">
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={busyId === watch.id || watch.status === "running"}
									onClick={() => handleTrigger(watch.id)}
									className="gap-1.5"
								>
									<RefreshCw className="h-3.5 w-3.5" />
									{watch.status === "failed" ? "Retry now" : "Check now"}
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={busyId === watch.id || watch.status === "running"}
									onClick={() => handleRemove(watch.id)}
									aria-label={`Remove watch for ${watch.url}`}
									className="text-muted-foreground hover:text-destructive"
								>
									<Trash2 className="h-3.5 w-3.5" />
								</Button>
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
