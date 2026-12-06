"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Clock, Download, FileText, Gavel, RotateCcw, Search, Send, Server } from "lucide-react";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { postJson } from "@/lib/http/client";
import type { MjpSafeAccount } from "@/lib/referral/mjp/client";
import type { MjpSessionPublicView, MjpSubmissionView } from "@/lib/referral/mjp/repository";
import type { CampaignOverview } from "@/lib/referral/overview";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { ErrorLine, useOperatorAction } from "../../DraftedMail";
import { MjpSessionPanel } from "../MjpSessionPanel";

function mjpStatusClass(status: string, remoteStatus?: string): string {
	if (status === "sent" && remoteStatus === "SENT") return "border-emerald-300 bg-emerald-50 text-emerald-800";
	if (status === "sent") return "border-blue-300 bg-blue-50 text-blue-800";
	if (status === "queued" || status === "sending") return "border-amber-300 bg-amber-50 text-amber-900";
	return "border-red-300 bg-red-50 text-red-800";
}

function mjpStatusLabel(status: string, remoteStatus?: string): string {
	if (remoteStatus === "MANUAL") return "manuell über MJP versendet";
	if (status === "queued") return "eingereiht (wartet auf MJP-Sitzung)";
	if (status === "sending") return "wird über MJP versendet";
	if (status === "sent") {
		if (remoteStatus === "SENT") return "zugestellt (SENT)";
		if (remoteStatus === "SENDING") return "übergeben (SENDING)";
		return "versendet";
	}
	return "fehlgeschlagen";
}

function MjpCaseReferenceEditor({ submission, campaignId }: { submission: MjpSubmissionView; campaignId: string }) {
	const { busy, error, run } = useOperatorAction();
	const [value, setValue] = useState(submission.caseReference ?? "");
	return (
		<div className="space-y-1.5">
			<div className="flex flex-wrap items-center gap-2">
				<Input
					value={value}
					onChange={(e) => setValue(e.target.value)}
					placeholder="Aktenzeichen, z. B. 401 UJs 12345/26"
					className="h-8 max-w-xs font-mono text-xs"
					maxLength={60}
				/>
				<Button
					size="sm"
					variant="outline"
					disabled={busy || value === (submission.caseReference ?? "")}
					onClick={() =>
						run(`/api/operator/campaigns/${campaignId}/mjp`, {
							action: "case_reference",
							submissionId: submission.id,
							caseReference: value.trim() || null,
						})
					}
				>
					Aktenzeichen speichern
				</Button>
			</div>
			<ErrorLine error={error} />
		</div>
	);
}

