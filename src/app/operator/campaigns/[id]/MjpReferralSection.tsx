"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Gavel, RotateCcw, Search, Server } from "lucide-react";

import { FilingDocuments, MjpReview } from "./MjpReview";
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
	if (status === "discarded") return "border-muted bg-muted text-muted-foreground";
	if (status === "sent" && remoteStatus === "SENT") return "border-emerald-200 bg-emerald-50 text-emerald-800";
	if (status === "sent") return "border-blue-200 bg-blue-50 text-blue-800";
	if (status === "queued" || status === "sending" || status === "paused") return "border-amber-200 bg-amber-50 text-amber-900";
	return "border-red-200 bg-red-50 text-red-800";
}

function mjpStatusLabel(status: string, remoteStatus?: string): string {
	if (remoteStatus === "MANUAL") return "filed manually via MJP";
	if (status === "queued") return "queued for MJP dispatch";
	if (status === "paused") return "review required";
	if (status === "discarded") return "canceled before dispatch";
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
	const authoritySelector = useRef<HTMLSelectElement>(null);
	const [session, setSession] = useState<MjpSessionPublicView>(overview.mjpSession);
	const mjpAuthorities = useMemo(() => overview.authorities.filter((a) => a.kind === "prosecutor"), [overview.authorities]);

	const defaultAuthorityId = overview.suggestedAuthorities.find((item) => mjpAuthorities.some((entry) => entry.id === item.authorityId))?.authorityId ?? mjpAuthorities[0]?.id ?? "by-zcb";
	const [authorityId, setAuthorityId] = useState(defaultAuthorityId);
	const selectedAuthority = useMemo(
		() => mjpAuthorities.find((a) => a.id === authorityId) ?? mjpAuthorities[0],
		[mjpAuthorities, authorityId],
	);

	const existingForAuthority = useMemo(
		() => overview.mjpSubmissions.filter((sub) => sub.authorityId === authorityId),
		[overview.mjpSubmissions, authorityId],
	);
	const defaultCaseRef = selectedAuthority?.caseReference ?? "";
	const mode = selectedAuthority?.hasComplaint ? "supplement" : "complaint";
	const [caseReference, setCaseReference] = useState(defaultCaseRef);
	const [readerSafeId, setReaderSafeId] = useState(existingForAuthority.find((s) => s.readerSafeId)?.readerSafeId ?? "");
	const [verifiedAccount, setVerifiedAccount] = useState<MjpSafeAccount | null>(null);

	const [searchSurname, setSearchSurname] = useState(selectedAuthority?.mjpSearchQuery.surname ?? "");
	const [searchCity, setSearchCity] = useState(selectedAuthority?.mjpSearchQuery.city ?? "");
	const [searchResults, setSearchResults] = useState<MjpSafeAccount[]>([]);
	const [searchBusy, setSearchBusy] = useState(false);
	const [lookupBusy, setLookupBusy] = useState(false);
	const [searchError, setSearchError] = useState<string>();
	const searchRequestRef = useRef(0);
	const lookupRequestRef = useRef(0);
	const currentAuthorityRef = useRef(authorityId);
	const currentSafeIdRef = useRef(readerSafeId);

	const action = useOperatorAction();

	const handleAuthorityChange = useCallback((nextId: string) => {
		searchRequestRef.current += 1;
		lookupRequestRef.current += 1;
		const auth = mjpAuthorities.find((a) => a.id === nextId);
		const prev = overview.mjpSubmissions.filter((s) => s.authorityId === nextId);
		const nextSafeId = prev.find((s) => s.readerSafeId)?.readerSafeId ?? "";
		currentAuthorityRef.current = nextId;
		currentSafeIdRef.current = nextSafeId;
		setAuthorityId(nextId);
		setSearchSurname(auth?.mjpSearchQuery.surname ?? "");
		setSearchCity(auth?.mjpSearchQuery.city ?? "");
		setSearchBusy(false);
		setLookupBusy(false);
		setSearchResults([]);
		setSearchError(undefined);
		setVerifiedAccount(null);
		setReaderSafeId(nextSafeId);
		setCaseReference(auth?.caseReference ?? "");
	}, [mjpAuthorities, overview.mjpSubmissions]);

	useEffect(() => {
		const followLink = () => {
			const linked = mjpAuthorities.find(({ id }) => window.location.hash === "#authority-" + id);
			if (!linked) return;
			handleAuthorityChange(linked.id);
			authoritySelector.current?.scrollIntoView({ block: "center" });
		};
		followLink();
		window.addEventListener("hashchange", followLink);
		return () => window.removeEventListener("hashchange", followLink);
	}, [handleAuthorityChange, mjpAuthorities]);

	const handleSearchSafe = async () => {
		const requestId = ++searchRequestRef.current;
		const expectedAuthorityId = currentAuthorityRef.current;
		setSearchBusy(true);
		setSearchError(undefined);
		const res = await postJson<{ results: MjpSafeAccount[] }>("/api/operator/mjp/recipients", {
			action: "search",
			...(searchSurname.trim() ? { surname: searchSurname.trim() } : {}),
			...(searchCity.trim() ? { city: searchCity.trim() } : {}),
		});
		if (searchRequestRef.current !== requestId || currentAuthorityRef.current !== expectedAuthorityId) {
			return;
		}
		setSearchBusy(false);
		if (!res.ok) {
			setSearchError(res.error);
			return;
		}
		setSearchResults(res.data?.results ?? []);
	};

	const handleLookupSafe = async (targetSafeId?: string) => {
		const idToCheck = (targetSafeId ?? currentSafeIdRef.current).trim();
		if (!idToCheck) return;
		if (targetSafeId !== undefined) {
			currentSafeIdRef.current = idToCheck;
			setReaderSafeId(idToCheck);
			setVerifiedAccount(null);
		}
		const requestId = ++lookupRequestRef.current;
		const expectedAuthorityId = currentAuthorityRef.current;
		setLookupBusy(true);
		setSearchError(undefined);
		const res = await postJson<{ safeAccount: MjpSafeAccount; hasValidCertificate: boolean }>("/api/operator/mjp/recipients", {
			action: "lookup",
			safeId: idToCheck,
		});
		if (
			lookupRequestRef.current !== requestId
			|| currentAuthorityRef.current !== expectedAuthorityId
			|| currentSafeIdRef.current.trim() !== idToCheck
		) {
			return;
		}
		setLookupBusy(false);
		if (!res.ok) {
			setSearchError(res.error);
			setVerifiedAccount(null);
			return;
		}
		setVerifiedAccount(res.data?.safeAccount ?? null);
	};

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
						Choose an authority to see previous filings and new sites across email and MJP.
					</CardDescription>
				</CardHeader>
				<CardContent className="min-w-0 space-y-5 p-4 pt-0">
					<div className="grid gap-4 md:grid-cols-2">
						<label className="block min-w-0 space-y-1.5">
							<span className="text-xs font-medium text-muted-foreground">Competent authority / Zentralstelle</span>
							<select
								id={`authority-${authorityId}`}
								ref={authoritySelector}
								aria-label="Competent authority"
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
								<p className="text-xs font-medium text-muted-foreground">Filing type</p>
								<p className="text-sm font-medium">{mode === "complaint" ? "New complaint" : "Supplement"}</p>
								{selectedAuthority && (
									<p className="text-xs text-muted-foreground" aria-live="polite">
										{selectedAuthority.reportedSiteCount} {selectedAuthority.reportedSiteCount === 1 ? "site" : "sites"} filed · {selectedAuthority.unreportedSiteCount} new
									</p>
								)}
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
								aria-label="Authority name"
								disabled={searchBusy}
								value={searchSurname}
								onChange={(e) => setSearchSurname(e.target.value)}
								placeholder="Authority name (e.g. Generalstaatsanwaltschaft Frankfurt)"
								className="h-8 text-xs"
							/>
							<Input
								aria-label="Authority city"
								disabled={searchBusy}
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
								aria-label="Recipient SAFE-ID"
								value={readerSafeId}
								onChange={(e) => {
									lookupRequestRef.current += 1;
									currentSafeIdRef.current = e.target.value;
									setReaderSafeId(e.target.value);
									setVerifiedAccount(null);
									setLookupBusy(false);
									setSearchError(undefined);
								}}
								placeholder="Recipient SAFE-ID (e.g. DE.Justiz.xxxx...)"
								className="h-8 max-w-md font-mono text-xs"
							/>
							<Button size="sm" type="button" variant="outline" className="h-8" disabled={lookupBusy || !sessionActive || !readerSafeId.trim()} onClick={() => handleLookupSafe()}>
								Verify SAFE-ID
							</Button>
						</div>
						<ErrorLine error={searchError} />
					</div>

					{selectedAuthority && (
						<MjpReview
							key={JSON.stringify([overview.campaignId, authorityId, readerSafeId.trim(), caseReference.trim(), mode, selectedAuthority.filingPending, selectedAuthority.reportedSiteCount])}
							campaignId={overview.campaignId}
							authority={selectedAuthority}
							caseReference={caseReference.trim()}
							readerSafeId={readerSafeId.trim()}
							active={sessionActive}
						/>
					)}
				</CardContent>
			</Card>

			{overview.mjpSubmissions.length > 0 && (
				<div className="min-w-0 space-y-3">
					<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						MJP filings ({overview.mjpSubmissions.length})
					</h3>
					<ErrorLine error={action.error} />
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
								<FilingDocuments filing={sub} />
								{sub.status === "failed" && sub.messageUuid && sub.remoteStatus !== "FAILED" && (
									<p className="text-sm text-amber-900">Delivery is uncertain. Automatic outbox checks will look for the saved message ID. Do not send again.</p>
								)}
								{sub.lastError && <p className="text-xs text-destructive">{sub.lastError}</p>}
								<div className="flex flex-wrap items-center justify-between gap-2">
									{sub.status === "sent" && (sub.remoteStatus === "SENT" || sub.remoteStatus === "MANUAL") && <MjpCaseReferenceEditor submission={sub} campaignId={overview.campaignId} />}
									{sub.status === "queued" && !sub.messageUuid && sub.approvalHash && (
										<Button size="sm" variant="outline" disabled={action.busy} onClick={() => action.run(
											`/api/operator/campaigns/${overview.campaignId}/mjp`,
											{ action: "cancel", submissionId: sub.id, approvalHash: sub.approvalHash },
										)}>
											Cancel queued filing
										</Button>
									)}
									{sub.status === "failed" && !sub.messageUuid && sub.approvalHash && (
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
