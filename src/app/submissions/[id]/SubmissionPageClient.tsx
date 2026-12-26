"use client";

import { useState } from "react";
import { COPY } from "@/app/campaigns/[id]/copy";
import { CaseUpdates } from "@/components/CaseUpdates";
import { CaseHelp } from "@/app/campaigns/[id]/WhatToDo";
import { CasePage } from "@/components/case_page/CasePage";
import { LanguageSwitch } from "@/components/LanguageSwitch";
import { SubmissionStatus } from "@/components/SubmissionStatus";
import { ExternalLinkConfirm } from "@/components/ExternalLinkConfirm";
import { WhoisTab } from "@/components/WhoisTab";
import { ReporterMeta } from "@/components/ReporterMeta";
import { SubmissionReports } from "@/components/reports/ReportsTab";
import { SITE_STATE_LABEL } from "@/components/provider_stats/labels";
import { Badge } from "@/components/ui/badge";
import { AlertTriangle, CheckCircle2, ExternalLink, Mail, Globe, RotateCcw } from "lucide-react";
import type { Locale } from "@/lib/i18n/locale";
import type { WebsiteReceipt } from "@/lib/submissions/website";
import { coversReceiptUrl } from "@/lib/submissions/receipt_link";
import type { SubmissionDetail } from "@/lib/submissions/details";
import { shortUtc, takedownSummary } from "@/lib/submissions/report_view";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { selectDisplayAnalysisRuns } from "@/lib/analysis/run_view";
import { isFlowStepHop, type WebsiteRoute } from "@/lib/website/types";
import { SiteVisitBrowser, SiteVisitTimeline, type SiteVisitPage } from "@/components/SiteVisitPanel";
import { useLiveVisit } from "@/components/live_visit/useLiveVisit";
import { websiteSiteName } from "@/lib/website/info/site";
import { analyzedPage, latestArtifactNamed, websiteCaptureFileNames, type CapturePage } from "@/lib/website/visit/capture_files";
import { ArchivedFrame } from "./_components/ArchivedFrame";
import { ArtifactsTab } from "./_components/ArtifactsTab";
import { CaseReceipt } from "./_components/CaseReceipt";
import { CorrectionProgressList } from "./_components/CorrectionProgress";
import { CampaignLink } from "./_components/CampaignLink";
import { EmailFacts } from "./_components/EmailFacts";
import { NavigationTab } from "./_components/NavigationTab";
import { RunsTab } from "./_components/RunsTab";
import { RotationNote } from "./_components/RotationNote";
import { RouteSelector } from "./_components/RouteSelector";
import { OutcomePanel, ReporterInstructionsPanel, SubmissionTakedownCard, VerdictPanel } from "./_components/StatusPanels";
import { submissionVisitor } from "./_components/submissionVisitor";
import { caseReportedAs } from "@/lib/submissions/finding";
import { caseRetraction } from "@/lib/submissions/retraction";
import { canAnalyzeAgain, deceptiveFunnels, reportedSites, retryCountLabel, routeLabel } from "./_components/helpers";
import { useArchivedHtml } from "./_components/useArchivedHtml";
import { useSubmissionDetail } from "./_components/useSubmissionDetail";

function isEmlArtifact(a: SubmissionDetail["artifacts"][number]) {
	const name = a.name?.toLowerCase();
	const mime = a.mimeType?.toLowerCase();
	const kind = a.kind?.toLowerCase();
	return name?.endsWith(".eml") || name === "mail.eml" || mime === "message/rfc822" || kind === "eml";
}

/** Each page of route `route` with its screenshot and preview, in the order shown: the pages the visit moved on from, then the last one. */
function routePages(route: number, walked: WebsiteRoute | undefined, artifacts: SubmissionDetail["artifacts"]): SiteVisitPage[] {
	const hops = walked?.hops ?? [];
	return [...hops.filter(isFlowStepHop), ...hops.filter((hop) => hop.contentCaptured)].map((hop, step) => {
		const names = websiteCaptureFileNames({ route, step });
		// The plain screenshot: the stamped copy's banner belongs to the evidence files, not the viewer.
		const shot = latestArtifactNamed(artifacts, names.screenshot) ?? latestArtifactNamed(artifacts, names.stampedScreenshot);
		const preview = latestArtifactNamed(artifacts, names.preview);
		return { url: hop.url, ...(shot ? { screenshotId: String(shot.id) } : {}), ...(preview ? { previewId: String(preview.id) } : {}) };
	});
}

