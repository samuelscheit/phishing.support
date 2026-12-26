"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Copy, Search } from "lucide-react";
import { COPY } from "@/app/campaigns/[id]/copy";
import { SITE_STATE_LABEL } from "@/components/provider_stats/labels";
import { Button } from "@/components/ui/button";
import { useCopy } from "@/components/useCopy";
import { postJson } from "@/lib/http/client";
import type { Locale } from "@/lib/i18n/locale";
import type { SubmissionDetail } from "@/lib/submissions/details";
import { coversReceiptUrl, observedReceiptHop, receiptLink, REPORTER_MHTML_NAME } from "@/lib/submissions/receipt_link";
import type { TakedownSummary } from "@/lib/submissions/report_view";
import type { WebsiteReceipt } from "@/lib/submissions/website";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { analyzedPage, latestArtifactNamed, websiteCaptureFileNames } from "@/lib/website/visit/capture_files";

const EN = {
	title: "Case receipt", case: "Case", copy: "Copy link", copied: "Copied",
	requested: "Submitted link", checked: "Page checked", resolved: "Visit address",
	redirect: "Link observed", redirected: "Redirected to another page",
	unseen: "This exact link hasn’t been checked. The case covers another address on the same site.",
	check: "Check this exact link", checking: "Requesting…", requestedCheck: "Check requested",
	failed: "Couldn’t request this check. Try again.", snapshot: "Saved page supplied for analysis",
	noVisit: "No live visit recorded", status: "Site status", first: "First verified removal",
	next: "Next step", scheduled: "Next site check", provider: "Provider update", last: "Last site check", linked: "Sites in this email",
	queued: "Waiting for analysis. This page will update automatically.",
	waiting: "Waiting for another visit on this domain.", scheduledVisit: "Visit scheduled for",
	position: (n: number) => n === 1 ? "Next in line for a browser." : `${n - 1} ${n === 2 ? "visit" : "visits"} ahead. Reporters take turns.`,
	retrying: "Retrying the failed links. This page will update automatically.",
	running: "Analysis is running. This page will update automatically.",
	review: "The evidence is under review. No automatic report will be sent during review.",
	retracted: "Report withdrawn. See the correction history below.",
	unreported: "No report was sent. See the analysis below.",
	collected: "Follow the linked case for updates.",
	incomplete: "Analysis could not finish. Check the details below.",
	links: "Some links need another attempt. Retry only the failed links below.",
	follow: "Follow provider responses in Reports.",
};
const DE: typeof EN = {
	title: "Eingangsbestätigung", case: "Fall", copy: "Link kopieren", copied: "Kopiert",
	requested: "Eingereichter Link", checked: "Geprüfte Seite", resolved: "Zieladresse",
	redirect: "Link aufgerufen", redirected: "An eine andere Seite weitergeleitet",
	unseen: "Dieser genaue Link wurde noch nicht geprüft. Der Fall betrifft eine andere Adresse derselben Website.",
	check: "Diesen Link prüfen", checking: "Wird angefragt…", requestedCheck: "Prüfung angefragt",
	failed: "Die Prüfung konnte nicht angefragt werden. Versuchen Sie es erneut.", snapshot: "Gespeicherte Seite zur Analyse eingereicht",
	noVisit: "Kein Live-Aufruf erfasst", status: "Status der Website", first: "Erstmals bestätigte Abschaltung",
	next: "Nächster Schritt", scheduled: "Nächste Prüfung", provider: "Provider-Antwort", last: "Letzte Prüfung", linked: "Websites in der E-Mail",
	queued: "Die Analyse wartet. Diese Seite aktualisiert sich automatisch.",
	waiting: "Wartet auf eine andere Prüfung derselben Domain.", scheduledVisit: "Prüfung geplant für",
	position: (n) => n === 1 ? "Als Nächstes wird ein Browser zugeteilt." : `${n - 1} ${n === 2 ? "Prüfung steht" : "Prüfungen stehen"} noch an. Die Meldenden kommen abwechselnd an die Reihe.`,
	retrying: "Die fehlgeschlagenen Links werden erneut übergeben. Diese Seite aktualisiert sich automatisch.",
	running: "Die Analyse läuft. Diese Seite aktualisiert sich automatisch.",
	review: "Die Belege werden geprüft. Bis dahin wird keine automatische Meldung verschickt.",
	retracted: "Meldung zurückgezogen. Den Verlauf der Korrekturen finden Sie unten.",
	unreported: "Keine Meldung verschickt. Weitere Hinweise finden Sie in der Analyse.",
	collected: "Verfolgen Sie den verknüpften Fall.",
	incomplete: "Die Analyse konnte nicht abgeschlossen werden. Details stehen unten.",
	links: "Einige Links konnten nicht übergeben werden. Sie können diese unten erneut einreichen.",
	follow: "Verfolgen Sie die Antworten der Provider unter „Reports“.",
};

