"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Clock, Inbox, KeyRound, LogOut, RefreshCw, ShieldCheck, ShieldOff } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
	if (diffSec <= 0) return "abgelaufen";
	const hours = Math.floor(diffSec / 3600);
	const mins = Math.floor((diffSec % 3600) / 60);
	const secs = diffSec % 60;
	if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
	return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function sessionBadge(status: MjpSessionPublicView["status"]): { label: string; className: string } {
	if (status === "active") return { label: "MJP verbunden", className: "border-emerald-300 bg-emerald-50 text-emerald-800" };
	if (status === "expired") return { label: "MJP abgelaufen", className: "border-amber-300 bg-amber-50 text-amber-900" };
	return { label: "MJP nicht verbunden", className: "border-slate-200 bg-slate-50 text-slate-700" };
}

export function MjpSessionPanel({
	initialSession,
	compact = false,
	onSessionChange,
}: {
	initialSession: MjpSessionPublicView;
	compact?: boolean;
	onSessionChange?: (session: MjpSessionPublicView) => void;
}) {
	const router = useRouter();
	const [session, setSession] = useState<MjpSessionPublicView>(initialSession);
	const [nowMs, setNowMs] = useState(() => Date.now());
	const [showConnect, setShowConnect] = useState(initialSession.status !== "active");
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

	const badge = sessionBadge(session.status);

	const applySession = (next: MjpSessionPublicView) => {
		setSession(next);
		onSessionChange?.(next);
		if (next.status === "active") setShowConnect(false);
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
			setNotice(`Sitzung verbunden und ${res.data.dispatchedCount} eingereihte MJP-Sendung(en) automatisch versendet.`);
		} else {
			setNotice("MJP-Sitzung verbunden und verifiziert.");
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
			`Synchronisiert: ${res.data?.updatedSubmissions ?? 0} Ausgangsstatus aktualisiert, ${res.data?.dispatchedSent ?? 0} aus Warteschlange versendet.`,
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
			setShowConnect(true);
		}
	};

	return (
		<Card className={cn(session.status === "expired" && "border-amber-300", session.status === "active" && "border-emerald-200")}>
			<CardHeader className={cn("gap-1", compact ? "pb-2 pt-4" : "pb-3")}>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<CardTitle className="flex flex-wrap items-center gap-2 text-base">
						{session.status === "active" ? <ShieldCheck className="h-4 w-4 text-emerald-700" /> : <ShieldOff className="h-4 w-4 text-muted-foreground" />}
						Mein Justizpostfach (MJP)
						<Badge variant="outline" className={badge.className}>{badge.label}</Badge>
						{session.incomingUnreadCount > 0 && (
							<Badge variant="secondary" className="gap-1">
								<Inbox className="h-3 w-3" />
								{session.incomingUnreadCount} ungelesen im Posteingang
							</Badge>
						)}
					</CardTitle>
					<div className="flex flex-wrap items-center gap-2">
						{session.status === "active" && (
							<>
								<Button size="sm" variant="outline" disabled={busy} onClick={handleSync}>
									<RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} />
									Sync now
								</Button>
								<Button size="sm" variant="ghost" disabled={busy} onClick={() => setShowConnect((v) => !v)}>
									<KeyRound className="h-3.5 w-3.5" />
									Cookies erneuern
								</Button>
								<Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={busy} onClick={handleDisconnect}>
									<LogOut className="h-3.5 w-3.5" />
									Disconnect
								</Button>
							</>
						)}
						{session.status !== "active" && (
							<Button size="sm" variant="outline" onClick={() => setShowConnect((v) => !v)}>
								<KeyRound className="h-3.5 w-3.5" />
								{showConnect ? "Ausblenden" : "MJP-Sitzung verbinden"}
							</Button>
						)}
					</div>
				</div>
				<CardDescription className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
					{session.status === "active" ? (
						<>
							<span>
								Benutzer: <strong className="text-foreground">{session.userDisplayName ?? "unbekannt"}</strong>
								{session.userSafeId ? <> · SAFE-ID <span className="font-mono">{session.userSafeId}</span></> : null}
							</span>
							<span className="inline-flex items-center gap-1">
								<Clock className="h-3 w-3" />
								Inaktivität (auto-verlängert): <span className="font-mono text-foreground">{formatRemaining(session.inactivityTimeout, nowMs)}</span>
							</span>
							<span className="inline-flex items-center gap-1">
								Max. Sitzung (~2h): <span className="font-mono text-foreground">{formatRemaining(session.absoluteTimeout, nowMs)}</span>
							</span>
							<span>
								Posteingang: {session.incomingCount} Nachricht(en)
								{session.latestIncomingAt ? ` · neueste ${formatUtcDateTime(session.latestIncomingAt)}` : ""}
							</span>
						</>
					) : (
						<span>
							{session.lastError ?? "Mit BundID in mjp.justiz.de anmelden und cURL / Cookie-Header oder JSESSIONID + XSRF-TOKEN einfügen."}
						</span>
					)}
				</CardDescription>
			</CardHeader>

			{showConnect && (
				<CardContent className="space-y-3 border-t pt-3">
					<label className="block space-y-1">
						<span className="text-xs font-medium text-muted-foreground">
							cURL-Befehl oder Cookie-Header aus DevTools (<code>mjp.justiz.de</code>) – erkennt <code>JSESSIONID</code> &amp; <code>XSRF-TOKEN</code> automatisch
						</span>
						<Textarea
							value={rawInput}
							onChange={(e) => setRawInput(e.target.value)}
							placeholder="curl 'https://api.mjp.justiz.de/api/v1/public/session/keep-alive' -H 'cookie: XSRF-TOKEN=...; JSESSIONID=...' -H 'x-xsrf-token: ...'"
							className="min-h-20 font-mono text-xs"
						/>
					</label>
					<div className="grid gap-2 sm:grid-cols-2">
						<label className="block space-y-1">
							<span className="text-xs font-medium text-muted-foreground">oder JSESSIONID</span>
							<Input value={jsessionId} onChange={(e) => setJsessionId(e.target.value)} placeholder="JSESSIONID" className="font-mono text-xs" />
						</label>
						<label className="block space-y-1">
							<span className="text-xs font-medium text-muted-foreground">und XSRF-TOKEN</span>
							<Input value={xsrfToken} onChange={(e) => setXsrfToken(e.target.value)} placeholder="XSRF-TOKEN" className="font-mono text-xs" />
						</label>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<Button size="sm" disabled={busy || (!rawInput.trim() && (!jsessionId.trim() || !xsrfToken.trim()))} onClick={handleConnect}>
							<KeyRound className="h-3.5 w-3.5" />
							{busy ? "Prüfe Sitzung…" : "Verbinden & prüfen"}
						</Button>
						<span className="text-xs text-muted-foreground">
							Cookies werden nur serverseitig gespeichert und niemals an den Browser zurückgegeben.
						</span>
					</div>
				</CardContent>
			)}

			{(error || notice) && (
				<CardContent className="pt-0">
					<ErrorLine error={error} />
					{notice && <p className="text-sm text-emerald-700">{notice}</p>}
				</CardContent>
			)}
		</Card>
	);
}