export function MjpReferralSection({ overview }: { overview: CampaignOverview }) {
	const router = useRouter();
	const [session, setSession] = useState<MjpSessionPublicView>(overview.mjpSession);
	const mjpAuthorities = useMemo(() => overview.authorities.filter((a) => a.kind === "prosecutor"), [overview.authorities]);

	const defaultAuthorityId = overview.suggestedAuthorities[0]?.authorityId ?? mjpAuthorities[0]?.id ?? "by-zcb";
	const [authorityId, setAuthorityId] = useState(defaultAuthorityId);
	const selectedAuthority = useMemo(
		() => mjpAuthorities.find((a) => a.id === authorityId) ?? mjpAuthorities[0],
		[mjpAuthorities, authorityId],
	);

	const existingForAuthority = useMemo(
		() => overview.mjpSubmissions.filter((sub) => sub.authorityId === authorityId),
		[overview.mjpSubmissions, authorityId],
	);
	const defaultCaseRef = existingForAuthority.find((s) => s.caseReference)?.caseReference ?? selectedAuthority?.caseReference ?? "";

	const [mode, setMode] = useState<"complaint" | "supplement">(
		existingForAuthority.some((s) => s.kind === "complaint" && s.status === "sent") ? "supplement" : "complaint",
	);
	const [caseReference, setCaseReference] = useState(defaultCaseRef);
	const [readerSafeId, setReaderSafeId] = useState(existingForAuthority.find((s) => s.readerSafeId)?.readerSafeId ?? "");
	const [verifiedAccount, setVerifiedAccount] = useState<MjpSafeAccount | null>(null);

	// SAFE directory search state
	const [searchSurname, setSearchSurname] = useState(selectedAuthority?.mjpSearchQuery.surname ?? "");
	const [searchCity, setSearchCity] = useState(selectedAuthority?.mjpSearchQuery.city ?? "");
	const [searchResults, setSearchResults] = useState<MjpSafeAccount[]>([]);
	const [searchBusy, setSearchBusy] = useState(false);
	const [searchError, setSearchError] = useState<string>();

	const action = useOperatorAction();

	const handleAuthorityChange = (nextId: string) => {
		setAuthorityId(nextId);
		const auth = mjpAuthorities.find((a) => a.id === nextId);
		const prev = overview.mjpSubmissions.filter((s) => s.authorityId === nextId);
		setSearchSurname(auth?.mjpSearchQuery.surname ?? "");
		setSearchCity(auth?.mjpSearchQuery.city ?? "");
		setSearchResults([]);
		setSearchError(undefined);
		setVerifiedAccount(null);
		setReaderSafeId(prev.find((s) => s.readerSafeId)?.readerSafeId ?? "");
		setCaseReference(prev.find((s) => s.caseReference)?.caseReference ?? auth?.caseReference ?? "");
		setMode(prev.some((s) => s.kind === "complaint" && s.status === "sent") ? "supplement" : "complaint");
	};

	const handleSearchSafe = async () => {
		setSearchBusy(true);
		setSearchError(undefined);
		const res = await postJson<{ results: MjpSafeAccount[] }>("/api/operator/mjp/recipients", {
			action: "search",
			...(searchSurname.trim() ? { surname: searchSurname.trim() } : {}),
			...(searchCity.trim() ? { city: searchCity.trim() } : {}),
		});
		setSearchBusy(false);
		if (!res.ok) {
			setSearchError(res.error);
			return;
		}
		setSearchResults(res.data?.results ?? []);
	};

	const handleLookupSafe = async (targetSafeId?: string) => {
		const idToCheck = (targetSafeId ?? readerSafeId).trim();
		if (!idToCheck) return;
		setSearchBusy(true);
		setSearchError(undefined);
		const res = await postJson<{ safeAccount: MjpSafeAccount; hasValidCertificate: boolean }>("/api/operator/mjp/recipients", {
			action: "lookup",
			safeId: idToCheck,
		});
		setSearchBusy(false);
		if (!res.ok) {
			setSearchError(res.error);
			setVerifiedAccount(null);
			return;
		}
		setReaderSafeId(idToCheck);
		setVerifiedAccount(res.data?.safeAccount ?? null);
	};

	const pdfQuery = new URLSearchParams({
		authorityId,
		mode,
		...(caseReference.trim() ? { caseReference: caseReference.trim() } : {}),
	}).toString();

	const pdfLinks = [
		{
			kind: "complaint",
			label: mode === "supplement" ? `01_Nachtrag_${overview.campaignId}.pdf` : `01_Strafanzeige_${overview.campaignId}.pdf`,
			desc: mode === "supplement" ? "Nachtrag mit Aktenzeichen & Signatur (§ 32a StPO)" : "Strafanzeige mit DE-Server-Hinweis & Signatur (§ 32a StPO)",
		},
		{
			kind: "sites_indicators",
			label: `02_Anlage_Seiten_und_Indikatoren_${overview.campaignId}.pdf`,
			desc: "Websites, Zeitstempel, SHA-256-Prüfsummen & Indikatoren",
		},
		{
			kind: "providers_preservation",
			label: `03_Anlage_Anbieter_und_Herausgabe_${overview.campaignId}.pdf`,
			desc: "Anbieter nach Staaten (DE zuerst), e-Evidence & Kontakte",
		},
	];

	const suggestedMap = new Map(overview.suggestedAuthorities.map((s) => [s.authorityId, s.reason]));
	const suggestedAuthorities = overview.suggestedAuthorities
		.map((s) => mjpAuthorities.find((a) => a.id === s.authorityId))
		.filter((a): a is NonNullable<typeof a> => Boolean(a));
	const otherAuthorities = mjpAuthorities.filter((a) => !suggestedMap.has(a.id));

	const sessionActive = session.status === "active";

	return (
		<div className="space-y-4">
			{overview.hasGermanInfrastructure && (
				<Card className="border-emerald-300 bg-emerald-50/60">
					<CardHeader className="gap-1 pb-2 pt-4">
						<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold text-emerald-900">
							<Server className="h-4 w-4" />
							Deutsche Server-Infrastruktur erkannt ({overview.germanInfrastructure.length})
						</CardTitle>
						<CardDescription className="text-xs text-emerald-900/80">
							Direkte Bestands- und Kundendatenabfrage (§§ 95, 100j StPO) bei deutschen Anbietern möglich – inkl. Prüfung auf kompromittierte Kundenserver.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-1 pb-3 pt-0 text-xs text-emerald-950">
						{overview.germanInfrastructure.map((node, idx) => (
							<p key={`${node.name}-${idx}`} className="font-mono">
								· {node.lead?.holder.de ?? node.name}
								{node.resources.length ? ` (${node.resources.join(", ")})` : ""}
								{node.contacts.length ? ` · ${node.contacts.join(", ")}` : ""}
							</p>
						))}
					</CardContent>
				</Card>
			)}

			<MjpSessionPanel initialSession={session} compact onSessionChange={setSession} />

			<Card>
				<CardHeader className="gap-1 pb-3">
					<CardTitle className="flex flex-wrap items-center gap-2 text-base">
						<Gavel className="h-4 w-4" />
						Strafanzeige über Mein Justizpostfach (MJP / EGVP)
					</CardTitle>
					<CardDescription>
						ERVV-konforme Einreichung als 3 separate PDFs (ohne ZIP) an jede deutsche Staatsanwaltschaft (16 Länder-Zentralstellen &amp; StA München I).
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-5">
					{/* Authority selection + filing mode */}
					<div className="grid gap-4 md:grid-cols-2">
						<label className="block space-y-1.5">
							<span className="text-xs font-medium text-muted-foreground">Zuständige Behörde / Zentralstelle</span>
							<select
								value={authorityId}
								onChange={(e) => handleAuthorityChange(e.target.value)}
								className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
							>
								{suggestedAuthorities.length > 0 && (
									<optgroup label="Empfohlen für diese Kampagne">
										{suggestedAuthorities.map((auth) => (
											<option key={auth.id} value={auth.id}>
												[{auth.land}] {auth.name}
											</option>
										))}
									</optgroup>
								)}
								<optgroup label="Alle weiteren deutschen Cybercrime-Zentralstellen">
									{otherAuthorities.map((auth) => (
										<option key={auth.id} value={auth.id}>
											[{auth.land}] {auth.name}
										</option>
									))}
								</optgroup>
							</select>
							{selectedAuthority && (
								<p className="text-xs text-muted-foreground">
									{suggestedMap.get(selectedAuthority.id) ? (
										<span className="font-medium text-emerald-700">{suggestedMap.get(selectedAuthority.id)}. </span>
									) : null}
									{selectedAuthority.scope}{" "}
									<a href={selectedAuthority.source} target="_blank" rel="noreferrer" className="underline underline-offset-4">
										Quelle
									</a>
								</p>
							)}
						</label>

						<div className="space-y-3">
							<div className="space-y-1.5">
								<span className="text-xs font-medium text-muted-foreground">Art der Einreichung</span>
								<div className="flex flex-wrap gap-2">
									<Button size="sm" type="button" variant={mode === "complaint" ? "default" : "outline"} onClick={() => setMode("complaint")}>
										Strafanzeige (neu)
									</Button>
									<Button size="sm" type="button" variant={mode === "supplement" ? "default" : "outline"} onClick={() => setMode("supplement")}>
										Nachtrag (Folgeeinreichung)
									</Button>
								</div>
							</div>
							<label className="block space-y-1">
								<span className="text-xs font-medium text-muted-foreground">
									Aktenzeichen {mode === "complaint" ? "(optional, sonst „neu“)" : "(empfohlen für Nachtrag)"}
								</span>
								<Input
									value={caseReference}
									onChange={(e) => setCaseReference(e.target.value)}
									placeholder="z. B. 401 UJs 12345/26"
									className="h-8 font-mono text-xs"
									maxLength={60}
								/>
							</label>
						</div>
					</div>

					{/* ERVV PDF previews */}
					<div className="space-y-2 rounded-lg border bg-muted/20 p-3">
						<p className="text-xs font-medium text-muted-foreground">
							ERVV-konforme PDFs prüfen oder für manuellen Upload (Option A) herunterladen:
						</p>
						<div className="grid gap-2 md:grid-cols-3">
							{pdfLinks.map((pdf) => (
								<div key={pdf.kind} className="flex flex-col justify-between gap-2 rounded-md border bg-background p-2.5">
									<div className="space-y-0.5">
										<p className="break-all font-mono text-xs font-medium">{pdf.label}</p>
										<p className="text-[11px] text-muted-foreground">{pdf.desc}</p>
									</div>
									<div className="flex items-center gap-2">
										<Button asChild size="sm" variant="outline" className="h-7 text-xs">
											<a href={`/api/operator/campaigns/${overview.campaignId}/mjp/pdf/${pdf.kind}?${pdfQuery}`} target="_blank" rel="noreferrer">
												<FileText className="h-3.5 w-3.5" />
												Vorschau
											</a>
										</Button>
										<Button asChild size="sm" variant="ghost" className="h-7 text-xs">
											<a href={`/api/operator/campaigns/${overview.campaignId}/mjp/pdf/${pdf.kind}?${pdfQuery}&download=1`}>
												<Download className="h-3.5 w-3.5" />
												PDF
											</a>
										</Button>
									</div>
								</div>
							))}
						</div>
					</div>

					{/* SAFE recipient lookup */}
					<div className="space-y-3 rounded-lg border p-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="text-xs font-medium text-muted-foreground">
								Empfänger im SAFE-Verzeichnis suchen / SAFE-ID prüfen (für Direktversand über MJP)
							</p>
							{verifiedAccount && (
								<Badge variant="outline" className="border-emerald-300 bg-emerald-50 text-emerald-800">
									<CheckCircle2 className="mr-1 h-3 w-3" />
									Zertifikat geprüft: {verifiedAccount.surname || verifiedAccount.organization || verifiedAccount.safeId}
								</Badge>
							)}
						</div>
						<div className="grid gap-2 sm:grid-cols-3">
							<Input
								value={searchSurname}
								onChange={(e) => setSearchSurname(e.target.value)}
								placeholder="Behördenname (z. B. Generalstaatsanwaltschaft Frankfurt)"
								className="h-8 text-xs"
							/>
							<Input
								value={searchCity}
								onChange={(e) => setSearchCity(e.target.value)}
								placeholder="Ort (z. B. Frankfurt)"
								className="h-8 text-xs"
							/>
							<Button size="sm" type="button" variant="outline" disabled={searchBusy || !sessionActive} onClick={handleSearchSafe}>
								<Search className="h-3.5 w-3.5" />
								{searchBusy ? "Suche…" : "Im SAFE-Verzeichnis suchen"}
							</Button>
						</div>

						{searchResults.length > 0 && (
							<div className="max-h-48 overflow-auto rounded-md border divide-y text-xs">
								{searchResults.map((acc) => (
									<button
										key={acc.safeId}
										type="button"
										onClick={() => handleLookupSafe(acc.safeId)}
										className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left hover:bg-muted/50"
									>
										<div>
											<p className="font-medium">
												{[acc.surname, acc.firstName].filter(Boolean).join(" ") || acc.organization || acc.safeId}
											</p>
											<p className="text-muted-foreground">
												{[acc.organization, acc.city, acc.egvpRoles?.join(", ")].filter(Boolean).join(" · ")}
											</p>
										</div>
										<span className="font-mono text-[11px] text-primary">{acc.safeId}</span>
									</button>
								))}
							</div>
						)}

						<div className="flex flex-wrap items-center gap-2">
							<Input
								value={readerSafeId}
								onChange={(e) => {
									setReaderSafeId(e.target.value);
									setVerifiedAccount(null);
								}}
								placeholder="Empfänger-SAFE-ID (z. B. DE.Justiz.xxxx...)"
								className="h-8 max-w-md font-mono text-xs"
							/>
							<Button size="sm" type="button" variant="outline" disabled={searchBusy || !sessionActive || !readerSafeId.trim()} onClick={() => handleLookupSafe()}>
								SAFE-ID prüfen
							</Button>
						</div>
						<ErrorLine error={searchError} />
					</div>

					{/* Send / Queue / Manual buttons */}
					<div className="flex flex-wrap items-center gap-2">
						<AlertDialog>
							<AlertDialogTrigger asChild>
								<Button size="sm" disabled={action.busy || !readerSafeId.trim()}>
									{sessionActive ? <Send className="h-3.5 w-3.5" /> : <Clock className="h-3.5 w-3.5" />}
									{sessionActive ? "Über Mein Justizpostfach senden" : "Für MJP-Versand einreihen"}
								</Button>
							</AlertDialogTrigger>
							<AlertDialogContent>
								<AlertDialogHeader>
									<AlertDialogTitle>
										{sessionActive ? "Strafanzeige jetzt über Mein Justizpostfach senden?" : "MJP-Übermittlung einreihen?"}
									</AlertDialogTitle>
									<AlertDialogDescription asChild>
										<div className="space-y-2 text-sm text-muted-foreground">
											<p>
												Empfänger: <strong className="text-foreground">{selectedAuthority?.name}</strong>
											</p>
											<p>
												SAFE-ID: <span className="font-mono text-foreground">{readerSafeId}</span>
											</p>
											<p>
												Dateien: <span className="font-mono text-xs">{pdfLinks.map((p) => p.label).join(", ")}</span>
											</p>
											{!sessionActive && (
												<p className="text-amber-700">
													Deine MJP-Sitzung ist aktuell nicht aktiv. Die Einreichung wird als freigegeben eingereiht und automatisch versendet, sobald du neue MJP-Cookies verbindest.
												</p>
											)}
										</div>
									</AlertDialogDescription>
								</AlertDialogHeader>
								<AlertDialogFooter>
									<AlertDialogCancel>Abbrechen</AlertDialogCancel>
									<AlertDialogAction
										onClick={async () => {
											await action.run(`/api/operator/campaigns/${overview.campaignId}/mjp`, {
												action: "send",
												authorityId,
												readerSafeId: readerSafeId.trim(),
												kind: mode,
												...(caseReference.trim() ? { caseReference: caseReference.trim() } : {}),
												queueIfOffline: true,
											});
											router.refresh();
										}}
									>
										{sessionActive ? "Jetzt verbindlich senden" : "Freigeben & einreihen"}
									</AlertDialogAction>
								</AlertDialogFooter>
							</AlertDialogContent>
						</AlertDialog>

						<AlertDialog>
							<AlertDialogTrigger asChild>
								<Button size="sm" variant="outline" disabled={action.busy}>
									<CheckCircle2 className="h-3.5 w-3.5" />
									Als über MJP versendet markieren
								</Button>
							</AlertDialogTrigger>
							<AlertDialogContent>
								<AlertDialogHeader>
									<AlertDialogTitle>Manuellen MJP-Versand dokumentieren?</AlertDialogTitle>
									<AlertDialogDescription asChild>
										<div className="space-y-2 text-sm text-muted-foreground">
											<p>
												Speichert diese Einreichung an <strong className="text-foreground">{selectedAuthority?.name}</strong> als manuell über mjp.justiz.de hochgeladen (Option A). Es wird keine API-Nachricht versendet.
											</p>
										</div>
									</AlertDialogDescription>
								</AlertDialogHeader>
								<AlertDialogFooter>
									<AlertDialogCancel>Abbrechen</AlertDialogCancel>
									<AlertDialogAction
										onClick={async () => {
											await action.run(`/api/operator/campaigns/${overview.campaignId}/mjp`, {
												action: "manual",
												authorityId,
												...(readerSafeId.trim() ? { readerSafeId: readerSafeId.trim() } : {}),
												kind: mode,
												...(caseReference.trim() ? { caseReference: caseReference.trim() } : {}),
											});
											router.refresh();
										}}
									>
										Als versendet speichern
									</AlertDialogAction>
								</AlertDialogFooter>
							</AlertDialogContent>
						</AlertDialog>
					</div>
					<ErrorLine error={action.error} />
				</CardContent>
			</Card>

			{/* MJP Submissions history */}
			{overview.mjpSubmissions.length > 0 && (
				<div className="space-y-3">
					<h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">MJP-Übermittlungen</h3>
					{overview.mjpSubmissions.map((sub) => (
						<Card key={sub.id}>
							<CardHeader className="gap-1 pb-2">
								<CardTitle className="flex flex-wrap items-center gap-2 text-sm">
									<Gavel className="h-4 w-4" />
									{sub.kind === "supplement" ? "MJP Nachtrag" : "MJP Strafanzeige"}
									<Badge variant="outline" className={mjpStatusClass(sub.status, sub.remoteStatus)}>
										{mjpStatusLabel(sub.status, sub.remoteStatus)}
									</Badge>
									{sub.caseReference && <Badge variant="secondary" className="font-mono">{sub.caseReference}</Badge>}
								</CardTitle>
								<CardDescription className="break-words text-xs">
									An {sub.authorityName}
									{sub.readerSafeId ? <> · SAFE-ID <span className="font-mono">{sub.readerSafeId}</span></> : null}
									{" · "}
									{sub.siteCount} {sub.siteCount === 1 ? "Website" : "Websites"}
									{sub.sentAt ? ` · versendet ${formatUtcDateTime(sub.sentAt)}` : ` · erstellt ${formatUtcDateTime(sub.createdAt)}`}
									{sub.lastSyncedAt ? ` · Sync ${formatUtcDateTime(sub.lastSyncedAt)}` : ""}
								</CardDescription>
							</CardHeader>
							<CardContent className="space-y-3 pt-0">
								{sub.messageUuid && (
									<p className="font-mono text-xs text-muted-foreground">
										Nachrichten-ID: {sub.messageUuid}
									</p>
								)}
								{sub.attachmentNames.length > 0 && (
									<div className="flex flex-wrap items-center gap-2 text-xs">
										<span className="text-muted-foreground">Anlagen:</span>
										{sub.attachmentNames.map((name) => (
											<span key={name} className="inline-flex items-center gap-1 rounded border bg-muted/40 px-2 py-0.5 font-mono text-[11px]">
												<FileText className="h-3 w-3" />
												{name}
											</span>
										))}
									</div>
								)}
								{sub.lastError && <p className="text-xs text-destructive">{sub.lastError}</p>}
								<div className="flex flex-wrap items-center justify-between gap-2">
									<MjpCaseReferenceEditor submission={sub} campaignId={overview.campaignId} />
									{sub.status === "failed" && !sub.messageUuid && (
										<Button
											size="sm"
											variant="outline"
											disabled={action.busy}
											onClick={() => action.run(`/api/operator/campaigns/${overview.campaignId}/mjp`, { action: "retry", submissionId: sub.id })}
										>
											<RotateCcw className="h-3.5 w-3.5" />
											Erneut einreihen
										</Button>
									)}
								</div>
							</CardContent>
						</Card>
					))}
				</div>
			)}
		</div>
	);
}
