"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronUp, Clock, Inbox, KeyRound, LogOut, RefreshCw } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { postJson } from "@/lib/http/client";
import type { MjpSessionPublicView } from "@/lib/referral/mjp/repository";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { cn } from "@/lib/util/cn";
import { ErrorLine } from "../DraftedMail";

function formatRemaining(targetMs: number | undefined, nowMs: number): string {
	if (!targetMs) return "–";
	const diffSec = Math.floor((targetMs - nowMs) / 1000);
	if (diffSec <= 0) return "expired";
	const hours = Math.floor(diffSec / 3600);
	const mins = Math.floor((diffSec % 3600) / 60);
	const secs = diffSec % 60;
	if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
	return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function statusDotClass(status: MjpSessionPublicView["status"]): string {
	if (status === "active") return "bg-emerald-500";
	if (status === "expired") return "bg-amber-500";
	return "bg-zinc-400";
}

export function MjpSessionPanel({
	initialSession,
	onSessionChange,
}: {
	initialSession: MjpSessionPublicView;
	compact?: boolean;
	onSessionChange?: (session: MjpSessionPublicView) => void;
}) {
	const router = useRouter();
	const [session, setSession] = useState<MjpSessionPublicView>(initialSession);
	const [nowMs, setNowMs] = useState(() => Date.now());
	const [expanded, setExpanded] = useState(false);
	const [rawInput, setRawInput] = useState("");
	const [jsessionId, setJsessionId] = useState("");
	const [xsrfToken, setXsrfToken] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [notice, setNotice] = useState<string>();

	useEffect(() => {
		setSession(initialSession);
	}, [initialSession]);

	useEffect(() => {
		if (session.status !== "active") return;
		const timer = setInterval(() => setNowMs(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [session.status]);

	const applySession = (next: MjpSessionPublicView) => {
		setSession(next);
		onSessionChange?.(next);
		if (next.status === "active") setExpanded(false);
		router.refresh();
	};

	const handleConnect = async () => {
		setBusy(true);
		setError(undefined);
		setNotice(undefined);
		const res = await postJson<{ session: MjpSessionPublicView; dispatchedCount?: number }>("/api/operator/mjp/session", {
			action: "connect",
			...(rawInput.trim() ? { raw: rawInput } : {}),
			...(jsessionId.trim() ? { jsessionId } : {}),
			...(xsrfToken.trim() ? { xsrfToken } : {}),
		});
		setBusy(false);
		if (!res.ok) {
			setError(res.error);
			return;
		}
		setRawInput("");
		setJsessionId("");
		setXsrfToken("");
		if (res.data?.session) applySession(res.data.session);
		if (res.data?.dispatchedCount) {
			setNotice(`Session connected and ${res.data.dispatchedCount} queued MJP filing(s) dispatched automatically.`);
		} else {
			setNotice("MJP session connected and verified.");
		}
	};

	const handleSync = async () => {
		setBusy(true);
		setError(undefined);
		setNotice(undefined);
		const res = await postJson<{
			session: MjpSessionPublicView;
			updatedSubmissions?: number;
			dispatchedSent?: number;
			incomingTotal?: number;
			incomingUnread?: number;
		}>("/api/operator/mjp/session", { action: "sync" });
		setBusy(false);
		if (!res.ok) {
			setError(res.error);
			return;
		}
		if (res.data?.session) applySession(res.data.session);
		setNotice(
			`Synced: ${res.data?.updatedSubmissions ?? 0} status update(s), ${res.data?.dispatchedSent ?? 0} queued filing(s) dispatched.`,
		);
	};

	const handleDisconnect = async () => {
		setBusy(true);
		setError(undefined);
		setNotice(undefined);
		const res = await postJson<{ session: MjpSessionPublicView }>("/api/operator/mjp/session", { action: "disconnect" });
		setBusy(false);
		if (!res.ok) {
			setError(res.error);
			return;
		}
		if (res.data?.session) {
			applySession(res.data.session);
			setExpanded(false);
		}
	};

	const active = session.status === "active";

	return (
		<div
			className={cn(
				"min-w-0 overflow-hidden rounded-xl border bg-background shadow-2xs transition-colors",
				session.status === "expired" && "border-amber-300/80",
				active && "border-emerald-200/80",
			)}
		>
			<div className="flex items-center justify-between gap-3 px-4 py-2.5">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-2.5 sm:gap-y-1">
					<div className="flex min-w-0 items-center gap-2 text-sm">
						<span
							aria-hidden
							className={cn("size-2 shrink-0 rounded-full", statusDotClass(session.status))}
						/>
						<span className="truncate font-medium text-foreground">Mein Justizpostfach (MJP)</span>
					</div>
					<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-4 text-xs text-muted-foreground sm:pl-0">
						<span>
							{active ? (
								<>
									Connected
									{session.userDisplayName ? <> as <span className="font-medium text-foreground">{session.userDisplayName}</span></> : null}
									{" · "}
									<span className="tabular-nums">{formatRemaining(session.absoluteTimeout, nowMs)} left</span>
								</>
							) : session.status === "expired" ? (
								"Session expired"
							) : (
								"Not connected"
							)}
						</span>
						{session.incomingUnreadCount > 0 && (
							<Badge variant="secondary" className="h-5 gap-1 px-1.5 text-[11px] font-medium">
								<Inbox className="size-3" />
								{session.incomingUnreadCount} unread
							</Badge>
						)}
					</div>
				</div>

				<div className="flex shrink-0 items-center gap-1.5">
					{active && (
						<Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={handleSync}>
							<RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
							Sync
						</Button>
					)}
					<Button
						size="sm"
						variant={expanded ? "secondary" : "outline"}
						className="h-7 gap-1 px-2.5 text-xs"
						disabled={busy}
						aria-expanded={expanded}
						onClick={() => setExpanded((prev) => !prev)}
					>
						{active ? "Manage" : expanded ? "Close" : "Connect"}
						{expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
					</Button>
				</div>
			</div>

			{expanded && (
				<div className="space-y-4 border-t border-border/80 bg-muted/20 px-4 py-4">
					{active ? (
						<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-background px-3.5 py-2.5 text-xs text-muted-foreground">
							<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
								{session.userSafeId ? (
									<span>
										SAFE-ID <span className="font-mono text-foreground">{session.userSafeId}</span>
									</span>
								) : null}
								<span className="inline-flex items-center gap-1">
									<Clock className="size-3" />
									Inactivity (auto keep-alive):{" "}
									<span className="font-mono text-foreground">{formatRemaining(session.inactivityTimeout, nowMs)}</span>
								</span>
								<span>
									Max session (~2h):{" "}
									<span className="font-mono text-foreground">{formatRemaining(session.absoluteTimeout, nowMs)}</span>
								</span>
								<span>
									Inbox: {session.incomingCount} {session.incomingCount === 1 ? "message" : "messages"}
									{session.latestIncomingAt ? ` · latest ${formatUtcDateTime(session.latestIncomingAt)}` : ""}
								</span>
							</div>
							<Button
								size="sm"
								variant="ghost"
								className="h-7 px-2 text-xs text-destructive hover:text-destructive"
								disabled={busy}
								onClick={handleDisconnect}
							>
								<LogOut className="size-3.5" />
								Disconnect
							</Button>
						</div>
					) : (
						<p className="text-xs text-muted-foreground">
							{session.lastError ?? "Sign in to mjp.justiz.de with BundID, then paste a cURL command, Cookie header, or JSESSIONID + XSRF-TOKEN below."}
						</p>
					)}

					<div className="space-y-3">
						<label className="block space-y-1.5">
							<span className="text-xs font-medium text-muted-foreground">
								{active ? "Renew cookies — paste " : "Paste "}cURL command or Cookie header from DevTools (<code className="font-mono">mjp.justiz.de</code>)
							</span>
							<Textarea
								value={rawInput}
								onChange={(e) => setRawInput(e.target.value)}
								placeholder="curl 'https://api.mjp.justiz.de/api/v1/public/session/keep-alive' -H 'cookie: XSRF-TOKEN=...; JSESSIONID=...' -H 'x-xsrf-token: ...'"
								className="min-h-20 bg-background font-mono text-xs"
							/>
						</label>
						<div className="grid gap-3 sm:grid-cols-2">
							<label className="block space-y-1">
								<span className="text-xs font-medium text-muted-foreground">Or JSESSIONID</span>
								<Input
									value={jsessionId}
									onChange={(e) => setJsessionId(e.target.value)}
									placeholder="JSESSIONID"
									className="h-8 bg-background font-mono text-xs"
								/>
							</label>
							<label className="block space-y-1">
								<span className="text-xs font-medium text-muted-foreground">and XSRF-TOKEN</span>
								<Input
									value={xsrfToken}
									onChange={(e) => setXsrfToken(e.target.value)}
									placeholder="XSRF-TOKEN"
									className="h-8 bg-background font-mono text-xs"
								/>
							</label>
						</div>
						<div className="flex flex-wrap items-center gap-3">
							<Button
								size="sm"
								disabled={busy || (!rawInput.trim() && (!jsessionId.trim() || !xsrfToken.trim()))}
								onClick={handleConnect}
							>
								<KeyRound className="size-3.5" />
								{busy ? "Verifying session…" : "Connect & verify"}
							</Button>
							<span className="text-xs text-muted-foreground">
								Cookies are stored server-side only and never returned to the browser.
							</span>
						</div>
					</div>
				</div>
			)}

			{(error || notice) && (
				<div className="border-t border-border/80 bg-muted/15 px-4 py-2 text-xs">
					<ErrorLine error={error} />
					{notice && <p className="text-emerald-700">{notice}</p>}
				</div>
			)}
		</div>
	);
}
