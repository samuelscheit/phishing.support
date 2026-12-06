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
	if (status === "sent" && remoteStatus === "SENT") return "border-emerald-200 bg-emerald-50 text-emerald-800";
	if (status === "sent") return "border-blue-200 bg-blue-50 text-blue-800";
	if (status === "queued" || status === "sending") return "border-amber-200 bg-amber-50 text-amber-900";
	return "border-red-200 bg-red-50 text-red-800";
}

function mjpStatusLabel(status: string, remoteStatus?: string): string {
	if (remoteStatus === "MANUAL") return "filed manually via MJP";
	if (status === "queued") return "queued (waiting for MJP session)";
	if (status === "sending") return "sending via MJP";
	if (status === "sent") {
		if (remoteStatus === "SENT") return "delivered (SENT)";
		if (remoteStatus === "SENDING") return "handed off (SENDING)";
		return "sent";
	}
	return "failed";
}

function MjpCaseReferenceEditor({ submission, campaignId }: { submission: MjpSubmissionView; campaignId: string }) {
	const { busy, error, run } = useOperatorAction();
	const [value, setValue] = useState(submission.caseReference ?? "");
	return (
		<div className="min-w-0 space-y-1.5">
			<div className="flex flex-wrap items-center gap-2">
				<Input
					value={value}
					onChange={(e) => setValue(e.target.value)}
					placeholder="Aktenzeichen, e.g. 401 UJs 12345/26"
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
					Save Aktenzeichen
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
			desc: mode === "supplement" ? "Nachtrag with Aktenzeichen & signature (§ 32a StPO)" : "Strafanzeige with DE infrastructure note & signature (§ 32a StPO)",
		},
		{
			kind: "sites_indicators",
			label: `02_Anlage_Seiten_und_Indikatoren_${overview.campaignId}.pdf`,
			desc: "Websites, timestamps, SHA-256 hashes & linking indicators",
		},
		{
			kind: "providers_preservation",
			label: `03_Anlage_Anbieter_und_Herausgabe_${overview.campaignId}.pdf`,
			desc: "Providers by jurisdiction (DE first), e-Evidence & contacts",
		},
	];

	const suggestedMap = new Map(overview.suggestedAuthorities.map((s) => [s.authorityId, s.reason]));
	const suggestedAuthorities = overview.suggestedAuthorities
		.map((s) => mjpAuthorities.find((a) => a.id === s.authorityId))
		.filter((a): a is NonNullable<typeof a> => Boolean(a));
	const otherAuthorities = mjpAuthorities.filter((a) => !suggestedMap.has(a.id));

	const sessionActive = session.status === "active";

	return (
		<div className="min-w-0 space-y-4">
			{overview.hasGermanInfrastructure && (
				<Card className="min-w-0 overflow-hidden border-emerald-200 bg-emerald-50/50 shadow-2xs">
					<CardHeader className="gap-1 p-4 pb-2">
						<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold text-emerald-900">
							<Server className="size-4 shrink-0" />
							German server infrastructure detected ({overview.germanInfrastructure.length})
						</CardTitle>
						<CardDescription className="text-xs text-emerald-900/80">
							Direct subscriber and inventory requests (§§ 95, 100j StPO) available with German providers, including compromised customer server checks.
						</CardDescription>
					</CardHeader>
					<CardContent className="min-w-0 space-y-1 p-4 pt-0 text-xs text-emerald-950">
						{overview.germanInfrastructure.map((node, idx) => (
							<p key={`${node.name}-${idx}`} className="min-w-0 break-words font-mono">
								· {node.lead?.holder.de ?? node.name}
								{node.resources.length ? ` (${node.resources.join(", ")})` : ""}
								{node.contacts.length ? ` · ${node.contacts.join(", ")}` : ""}
							</p>
						))}
					</CardContent>
				</Card>
			)}

			<MjpSessionPanel initialSession={session} compact onSessionChange={setSession} />

			<Card className="min-w-0 overflow-hidden shadow-2xs">
				<CardHeader className="gap-1 p-4 pb-3">
					<CardTitle className="flex items-start gap-2 text-sm font-semibold leading-snug">
						<Gavel className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
						<span>Strafanzeige via Mein Justizpostfach (MJP / EGVP)</span>
					</CardTitle>
					<CardDescription className="text-xs">
						ERVV-compliant filing as 3 separate PDFs (no ZIP) to any German prosecutor&apos;s office (16 state cybercrime units &amp; StA München I).
					</CardDescription>
				</CardHeader>
				<CardContent className="min-w-0 space-y-5 p-4 pt-0">
					<div className="grid gap-4 md:grid-cols-2">
						<label className="block min-w-0 space-y-1.5">
							<span className="text-xs font-medium text-muted-foreground">Competent authority / Zentralstelle</span>
							<select
								value={authorityId}
								onChange={(e) => handleAuthorityChange(e.target.value)}
								className="flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 text-sm shadow-2xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
							>
								{suggestedAuthorities.length > 0 && (
									<optgroup label="Recommended for this campaign">
										{suggestedAuthorities.map((auth) => (
											<option key={auth.id} value={auth.id}>
												[{auth.land}] {auth.name}
											</option>
										))}
									</optgroup>
								)}
								<optgroup label="All other German cybercrime units">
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
									<a href={selectedAuthority.source} target="_blank" rel="noreferrer" className="underline underline-offset-4 hover:text-foreground">
										Source
									</a>
								</p>
							)}
						</label>

						<div className="min-w-0 space-y-3">
							<div className="space-y-1.5">
								<span className="text-xs font-medium text-muted-foreground">Filing type</span>
								<div className="flex flex-wrap gap-2">
									<Button size="sm" type="button" variant={mode === "complaint" ? "default" : "outline"} onClick={() => setMode("complaint")}>
										Strafanzeige (new)
									</Button>
									<Button size="sm" type="button" variant={mode === "supplement" ? "default" : "outline"} onClick={() => setMode("supplement")}>
										Nachtrag (supplement)
									</Button>
								</div>
							</div>
							<label className="block space-y-1">
								<span className="text-xs font-medium text-muted-foreground">
									Aktenzeichen {mode === "complaint" ? '(optional, defaults to "neu")' : "(recommended for Nachtrag)"}
								</span>
								<Input
									value={caseReference}
									onChange={(e) => setCaseReference(e.target.value)}
									placeholder="e.g. 401 UJs 12345/26"
									className="h-8 font-mono text-xs"
									maxLength={60}
								/>
							</label>
						</div>
					</div>

					<div className="space-y-2.5 rounded-lg border bg-muted/20 p-3">
						<p className="text-xs font-medium text-muted-foreground">
							Review ERVV PDFs or download for manual upload (Option A):
						</p>
						<div className="grid gap-2.5 md:grid-cols-3">
							{pdfLinks.map((pdf) => (
								<div key={pdf.kind} className="flex min-w-0 flex-col justify-between gap-2.5 rounded-lg border bg-background p-3">
									<div className="min-w-0 space-y-1">
										<p className="break-all font-mono text-xs font-medium">{pdf.label}</p>
										<p className="text-[11px] leading-relaxed text-muted-foreground">{pdf.desc}</p>
									</div>
									<div className="flex items-center gap-1.5">
										<Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs">
											<a href={`/api/operator/campaigns/${overview.campaignId}/mjp/pdf/${pdf.kind}?${pdfQuery}`} target="_blank" rel="noreferrer">
												<FileText className="size-3.5" />
												Preview
											</a>
										</Button>
										<Button asChild size="sm" variant="ghost" className="h-7 px-2 text-xs">
											<a href={`/api/operator/campaigns/${overview.campaignId}/mjp/pdf/${pdf.kind}?${pdfQuery}&download=1`}>
												<Download className="size-3.5" />
												PDF
											</a>
										</Button>
									</div>
								</div>
							))}
						</div>
					</div>

					<div className="space-y-3 rounded-lg border p-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="text-xs font-medium text-muted-foreground">
								SAFE directory lookup &amp; recipient SAFE-ID verification (for direct MJP dispatch)
							</p>
							{verifiedAccount && (
								<Badge variant="outline" className="max-w-full truncate border-emerald-200 bg-emerald-50 text-emerald-800">
									<CheckCircle2 className="mr-1 size-3 shrink-0" />
									<span className="truncate">Verified: {verifiedAccount.surname || verifiedAccount.organization || verifiedAccount.safeId}</span>
								</Badge>
							)}
						</div>
						<div className="grid gap-2 sm:grid-cols-3">
							<Input
								value={searchSurname}
								onChange={(e) => setSearchSurname(e.target.value)}
								placeholder="Authority name (e.g. Generalstaatsanwaltschaft Frankfurt)"
								className="h-8 text-xs"
							/>
							<Input
								value={searchCity}
								onChange={(e) => setSearchCity(e.target.value)}
								placeholder="City (e.g. Frankfurt)"
								className="h-8 text-xs"
							/>
							<Button size="sm" type="button" variant="outline" className="h-8" disabled={searchBusy || !sessionActive} onClick={handleSearchSafe}>
								<Search className="size-3.5" />
								{searchBusy ? "Searching…" : "Search SAFE directory"}
							</Button>
						</div>

						{searchResults.length > 0 && (
							<div className="max-h-48 divide-y overflow-auto rounded-md border text-xs">
								{searchResults.map((acc) => (
									<button
										key={acc.safeId}
										type="button"
										onClick={() => handleLookupSafe(acc.safeId)}
										className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2 text-left hover:bg-muted/50"
									>
										<div className="min-w-0">
											<p className="font-medium">
												{[acc.surname, acc.firstName].filter(Boolean).join(" ") || acc.organization || acc.safeId}
											</p>
											<p className="text-muted-foreground">
												{[acc.organization, acc.city, acc.egvpRoles?.join(", ")].filter(Boolean).join(" · ")}
											</p>
										</div>
										<span className="break-all font-mono text-[11px] text-primary">{acc.safeId}</span>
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
								placeholder="Recipient SAFE-ID (e.g. DE.Justiz.xxxx...)"
								className="h-8 max-w-md font-mono text-xs"
							/>
							<Button size="sm" type="button" variant="outline" className="h-8" disabled={searchBusy || !sessionActive || !readerSafeId.trim()} onClick={() => handleLookupSafe()}>
								Verify SAFE-ID
							</Button>
						</div>
						<ErrorLine error={searchError} />
					</div>

					<div className="flex flex-wrap items-center gap-2">
						<AlertDialog>
							<AlertDialogTrigger asChild>
								<Button size="sm" disabled={action.busy || !readerSafeId.trim()}>
									{sessionActive ? <Send className="size-3.5" /> : <Clock className="size-3.5" />}
									{sessionActive ? "Send via Mein Justizpostfach" : "Queue for MJP dispatch"}
								</Button>
							</AlertDialogTrigger>
							<AlertDialogContent>
								<AlertDialogHeader>
									<AlertDialogTitle>
										{sessionActive ? "Send Strafanzeige via Mein Justizpostfach now?" : "Queue MJP filing?"}
									</AlertDialogTitle>
									<AlertDialogDescription asChild>
										<div className="space-y-2 text-sm text-muted-foreground">
											<p>
												Recipient: <strong className="text-foreground">{selectedAuthority?.name}</strong>
											</p>
											<p>
												SAFE-ID: <span className="break-all font-mono text-foreground">{readerSafeId}</span>
											</p>
											<p>
												Attachments: <span className="break-all font-mono text-xs">{pdfLinks.map((p) => p.label).join(", ")}</span>
											</p>
											{!sessionActive && (
												<p className="text-amber-700">
													Your MJP session is currently inactive. This filing will be queued as approved and dispatched automatically once you connect fresh MJP cookies.
												</p>
											)}
										</div>
									</AlertDialogDescription>
								</AlertDialogHeader>
								<AlertDialogFooter>
									<AlertDialogCancel>Cancel</AlertDialogCancel>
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
										{sessionActive ? "Send binding filing" : "Approve & queue"}
									</AlertDialogAction>
								</AlertDialogFooter>
							</AlertDialogContent>
						</AlertDialog>

						<AlertDialog>
							<AlertDialogTrigger asChild>
								<Button size="sm" variant="outline" disabled={action.busy}>
									<CheckCircle2 className="size-3.5" />
									Mark as filed via MJP
								</Button>
							</AlertDialogTrigger>
							<AlertDialogContent>
								<AlertDialogHeader>
									<AlertDialogTitle>Record manual MJP filing?</AlertDialogTitle>
									<AlertDialogDescription asChild>
										<div className="space-y-2 text-sm text-muted-foreground">
											<p>
												Records this filing to <strong className="text-foreground">{selectedAuthority?.name}</strong> as manually uploaded via mjp.justiz.de (Option A). No API message will be sent.
											</p>
										</div>
									</AlertDialogDescription>
								</AlertDialogHeader>
								<AlertDialogFooter>
									<AlertDialogCancel>Cancel</AlertDialogCancel>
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
										Save as filed
									</AlertDialogAction>
								</AlertDialogFooter>
							</AlertDialogContent>
						</AlertDialog>
					</div>
					<ErrorLine error={action.error} />
				</CardContent>
			</Card>

			{overview.mjpSubmissions.length > 0 && (
				<div className="min-w-0 space-y-3">
					<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						MJP filings ({overview.mjpSubmissions.length})
					</h3>
					{overview.mjpSubmissions.map((sub) => (
						<Card key={sub.id} className="min-w-0 overflow-hidden shadow-2xs">
							<CardHeader className="gap-1 p-4 pb-2">
								<CardTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
									<Gavel className="size-4 shrink-0 text-muted-foreground" />
									<span>{sub.kind === "supplement" ? "MJP Nachtrag" : "MJP Strafanzeige"}</span>
									<Badge variant="outline" className={mjpStatusClass(sub.status, sub.remoteStatus)}>
										{mjpStatusLabel(sub.status, sub.remoteStatus)}
									</Badge>
									{sub.caseReference && <Badge variant="secondary" className="font-mono">{sub.caseReference}</Badge>}
								</CardTitle>
								<CardDescription className="min-w-0 break-words text-xs">
									To {sub.authorityName}
									{sub.readerSafeId ? <> · SAFE-ID <span className="font-mono">{sub.readerSafeId}</span></> : null}
									{" · "}
									{sub.siteCount} {sub.siteCount === 1 ? "site" : "sites"}
									{sub.sentAt ? ` · sent ${formatUtcDateTime(sub.sentAt)}` : ` · created ${formatUtcDateTime(sub.createdAt)}`}
									{sub.lastSyncedAt ? ` · synced ${formatUtcDateTime(sub.lastSyncedAt)}` : ""}
								</CardDescription>
							</CardHeader>
							<CardContent className="min-w-0 space-y-3 p-4 pt-0">
								{sub.messageUuid && (
									<p className="break-all font-mono text-xs text-muted-foreground">
										Message UUID: {sub.messageUuid}
									</p>
								)}
								{sub.attachmentNames.length > 0 && (
									<div className="flex flex-wrap items-center gap-2 text-xs">
										<span className="text-muted-foreground">Attachments:</span>
										{sub.attachmentNames.map((name) => (
											<span key={name} className="inline-flex max-w-full items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 font-mono text-[11px]">
												<FileText className="size-3 shrink-0" />
												<span className="truncate">{name}</span>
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
											<RotateCcw className="size-3.5" />
											Re-queue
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