type ReceiptSource = Pick<SubmissionDetail, "id" | "data" | "status" | "artifacts" | "visitQueue" | "linkedProtection">;

const observation = {
	en: { ...SITE_STATE_LABEL, online: "Site responded" },
	de: {
		online: "Seite hat geantwortet", redirected: "Weiterleitung", unreachable: "Keine Antwort",
		persistently_unreachable: "Seit Tagen nicht erreichbar", removed: "Seite entfernt", host_suspended: "Vom Hoster gesperrt",
		cdn_blocked: "Warnseite des CDN", parked: "Domain geparkt", domain_suspended: "Domain gesperrt",
		domain_gone: "Domain nicht mehr auffindbar", backend_down: "Datenerfassung unterbrochen",
	} satisfies typeof SITE_STATE_LABEL,
};

function nextStep(submission: ReceiptSource, copy: typeof EN) {
	if (submission.status === "retracted") return copy.retracted;
	if (submission.data.kind === "email" && submission.data.email?.linkedWebsites?.some((link) => "error" in link)) {
		return submission.data.email.retryingLinks ? copy.retrying : copy.links;
	}
	const queue = submission.visitQueue;
	switch (submission.status) {
		case "queued":
			if (queue?.kind === "queued") return copy.position(queue.position);
			if (queue?.kind === "scheduled") return `${copy.scheduledVisit} ${formatUtcDateTime(queue.notBefore)}`;
			if (queue?.kind === "waiting") return <Link className="text-primary underline underline-offset-2" href={receiptLink(queue.forSubmissionId)}>{copy.waiting}</Link>;
			return copy.queued;
		case "running": return copy.running;
		case "review": return copy.review;
		case "invalid": return copy.unreported;
		case "collected": return copy.collected;
		case "failed": return copy.incomplete;
		case "reported": return copy.follow;
	}
}

function Row({ label, value, at }: { label: string; value: ReactNode; at?: Date | string | null }) {
	return (
		<div className="grid gap-1 py-2 sm:grid-cols-[10rem_1fr] sm:gap-4">
			<dt className="text-muted-foreground">{label}</dt>
			<dd className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<bdi className="min-w-0 wrap-anywhere">{value}</bdi>
				{at && <time className="text-xs tabular-nums text-muted-foreground">{formatUtcDateTime(at)}</time>}
			</dd>
		</div>
	);
}