type CaseProps = { id: string; initialSubmission?: SubmissionDetail | null; locale: Locale; receipt?: WebsiteReceipt };

/** A site-level match is context only. Its verdict, live controls and subscription apply to another address. */
export function SubmissionPageClient(props: CaseProps) {
	const { initialSubmission, receipt, locale } = props;
	if (receipt && initialSubmission?.data.kind === "website") {
		const website = initialSubmission.data.website;
		const target = receipt.resolvedUrl ?? receipt.requestedUrl;
		if (!coversReceiptUrl(website, target)) {
			const name = websiteSiteName(target) ?? "Website";
			return (
				<div className="container mx-auto max-w-7xl px-4 py-8">
					<CasePage
						breadcrumb={{ href: "/", back: "Submissions", current: name }}
						actions={<LanguageSwitch locale={locale} />}
						icon={<Globe className="size-6 shrink-0 text-muted-foreground" />}
						title={name}
						banner={<CaseReceipt submission={initialSubmission} receipt={receipt} locale={locale} />}
						main={receipt.instructions && <ReporterInstructionsPanel instructions={receipt.instructions} />}
						side={<CaseHelp visitor={{ kinds: [] }} basis="other" locale={locale} />}
					/>
				</div>
			);
		}
	}
	return <CaseDetail {...props} />;
}