/** Show the submitted link independently from the page that produced the verdict, including redirects and saved snapshots. */
export function CaseReceipt({ submission, receipt, summary, locale }: {
	submission: ReceiptSource;
	receipt?: WebsiteReceipt;
	summary?: TakedownSummary;
	locale: Locale;
}) {
	const router = useRouter();
	const { copied, copy } = useCopy();
	const [progress, setProgress] = useState<"working" | "requested" | { error: string }>();
	const text = locale === "de" ? DE : EN;
	const receiptCaseId = String(receipt?.submissionId ?? submission.id);
	const displayedCaseId = String(submission.id);
	const website = submission.data.kind === "website" ? submission.data.website : undefined;
	const requested = receipt?.requestedUrl ?? website?.url;
	const target = receipt?.resolvedUrl ?? requested;
	const capture = website && analyzedPage(website);
	const file = capture && latestArtifactNamed(submission.artifacts, websiteCaptureFileNames(capture.page).mhtml);
	const observed = website && target ? observedReceiptHop(website, target) : undefined;
	const uploaded = !observed?.receivedAt && !capture?.hop.receivedAt ? latestArtifactNamed(submission.artifacts, REPORTER_MHTML_NAME) : undefined;
	const unseen = !!receipt && !!website && !!target && !coversReceiptUrl(website, target);
	const allowCheck = unseen && submission.status !== "review" && submission.status !== "retracted";
	const provider = summary?.best;
	const linked = submission.linkedProtection;
	const check = async () => {
		if (!receipt || !allowCheck || progress === "working" || progress === "requested") return;
		setProgress("working");
		const response = await postJson("/api/submissions/website", { stream_id: receiptCaseId, receipt_id: receipt.id, recheck: true }, text.failed);
		if (!response.ok) return setProgress({ error: response.error });
		setProgress("requested");
		router.refresh();
	};
	return (
		<section lang={locale} aria-label={text.title} className="min-w-0 rounded-lg border px-4 py-3 text-sm">
			<header className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
				<div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
					<h2 className="font-semibold">{text.title}</h2>
					<Link href={receiptLink(displayedCaseId)} className="text-primary underline underline-offset-2">{text.case} #{displayedCaseId}</Link>
				</div>
				<Button type="button" variant="ghost" className="min-h-10 px-1 text-xs" onClick={() => copy(window.location.href)}>
					{copied ? <Check aria-hidden /> : <Copy aria-hidden />}<span aria-live="polite">{copied ? text.copied : text.copy}</span>
				</Button>
			</header>
			<dl className="mt-1 divide-y border-t">
				{requested && <Row label={text.requested} value={requested} at={receipt?.createdAt} />}
				{receipt?.resolvedUrl && receipt.resolvedUrl !== requested && <Row label={text.resolved} value={receipt.resolvedUrl} />}
				{observed?.receivedAt && observed.url !== capture?.hop.url && <Row
					label={text.redirect} value={observed.redirectTo ? text.redirected : observed.url} at={observed.receivedAt}
				/>}
				{website && <Row
					label={text.checked}
					value={uploaded ? text.snapshot : capture?.hop.url ?? website.archiveUrl ?? text.noVisit}
					at={uploaded ? uploaded.createdAt : capture?.hop.receivedAt ?? file?.archivedAt}
				/>}
				{summary && provider && <Row label={text.provider} value={`${provider.route.organisation} · ${provider.standing.label}`} at={provider.standing.at} />}
				{summary?.firstDownAt && summary.protection !== "taken_down" && <Row label={text.first} value={formatUtcDateTime(summary.firstDownAt) ?? "—"} />}
				{summary?.latestCheck && <Row label={text.last} value={observation[locale][summary.latestCheck.state]} at={summary.latestCheck.checkedAt} />}
				{summary && <Row label={text.status} value={COPY[locale].takedownState[summary.protection]} />}
				{linked && <Row label={text.linked} value={COPY[locale].takedownState[linked.protection]} at={linked.confirmedRecurrenceAt ?? linked.confirmedRemovalAt} />}
				{!allowCheck && (summary?.nextCheckAt
					? <Row label={text.scheduled} value={formatUtcDateTime(summary.nextCheckAt) ?? "—"} />
					: <Row label={text.next} value={nextStep(submission, text)} />)}
			</dl>
			{unseen && (
				<div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
					<p className="min-w-0 flex-1 basis-64 text-pretty font-medium">{text.unseen}</p>
					{allowCheck && (
						<Button variant="outline" type="button" className="min-h-11" disabled={progress === "working" || progress === "requested"} onClick={check}>
							<Search aria-hidden /><span aria-live="polite">{progress === "working" ? text.checking : progress === "requested" ? text.requestedCheck : text.check}</span>
						</Button>
					)}
					{typeof progress === "object" && <p className="basis-full text-destructive" role="alert">{progress.error}</p>}
				</div>
			)}
		</section>
	);
}