function CaseDetail({ id, initialSubmission, locale, receipt }: CaseProps) {
	const { submission, loading, retrying, retryError, retryAnalysis } = useSubmissionDetail(id, initialSubmission);
	const [tab, setTab] = useState("runs");
	// The route picked in the route selector; until one is, the route of the case's headline page.
	const [chosenRoute, setChosenRoute] = useState<number | null>(null);

	const statusKey = (submission?.status || "").toLowerCase();
	const isFailed = statusKey === "failed";
	const isReported = statusKey === "reported";
	const isRunning = statusKey === "running";
	const isInvalid = statusKey === "invalid";
	const website = submission?.data.kind === "website" ? submission.data.website : undefined;
	const websiteCloaking = website?.cloaking;
	const routes = website?.routes ?? [];
	const analyzedRoute = website?.analyzedRoute ?? 0;
	// One selected route drives the page browser, the navigation, the visit and the archived page.
	const route = chosenRoute !== null && chosenRoute < routes.length ? chosenRoute : analyzedRoute;
	const walked = routes[route];
	const headlineRoute = route === analyzedRoute;
	// The download the case records was offered on its headline page, so only that route's visit shows it.
	const offeredDownload = headlineRoute ? website?.offeredDownload : undefined;
	const hasNavigation = routes.some((candidate) => candidate.hops.length > 0);
	const runsToShow = submission ? selectDisplayAnalysisRuns(submission.analysisRuns) : [];
	const reports = submission?.reports ?? [];
	// A report accepted before route resolution still counts, so the badge
	// never says zero while the tab shows its queued state.
	const reportCount = reports.reduce((count, report) => count + Math.max(1, report.routes.length), 0);

	const liveVisit = useLiveVisit(id, isRunning && submission?.kind === "website");
	// Every route's reported sites and deceptive funnels: the verdict covers the whole case, whichever route is shown.
	const confirmedSites = reportedSites(routes);
	const funnels = deceptiveFunnels(routes);

	const targetName =
		submission?.data.kind === "website"
			? websiteSiteName(submission.data.website?.url)
			: (submission?.data.email?.subject as string | undefined) || "Untitled Submission";

	const submissionArtifacts = submission?.artifacts ?? [];
	// The archived page: the selected route's judged page, which on the analyzed route is the case's headline page; a
	// route whose page has no archive falls back to the headline page, and a case without one to its first capture.
	const analyzed = website ? analyzedPage(website) : undefined;
	const routeAnalyzed = website ? analyzedPage({ routes, analyzedRoute: route }) : undefined;
	const archiveCandidates: Array<{ page: CapturePage; url: string }> = website
		? [...[routeAnalyzed, analyzed].flatMap((candidate) => (candidate ? [{ page: candidate.page, url: candidate.hop.url }] : [])), { page: { route: analyzedRoute, step: 0 }, url: website.url }]
		: [];
	const archivedPage = archiveCandidates
		.map((candidate) => ({ ...candidate, mhtml: latestArtifactNamed(submissionArtifacts, websiteCaptureFileNames(candidate.page).mhtml) }))
		.find((candidate) => candidate.mhtml);
	const websiteMhtml = archivedPage?.mhtml;
	const emailScreenshot = submission?.kind === "email" ? latestArtifactNamed(submissionArtifacts, "mail.png") : undefined;
	const emailEml = submissionArtifacts.find(isEmlArtifact);
	const websiteArchive = useArchivedHtml("website", submission?.kind === "website", websiteMhtml?.id);
	const emailArchive = useArchivedHtml("email", submission?.kind === "email", emailEml?.id);
	const hasFailedLinks = submission?.data.kind === "email" && submission.data.email?.linkedWebsites?.some((link) => "error" in link);
	const canRetryAnalysis = Boolean(submission && !hasFailedLinks && canAnalyzeAgain(submission, reportCount, Boolean(website?.url || submission.hasEmailSource)));
	// Only the email image shown beside the facts is left out of the files; a website's screenshots are files.
	const artifacts = submissionArtifacts.filter((x) => x !== emailScreenshot);
	const reportArtifactCount = reports.reduce((count, report) => count + report.artifacts.length, 0);
	const visitPages = routePages(route, walked, submissionArtifacts);

	if (loading && !submission) return <div className="p-10 text-center">Loading...</div>;
	if (!submission) return <div className="p-10 text-center">Submission not found</div>;

	const openSite = website?.url ? (
		<ExternalLinkConfirm
			href={website.url}
			trigger={
				<button type="button" className="shrink-0 rounded-sm p-1 text-muted-foreground hover:text-primary" aria-label="Open the submitted URL" title="Open the submitted URL">
					<ExternalLink className="h-4 w-4" />
				</button>
			}
		/>
	) : null;

	// Mirrors what retryWebsiteAnalysis reuses: a judged capture is never judged again, a failed one is reused.
	const retryHint = submission.kind === "website"
		? websiteCloaking?.outcome === "unresolved"
			? "Visits the site again, including from the residential exit; it will not create a duplicate report."
			: isInvalid
				? "Visits the site again; it will not create a duplicate report."
				: "Reuses the captured website archive when available; it will not create a duplicate report."
		: "Analyzes the original email again; it will not create a duplicate report.";
	const analyzeAgain = { offered: canRetryAnalysis, running: retrying, error: retryError, hint: retryHint, ...(website ? { instructions: website.instructions ?? {} } : {}), onStart: retryAnalysis };
	const retried = retryCountLabel(submission.retries.count);
	const retraction = caseRetraction(submission);
	const joinedCases = reports.every((report) => report.submissionId !== null && String(report.submissionId) !== id)
		? [...new Set(reports.map((report) => String(report.submissionId)))]
		: [];
	// The case's outcome: the operator's retraction, its verdict, or why it was not reported with the way to analyze it again.
	const outcome = retraction ? (
		<OutcomePanel
			title="Report withdrawn"
			info={submission.info ?? retraction.reason}
			analyzeAgain={{ ...analyzeAgain, offered: false }}
		/>
	) : statusKey === "review" ? (
		<OutcomePanel title="Under review" info={submission.info || "We are verifying the evidence before contacting a provider."} analyzeAgain={{ ...analyzeAgain, offered: false }} />
	) : isReported ? (
		<VerdictPanel sites={confirmedSites} funnels={funnels} routeCount={routes.length} onShowRoute={setChosenRoute} reports={reports} caseId={id} submittedSite={website ? targetName : null} watchFollowUps={submission.watchFollowUps} reportCount={reportCount} joinedCases={joinedCases} info={submission.info} onShowReports={() => setTab("reports")} />
	) : isInvalid ? (
		<OutcomePanel
			title="Not reported"
			info={submission.info || (submission.kind === "email" ? "The email was judged not to be phishing; no report was created." : "No reportable phishing or malware evidence was found; no report was created.")}
			analyzeAgain={analyzeAgain}
		/>
	) : isFailed ? (
		<OutcomePanel title="Failure reason" info={submission.info || "The analysis did not complete."} analyzeAgain={analyzeAgain} />
	) : statusKey === "collected" && website?.collected?.reason === "sibling_reported" ? (
		<OutcomePanel
			title="Added to its domain's report"
			info={submission.info || "Not visited: its domain is already reported."}
			related={{ href: `/submissions/${website.collected.intoSubmissionId}`, label: `Open the ${website.collected.siteGroup} report` }}
			analyzeAgain={{ ...analyzeAgain, label: "Visit this host", hint: "Analyzes this host separately and reports it on its own." }}
		/>
	) : statusKey === "collected" && website?.collected?.reason === "redirector_joined" ? (
		<OutcomePanel
			title="Joined existing report"
			info={submission.info || `Redirects to ${website.collected.destinationSite}, which is already being reported.`}
			related={{ href: `/submissions/${website.collected.intoSubmissionId}`, label: `Open the ${website.collected.destinationSite} report` }}
			analyzeAgain={website.collected.visited
				? { ...analyzeAgain, offered: false }
				: { ...analyzeAgain, label: "Visit separately", hint: "Runs a full browser analysis on this URL." }}
		/>
	) : null;

	const submittedHost = website?.url ?? null;
	const showTakedownSummary = (isReported || (statusKey === "collected" && website?.collected?.reason === "redirector_joined")) && !retraction && reportCount > 0;
	const summary = showTakedownSummary
		? takedownSummary(reports, id, { submittedHost, watchFollowUps: submission.watchFollowUps })
		: undefined;
	const takenDown = summary?.takenDown;
	const partiallyTakenDown = summary?.partiallyTakenDown;
	const visitorGuide = retraction ? null : submissionVisitor(confirmedSites);

	return (
		<div className="container mx-auto max-w-7xl px-4 py-8">
			<CasePage
				breadcrumb={{ href: "/", back: "Submissions", current: targetName ?? "Untitled Submission" }}
				actions={<LanguageSwitch locale={locale} />}
				icon={submission.kind === "website" ? <Globe className="size-6 shrink-0 text-muted-foreground" /> : <Mail className="size-6 shrink-0 text-muted-foreground" />}
				title={targetName}
				meta={<ReporterMeta reporterCountry={submission.reporterCountry} reporterHeaders={submission.reporterHeaders} />}
				badges={
					<>
						<Badge variant="outline" className="text-[10px] font-normal text-muted-foreground">
							{formatUtcDateTime(submission.createdAt) ?? "Unknown time"}
						</Badge>
						{retried ? (
							<span className="flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground" title={`Last analyzed again ${formatUtcDateTime(submission.retries.lastAt) ?? ""}`}>
								<RotateCcw className="h-3 w-3" />
								{retried}
							</span>
						) : null}
						<SubmissionStatus status={submission.status} reportedAs={caseReportedAs(submission.data)} queue={submission.visitQueue} />
						{takenDown ? (
							<Badge
								variant="outline"
								className="gap-1 border-emerald-200 bg-emerald-50 text-emerald-800"
								title={`${SITE_STATE_LABEL[takenDown.state]} · checked ${shortUtc(takenDown.checkedAt)} UTC`}
							>
								<CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
								{summary && COPY[locale].takedownState[summary.protection]}
							</Badge>
						) : partiallyTakenDown ? (
							<Badge
								variant="outline"
								className="gap-1 border-amber-200 bg-amber-50 text-amber-800"
								title={partiallyTakenDown.reason}
							>
								<AlertTriangle className="h-3.5 w-3.5" aria-hidden />
								{summary && COPY[locale].takedownState[summary.protection]}
							</Badge>
						) : null}
					</>
				}
				banner={
					<div className="space-y-3">
						<CaseReceipt receipt={receipt} submission={submission} summary={website ? summary : undefined} locale={locale} />
						<CorrectionProgressList corrections={submission.corrections} />
						<div className="grid items-start gap-3 md:grid-cols-2">
							{visitorGuide && <CaseHelp visitor={visitorGuide.visitor} basis={visitorGuide.basis} locale={locale} />}
							<CaseUpdates submissionId={id} locale={locale} />
						</div>
						{submission.campaigns.map((campaign) => <CampaignLink key={campaign.id} campaign={campaign} locale={locale} />)}
					</div>
				}
				main={
					<>
						{routes.length > 1 ? <RouteSelector routes={routes} selected={route} submittedSite={targetName} onSelect={setChosenRoute} /> : null}
						{website ? (
							// Keyed by route: a newly picked route opens on its own judged page, not the index picked on another.
							<SiteVisitBrowser key={route} running={isRunning} unvisited={statusKey === "queued" ? "Not visited yet: the site waits for its turn." : statusKey === "collected" ? "Not visited." : undefined} pages={visitPages} initialPage={routeAnalyzed?.page.step} live={liveVisit} fallbackUrl={website.url ?? ""} openAction={openSite} />
						) : null}
						{submission.data.kind === "email" && <EmailFacts email={submission.data.email} retrying={retrying} retryError={retryError} onRetry={() => void retryAnalysis()} />}
					</>
				}
				activeTab={tab}
				onTabChange={setTab}
				tabs={[
					{
						value: "email",
						label: "Email",
						hidden: !(submission.kind === "email" && emailEml),
						content: emailEml ? (
							<ArchivedFrame
								title="Archived Email"
								date={formatUtcDateTime(emailEml.createdAt) ?? "unknown date"}
								warning="DO NOT CLICK ANY LINKS NOR ENTER ANY SENSITIVE INFORMATION"
								{...emailArchive}
							/>
						) : null,
					},
					{
						value: "runs",
						label: "Analysis",
						content: <RunsTab submission={submission} runs={runsToShow} isRunning={isRunning} />,
					},
					{
						value: "navigation",
						label: "Navigation",
						hidden: !(website && hasNavigation),
						contentClassName: "space-y-2",
						content: website && hasNavigation ? (
							<>
								{website.rotation ? <RotationNote rotation={website.rotation} onSelect={setChosenRoute} /> : null}
								{walked ? <NavigationTab route={route} walked={walked} headline={headlineRoute} website={website} artifacts={submissionArtifacts} /> : null}
							</>
						) : null,
					},
					{
						value: "reports",
						label: `Reports (${reportCount})`,
						content: <SubmissionReports reports={reports} caseId={id} submittedHost={submittedHost} watchFollowUps={submission.watchFollowUps} {...(website?.investigation ? { investigation: website.investigation } : {})} />,
					},
					{
						value: "artifacts",
						label: `Files (${artifacts.length + reportArtifactCount})`,
						content: <ArtifactsTab artifacts={artifacts} reports={reports} />,
					},
					{
						value: "website",
						label: "Archived page",
						hidden: !(website && websiteMhtml),
						content: website && websiteMhtml ? (
							<ArchivedFrame
								title="Archived Website"
								date={formatUtcDateTime(websiteMhtml.archivedAt ?? websiteMhtml.createdAt) ?? "unknown date"}
								subtitle={`Captured page: ${archivedPage!.url}${routes.length > 1 ? ` · ${routeLabel(archivedPage!.page.route)}` : ""}`}
								warning="DO NOT ENTER ANY SENSITIVE INFORMATION"
								{...websiteArchive}
							/>
						) : null,
					},
					{
						value: "whois",
						label: "WHOIS",
						hidden: !website,
						content: website ? <WhoisTab url={website.url} whois={website.whois} /> : null,
					},
				]}
				stickySide
				side={
					<>
						{outcome}
						{isReported && !retraction && reportCount > 0 ? (
							<SubmissionTakedownCard reports={reports} reportCount={reportCount} joinedCases={joinedCases} submittedHost={submittedHost} watchFollowUps={submission.watchFollowUps} onShowReports={() => setTab("reports")} />
						) : null}
						{website?.instructions ? <ReporterInstructionsPanel instructions={website.instructions} /> : null}
						{website ? (
							<SiteVisitTimeline running={isRunning} visit={walked?.visit} offeredDownload={offeredDownload} live={liveVisit} pageCount={visitPages.length} routeName={routes.length > 1 ? routeLabel(route) : undefined} />
						) : null}
						{emailScreenshot ? (
							<div className="overflow-hidden rounded-lg border bg-muted">
								{/* eslint-disable-next-line @next/next/no-img-element */}
								<img src={`/api/artifacts/${emailScreenshot.id}`} alt="The reported email, rendered" className="block h-auto w-full" />
							</div>
						) : null}
					</>
				}
			/>
		</div>
	);
}
