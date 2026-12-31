import { CHALLENGE_EGRESS, FABRIC_EGRESS_LABEL, type FabricEgress } from "../../browser/fabric";
import type { SiteVisitOptions } from "../archive/types";
import { visitSite } from "../archive/visit_site";
import { errorText } from "../../util/error_text";
import { unescapeHtml } from "../../util/html";
import { snippet } from "../../util/text";
import type { WebsiteCloakedDestination, WebsiteCloaking, WebsiteDevice, WebsiteRevisit, VisitDataSent, WebsiteKitResource, WebsiteNavigationHop, WebsiteSiteAssessment, WebsiteSiteClassification, WebsiteVisitRecord } from "../types";
import { cloakedDestination, deviceCloaking, turnedAwayWalks, WEBSITE_CAPTURE_EGRESS } from "../archive/cloaking";
import { VISIT_BUDGET_MS } from "../../site_visit/visit_task";
import { ArtifactsEntity } from "../../db/entities/artifacts";
import { runStreamedAnalysisRun } from "../../analysis/run";
import { publishEvent } from "../../event/event_transport";
import { defaultResponseModel } from "../../openai/client";
import { LlmRateLimitedError, llmRateLimitRetryAfterMs } from "../../openai/rate_limit";
import { classifyBareErrorPage } from "../../network/error_page";
import { extractPasteCommands } from "../../malware/paste_commands";
import { extractWebsiteDataEntryFields } from "../analysis/fields";
import { offeredDownloadOf } from "./offered_download";
import { inspectLinkedStoreExtensions } from "./store_extensions";
import { isSameWebsite, websiteSite } from "../info/site";
import { createExfiltrationCanaries } from "../../exfiltration/canaries";
import { discoverExfiltrationBackends } from "../../exfiltration/analysis";
import type { CapturedNetworkRequest, ExfiltrationBackend, ExfiltrationCanaries } from "../../exfiltration/types";
import { taskAgentVisit } from "../../site_visit/agent";
import { visitAccessSteps } from "../../site_visit/access_steps";
import { visitNavigation, visitPages, type VisitPage } from "../../site_visit/evidence";
import type { SiteVisitLiveEvent, SiteVisitRecording } from "../../site_visit/visit";
import { closeVisitControl, openVisitControl, type VisitControl } from "../../site_visit/control";
import type { NarrativeVisitPage } from "../analysis/narrative";
import { isWebPage } from "../../network/web_page";
import { lookupDomainRegistration } from "../info/domain_registration";
import { buildWebsiteClassificationInput, validateWebsiteSiteClassification, websiteClassificationFingerprint, websiteMobileHandoff, WEBSITE_CLASSIFICATION_FORMAT, type WebsiteEvidenceArchive } from "../analysis/classification";
import { emitStep } from "./progress";
import { analyzedCaptureStep, type CapturePage } from "./capture_files";
import { isNetworkDocument } from "./tab_recording";
import { capturedArchiveHop, chainSiteAssessments, isReportable } from "../info/report_hops";
import { isNavigationLure, provenLures } from "./lures";
import { saveVisitEvidence, websiteEvidence } from "../analysis/evidence";
import { detectPageEvasionSignals } from "../analysis/evasion";
import { challengeInconclusive, continuedRevisit } from "./revisit";
import type { WebsiteAnalysisDependencies, WebsiteCapture } from "../analysis/analysis_types";
import type { ReporterInstructions } from "../../submissions/instructions";
import { brandOwnedEndpoints, brandOwnSiteVerdict, checkBrandAffiliation, withBrandOwnership } from "../analysis/brand_affiliation";
import { WEBSITE_DEVICE_LABEL, type BrandOwnership } from "../types";
import { extractFunnel } from "../../abuse/funnel/extract";

/** Every page's kit files, once per hash. */
function mergedKitResources(...captures: WebsiteCapture[]): WebsiteKitResource[] {
	return captures.flatMap((capture) => capture.kitResources ?? [])
		.filter((resource, index, all) => all.findIndex((other) => other.sha256 === resource.sha256) === index);
}


/**
 * The classifier's verdict on one captured page; it reads the page and
 * records its model run with the case. A phishing verdict on a domain that
 * turns out to be the imitated brand's own becomes benign.
 */
export async function classifyCapturedPage(submissionId: bigint, hop: WebsiteNavigationHop, archive: WebsiteEvidenceArchive, dependencies: WebsiteAnalysisDependencies, analysisInstructions: string | undefined) {
	// A script, stylesheet, JSON error, or binary file is not a web page anyone is lured by; skip classification without fabricating a classifier rejection.
	if (!isWebPage(hop.contentType)) {
		return { classification: { finding: "insufficient_evidence" } satisfies WebsiteSiteClassification, mobileHandoff: false };
	}
	const { result } = await runStreamedAnalysisRun({
		submissionId,
		analysisKind: "classification",
		options: {
			model: defaultResponseModel,
			// Registration is supplementary context here. The ownership check records any outage of its own.
			input: buildWebsiteClassificationInput(hop, archive, await (dependencies.domainRegistration ?? lookupDomainRegistration)(new URL(hop.url).hostname).catch(() => undefined), analysisInstructions),
			// The classifier checks a brand's official domains when the page's domain is not the one it knows.
			tools: [{ type: "web_search" }],
			text: { format: WEBSITE_CLASSIFICATION_FORMAT, verbosity: "low" },
			stream: true,
		},
	}, { client: dependencies.analysisClient });
	const classification = validateWebsiteSiteClassification(result.output_parsed, {
		text: archive.text.toString("utf-8"),
		html: archive.html.toString("utf-8"),
		url: hop.url,
		hasScreenshot: Boolean(archive.screenshotPng?.byteLength),
		...(archive.hiddenFrames ? { hiddenFrames: archive.hiddenFrames } : {}),
		...(archive.offeredDownload ? { offeredDownload: archive.offeredDownload } : {}),
		...(archive.clipboardWrites ? { clipboardWrites: archive.clipboardWrites } : {}),
	});
	return {
		classification: await brandOwnSiteVerdict(classification, hop.url, archive.dataSent ?? [], dependencies.brandAffiliation ?? checkBrandAffiliation),
		mobileHandoff: websiteMobileHandoff(result.output_parsed),
	};
}

/** The visit as the case keeps it: what the agent and a person who took over did, the pages it recorded, the steps that reach them, every request that carried synthetic values, and what its pages copied. */
function visitRecord(recording: SiteVisitRecording<unknown>, pages: ReadonlyArray<VisitPage<WebsiteCapture>>): WebsiteVisitRecord {
	const { agent } = recording;
	const clipboardWrites = pages.flatMap((page) => page.clipboardWrites);
	const walked = pages.slice(1).map(({ archive, shownFrom }) => ({ url: archive.url, ...(pageTitle(archive.html) ? { title: pageTitle(archive.html) } : {}), at: shownFrom.toISOString() }));
	return {
		outcome: agent.outcome,
		...(agent.failure ? { failure: agent.failure } : {}),
		...(agent.reloadedFrom ? { reloadedFrom: agent.reloadedFrom } : {}),
		...(agent.report ? { report: agent.report } : {}),
		actions: agent.actions.slice(0, MAX_RECORDED_ACTIONS).map(({ kind, text, actor, at }) => ({ kind, text, actor, ...(at ? { at } : {}) })),
		...(walked.length ? { pages: walked } : {}),
		accessSteps: visitAccessSteps(agent.actions, pages.map((page) => ({ url: page.archive.url, shownFrom: page.shownFrom }))).slice(0, MAX_RECORDED_ACCESS_STEPS),
		dataSent: pages.flatMap((page) => page.dataSent).slice(0, MAX_RECORDED_DATA_SENT),
		downloadFailures: recording.downloadFailures,
		...(clipboardWrites.length ? { clipboardWrites } : {}),
	};
}

const MAX_RECORDED_ACTIONS = 80;
const MAX_RECORDED_ACCESS_STEPS = 200;
const MAX_RECORDED_DATA_SENT = 40;

/** A site of the chain whose page was found reportable: that page, its hop and its verdict. */
export type WebsiteChainSite = {
	archive: WebsiteCapture;
	capturedHop: WebsiteNavigationHop;
	classification: WebsiteSiteClassification;
	/** Requests that sent synthetic values to another site while a page of this site was shown. */
	dataDrops: VisitDataSent[];
	/** The other sites its pages sent synthetic values to, as report targets (`siteTraffic`): none the brand's. */
	backends: ExfiltrationBackend[];
	/** The requests the browser sent while its pages were shown: the evidence of its backends. */
	requests: CapturedNetworkRequest[];
};

/** A page the visit showed, as the narrative and the funnel read it: the hop that served it, when, and the page its capture files are named after. */
export type WebsiteShownPage = NarrativeVisitPage & { hopIndex: number; capturedAt: Date; page: CapturePage; html?: string };

/** A site's verdict: the page it rests on and what that page was found to be. */
type SiteVerdict = { judgedHopIndex: number; classification: WebsiteSiteClassification };

/**
 * A visit opened again (as a phone, from another network): the earlier
 * visit's hops, the page it opened again, and why, with the pages it showed
 * and its sites' verdicts, which the case keeps for the hops they judged.
 */
type Revisit = { hops: WebsiteNavigationHop[]; from: WebsiteNavigationHop; revisit: WebsiteRevisit; pages: WebsiteShownPage[]; verdicts: ReadonlyMap<string, SiteVerdict> };

/** What one visit of the chain found: every site's verdict, the page the case's verdict rests on, and the evidence around it. */
export type WebsiteVisitResult = {
	/** The page the case's verdict rests on: the first reportable page, else the last page shown. */
	archive: WebsiteCapture;
	capturedHop: WebsiteNavigationHop;
	classification: WebsiteSiteClassification;
	/** The whole chain, response by response, through the last page shown. */
	chain: WebsiteNavigationHop[];
	/** One per hop of the chain: the verdict of its site. */
	assessments: WebsiteSiteAssessment[];
	/** Each site whose page was found reportable, in the order the visit reached them. */
	reportable: WebsiteChainSite[];
	canaries: ExfiltrationCanaries;
	record: WebsiteVisitRecord;
	/** Every page the visit showed, in order, earlier visits of a revisit first. */
	pages: WebsiteShownPage[];
	/** Captured network requests (including JSON API response bodies) observed during the visit. */
	requests?: CapturedNetworkRequest[];
	/** Set when the visit could not finish and nothing it saw is reportable: no verdict, another visit may. */
	inconclusive?: string;
	/** Set when the flow's destination answered every network tried with nothing and sent the visit back. */
	cloakedDestination?: WebsiteCloakedDestination;
	/**
	 * Set when nothing reportable was found and the site whose page this walk
	 * was shown sent a later walk, as another device, elsewhere: that page is
	 * the one the site keeps for the browsers it targets, not a verdict on it.
	 */
	deviceCloaking?: WebsiteCloaking;
	/** Set when every walk from this point onward short-circuited on an unchanged already-seen landing snapshot. */
	skippedUnchangedRevisit?: true;
};

type SnapshotClassification = {
	classification: WebsiteSiteClassification;
	mobileHandoff: boolean;
	/** True when the walk that produced this snapshot stayed on the landing page with zero interactive steps. */
	staticLanding: boolean;
};

function snapshotCacheKey(hop: WebsiteNavigationHop, archive: WebsiteEvidenceArchive): string {
	return `${websiteSite(hop.url)}\n${websiteClassificationFingerprint(hop, archive)}`;
}

/** A real web page answered with HTTP 2xx/3xx (or unknown status from a stored snapshot). */
function isHtmlSuccessHop(hop: WebsiteNavigationHop): boolean {
	return isWebPage(hop.contentType) && (hop.status === null || (hop.status >= 200 && hop.status < 400));
}

/** Whether a non-reportable degraded revisit/step response (4xx/5xx or non-HTML content like `200 application/json`) would overwrite an earlier `200..399 text/html` capture. */
function isDegradedErrorRevisit(earlierHop: WebsiteNavigationHop, laterHop: WebsiteNavigationHop, laterClassification: WebsiteSiteClassification): boolean {
	return !isReportable(laterClassification)
		&& isHtmlSuccessHop(earlierHop)
		&& (!isWebPage(laterHop.contentType) || (laterHop.status !== null && laterHop.status >= 400));
}

/**
 * Whether a single-page initial landing capture is a bare 404/410/gone error
 * page on the submitted site (reusing `error_page.ts`'s actionable-content and
 * length guards so 404 pages with buttons, links, or forms are never skipped).
 */
function isPlainNotFoundPage(archive: WebsiteCapture, capturedHop: WebsiteNavigationHop, chain: readonly WebsiteNavigationHop[], startUrl: string): boolean {
	if (archive.cloaking || archive.hiddenFrames?.length || archive.offeredDownload || archive.clipboardWrites?.length || archive.dataSent?.length) return false;
	try {
		if (!isSameWebsite(capturedHop.url, startUrl)) return false;
		if (chain.some((hop) => hop.redirectTo && !isSameWebsite(hop.redirectTo, startUrl))) return false;
	} catch {
		return false;
	}
	return classifyBareErrorPage({ html: archive.html.toString("utf-8"), text: archive.text.toString("utf-8") }) === "not_found";
}

/**
 * Why a walk whose last page is the site's bare refusal ("Unauthorized
 * access", a 403) says nothing about the site: kits check a visitor on page
 * after page and then turn away the one they do not want.
 */
function endedOnRefusal(archives: readonly WebsiteCapture[]): string | undefined {
	const last = archives.at(-1);
	if (!last) return undefined;
	const page = { html: last.html.toString("utf-8"), text: last.text.toString("utf-8") };
	return classifyBareErrorPage(page) === "blocked" ? `the site refused the visit: ${last.url} answered only "${snippet(page.text, 120)}".` : undefined;
}

/**
 * Why a walk that read none of the files it was offered says nothing about
 * the site: a page that hands out a stealer often shows nothing else that is
 * wrong. A file too large for any visit leaves the page's own verdict.
 */
function unreadDownload({ downloads, downloadFailures }: Pick<SiteVisitRecording<unknown>, "downloads" | "downloadFailures">): string | undefined {
	const unread = downloads.length ? undefined : downloadFailures.find((failure) => !failure.tooLarge);
	return unread && `the file it offers could not be read: ${unread.url} (${unread.reason}).`;
}

const VENDOR_CHALLENGE_TAG_PATTERNS: readonly RegExp[] = [
	// Anti-bot challenge scripts and iframes loaded from vendor endpoints (require whitespace before `src` so `data-src` never matches).
	/<(?:script|iframe)\b[^>]*\ssrc\s*=\s*["'][^"']*(?:challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform|hcaptcha\.com|recaptcha|captcha-delivery\.com|px-captcha|awswaf|_incapsula_resource)/i,
	// Anti-bot challenge widget containers, forms, or inputs identified by real class/id/name attributes (never `data-class`, `data-id`, etc.).
	/<(?:div|form|input|section|span)\b[^>]*\s(?:class|id|name)\s*=\s*["'][^"']*(?:cf-turnstile|cf-chl|challenge-running|challenge-stage|challenge-form|challenge-success-text|g-recaptcha|h-captcha|px-captcha|ddg-captcha|vercel-challenge)/i,
	// Inline Cloudflare challenge bootstrap script (bounded to one <script> element so body prose between scripts never matches).
	/<script\b[^>]*>(?:(?!<\/script\b)[\s\S])*?\b_cf_chl_opt\b(?:(?!<\/script\b)[\s\S])*?<\/script>/i,
];
const CLICKFIX_INSTRUCTION_RE = /windows\s*\+\s*r|win\s*\+\s*r|ctrl\s*\+\s*v|cmd\s*\+\s*space|\bpowershell\b|\bosascript\b|\bterminal\b/i;

/**
 * Whether a single captured page from a challenge-blocked walk carries actual
 * vendor anti-bot challenge HTML tags/attributes (Cloudflare Turnstile /
 * challenge-platform, hCaptcha, reCAPTCHA, DataDome, AWS WAF, Imperva, etc.)
 * rather than plain body prose mentioning a challenge domain or a ClickFix lure.
 */
function isCapturedChallengePage(archive: WebsiteCapture): boolean {
	if (archive.hiddenFrames?.length || archive.offeredDownload || archive.clipboardWrites?.length || archive.dataSent?.length) return false;
	const html = archive.documentHtml ?? archive.html.toString("utf-8");
	const text = archive.text.toString("utf-8");
	if (text.length > 2_500) return false;
	if (extractWebsiteDataEntryFields(archive.html.toString("utf-8")).length > 0) return false;
	if (extractPasteCommands(text).length > 0 || CLICKFIX_INSTRUCTION_RE.test(text)) return false;
	return VENDOR_CHALLENGE_TAG_PATTERNS.some((pattern) => pattern.test(html));
}

/** What each live visit of a walk presents and where it comes from, given what the walk asks for: a phone, a network. */
export type WalkBrowser = (wanted: { device?: WebsiteDevice; egress?: FabricEgress; egressCountry?: string }) => Pick<SiteVisitOptions, "visitor" | "device" | "egress" | "egressCountry" | "backoffMs">;

type WalkParams = {
	submissionId: bigint;
	/** The route of the case this walk is: its files are named after it. */
	route: number;
	/**
	 * The networks a revisit of this walk may come from: a challenge's other
	 * exit, a cloaked destination's other networks. Every network by default;
	 * a sampled visit of a rotating link stays on the network it came from.
	 */
	networks?: readonly FabricEgress[];
	/** The submitted URL. */
	url: string;
	/** The reporter's instructions: the browser's for every visit of the walk, revisits too, the analysis's for each classification. */
	instructions?: ReporterInstructions;
	browser: WalkBrowser;
	dependencies: WebsiteAnalysisDependencies;
	/**
	 * The walk's first page when the case holds it already (an MHTML the
	 * reporter uploaded, a stored capture a retry analyzes): the walk loads
	 * its address live and walks on from there, and this page is its step 0.
	 */
	stored?: WebsiteCapture;
	/**
	 * Analyze `stored` directly without launching a live browser or saving
	 * duplicate visit evidence (used when resuming from a saved capture after an
	 * AI rate-limit deferral or retrying a failed case with its archived page).
	 */
	reuseStoredCapture?: boolean;
	/**
	 * The persisted visit record of `stored` (including `accessSteps` and actions)
	 * so resuming from a stored capture never loses prior interaction history.
	 */
	storedVisit?: WebsiteVisitRecord;
	/**
	 * Snapshot classification cache shared across the entire revisit chain
	 * (desktop -> macOS -> iPhone -> network retries) so identical pages are
	 * neither re-walked nor re-classified.
	 */
	seenSnapshots?: Map<string, SnapshotClassification>;
	/**
	 * The walk's first page (step 0), stored or live: keep it with the case
	 * and say whether the walk goes on in the same browser. A live decoy is
	 * never walked, whatever it says.
	 */
	onInitialPage?: (first: WebsiteCapture) => Promise<boolean>;
	/**
	 * Invoked after a live single-page walk completes cleanly (`outcome === "completed"`,
	 * no challenge/error) before classification starts, so a subsequent AI 429 deferral
	 * can safely resume from the stored capture without fabricating a completed walk.
	 */
	onCompletedSinglePageWalk?: (record: WebsiteVisitRecord) => Promise<void>;
	/** The live view of the walk's first visit, opened in `loading` mode by the caller; each revisit opens its own. */
	control?: VisitControl;
	/** The address the walk loads; the stored page's, else the submitted URL. */
	start?: string;
	/** The device the walk presents: a phone or Windows desktop after a revisit. */
	device?: WebsiteDevice;
	/** Canonical device profiles already walked in this chain, so the OS/device fallback ladder never repeats one. */
	triedDevices?: readonly WebsiteDevice[];
	/**
	 * The walk is one browser's view (a sampled visit of a rotating link, whose
	 * browsers include the phone): a desktop shown nothing reportable is not
	 * walked again as a phone.
	 */
	keepsDevice?: boolean;
	/** The revisit that led to this walk, when it is one. */
	revisit?: Revisit;
	/** A visit before this one was blocked by a challenge and opened again from another network; it is not repeated twice. */
	challengeRetried?: boolean;
	/** The network every later visit of the walk uses: the one a challenge let through. */
	egress?: FabricEgress;
	/** The walks of this flow so far when its destination cloaked them: the networks that were turned away, those that could not be tried, and when the first walk began. */
	cloaked?: { answered: FabricEgress[]; notTried: Array<{ network: string; reason: string }>; startedAt: number };
};

/** One live visit of a walk: its first page (step 0), the network it came from, and its recording, absent when a decoy was not walked or an unchanged revisit / reused archive skipped the agent. */
type LiveWalk = {
	first: WebsiteCapture;
	egress?: FabricEgress;
	canaries: ExfiltrationCanaries;
	recording?: SiteVisitRecording<WebsiteCapture>;
	reusedStored?: true;
	skippedUnchangedRevisit?: true;
	startedAt: number;
};

/** The live view of a case's visit: viewers watch it from before its browser starts, and may drive it once its agent walks. */
export function openLiveView(submissionId: bigint): VisitControl {
	return openVisitControl(String(submissionId), liveEvents(submissionId), { mode: "loading", status: "Starting the visit…" });
}

const liveEvents = (submissionId: bigint) => (event: SiteVisitLiveEvent) => { void publishEvent(`run:${submissionId}`, event); };

/**
 * Walk the chain with the visiting agent from the site's first page, as its
 * victim would, across every site it leads to, in the one browser that
 * loaded it, then judge what the visit recorded: each page in the order it
 * was shown, with the synthetic values it sent off and the file it made the
 * visitor download. Each site's verdict is its first reportable page, else
 * its last page shown; a site already found reportable is not judged again,
 * unless it is only a navigation lure, which stands only when the walk saw
 * the data it links to collected (`provenLures`).
 * A site that turns desktops away is visited again as a phone, and so is one
 * that showed a desktop nothing reportable (device cloaking). Returns
 * nothing when `onInitialPage` stopped the walk at its first page.
 */
export async function visitWebsite(params: WalkParams): Promise<WebsiteVisitResult | undefined> {
	const shared: WalkParams = params.seenSnapshots ? params : { ...params, seenSnapshots: new Map() };
	const walk = await walkLive(shared);
	return walk && judgeWalk(shared, walk);
}

/**
 * Open the walk's address live and walk on from its first page, in the same
 * browser, unless `onInitialPage` stops it there (undefined) or `reuseStoredCapture`
 * analyzes the case's already-stored archive without launching a browser.
 */
async function walkLive(params: WalkParams): Promise<LiveWalk | undefined> {
	const { submissionId, dependencies, stored, onInitialPage } = params;
	const startedAt = Date.now();
	if (stored && params.reuseStoredCapture) {
		if (onInitialPage && !await onInitialPage(stored)) return undefined;
		return { first: stored, egress: stored.egress, canaries: createExfiltrationCanaries(), startedAt, reusedStored: true };
	}
	const control = params.control ?? openLiveView(submissionId);
	try {
		if (stored && onInitialPage && !await onInitialPage(stored)) return undefined;
		const canaries = createExfiltrationCanaries();
		let stopped = false;
		let skippedUnchangedRevisit = false;
		const visit = await (dependencies.visitSite ?? visitSite)({
			url: walkStart(params),
			...params.browser({ device: walkDevice(params), egress: params.egress }),
			control,
			...(dependencies.signal ? { signal: dependencies.signal } : {}),
			walk: async (initial) => {
				if (!stored && onInitialPage && !await onInitialPage(initial)) {
					stopped = true;
					return undefined;
				}
				// During a device-cloaking fallback revisit, skip launching the interactive
				// agent ONLY when an earlier profile already proved this exact landing
				// snapshot is definitively benign with zero interactive steps (static page).
				// `insufficient_evidence` pages or pages where desktop interacted still run
				// the agent so device-cloaked flows behind a first click are never missed.
				if (params.revisit?.revisit.reason === "device_cloaked" && initial.cloaking?.outcome !== "unresolved" && params.seenSnapshots?.size) {
					const initialHop = capturedArchiveHop(initial);
					const cached = params.seenSnapshots.get(snapshotCacheKey(initialHop, initial));
					if (cached && cached.classification.finding === "benign" && cached.staticLanding) {
						skippedUnchangedRevisit = true;
						return undefined;
					}
				}
				await emitStep(submissionId, "site_visit", 45);
				return { canaries, agent: dependencies.visitAgent ?? taskAgentVisit(), ...(params.instructions?.browser ? { instructions: params.instructions.browser } : {}), live: liveEvents(submissionId) };
			},
		});
		if (stopped) return undefined;
		return {
			first: stored ?? visit.initial,
			egress: visit.initial.egress,
			canaries,
			startedAt,
			...(visit.recording ? { recording: visit.recording } : {}),
			...(skippedUnchangedRevisit ? { skippedUnchangedRevisit: true as const } : {}),
		};
	} finally {
		await closeVisitControl(control);
	}
}

/** The device a walk asks its browser for: the one it was given, else the stored page's. */
function walkDevice({ device, stored }: WalkParams): WebsiteDevice | undefined {
	return device ?? stored?.device;
}

/** The address a walk loads: the one it was given, else the stored page's, else the submitted URL. */
function walkStart({ start, stored, url }: WalkParams): string {
	return start ?? (stored && isNetworkDocument(stored.url) ? stored.url : undefined) ?? url;
}

/**
 * Whether a captured snapshot holds observable page content or visitor-observed
 * activity. An empty DOM-wiped snapshot (e.g. `<html style="display: none;"><body></body></html>`
 * after an anti-DevTools kill-switch) has none and must never overwrite an earlier
 * non-empty snapshot of the same site (production case 386642078861365249).
 */
function hasCapturedContent(archive: WebsiteCapture): boolean {
	return archive.text.toString("utf-8").trim().length > 0
		|| Boolean(archive.screenshotPng?.byteLength)
		|| Boolean(archive.hiddenFrames?.length)
		|| Boolean(archive.offeredDownload)
		|| Boolean(archive.linkedExtensions?.some((ext) => ext.malExt !== undefined))
		|| Boolean(archive.clipboardWrites?.length)
		|| Boolean(archive.dataSent?.length);
}

/** Canonical target profiles the OS/device cloaking fallback ladder covers, in order. */
const CLOAKING_FALLBACK_DEVICES: readonly WebsiteDevice[] = ["desktop", "macos", "iphone"];

/**
 * Which canonical target profile a walk presented: Windows desktop (`"desktop"`),
 * macOS desktop (`"macos"`), iPhone (`"iphone"`), or another reporter OS/form factor
 * (`"other_desktop"` / `"other_mobile"`) that does not cover those targets.
 */
function presentedProfile(browser: WalkBrowser, device: WebsiteDevice | undefined): WebsiteDevice | "other_desktop" | "other_mobile" {
	const presented = browser(device ? { device } : {});
	if (presented.device === "iphone") return "iphone";
	if (presented.device === "macos") return "macos";
	if (presented.device === "desktop" || !presented.visitor) return "desktop";
	if (presented.visitor.screen !== "desktop") {
		return /\biPhone\b/i.test(presented.visitor.override.userAgent) ? "iphone" : "other_mobile";
	}
	if (/\bWindows\b/i.test(presented.visitor.override.userAgent)) return "desktop";
	if (/\bMacintosh\b/i.test(presented.visitor.override.userAgent)) return "macos";
	return "other_desktop";
}

/** How a person reads the browser a walk presented: a device of the case's, else the User-Agent it was given. */
function presentedBrowserLabel(browser: WalkBrowser, device: WebsiteDevice | undefined): string {
	const presented = browser(device ? { device } : {});
	if (presented.device) return WEBSITE_DEVICE_LABEL[presented.device];
	return presented.visitor ? `the browser with User-Agent "${presented.visitor.override.userAgent}"` : WEBSITE_DEVICE_LABEL.desktop;
}

/** Judge what one live walk recorded, and walk again (as a phone, from another network) when the site asks for it. */
async function judgeWalk(params: WalkParams, walk: LiveWalk): Promise<WebsiteVisitResult> {
	const { submissionId, url, dependencies } = params;
	/** Walk again; a failure other than the case's own abort is logged and handed to `failed`, and leaves this walk's result. */
	const tryWalkLive = (next: WalkParams, attempt: string, failed?: (error: string) => void) => walkLive(next).catch((error: unknown) => {
		dependencies.signal?.throwIfAborted();
		console.warn(`${attempt} failed: ${errorText(error)}`);
		failed?.(errorText(error));
		return undefined;
	});
	const { first, canaries } = walk;
	const recording = walk.recording ?? (walk.reusedStored || walk.skippedUnchangedRevisit ? completedWithoutWalk : notWalked);

	// If the visiting agent failed because the LLM gateway was rate-limited, defer immediately
	// before persisting visit evidence or classifying an incomplete walk.
	if (recording.agent.outcome === "failed" && recording.agent.failure) {
		const agentRetryAfterMs = llmRateLimitRetryAfterMs(recording.agent.failure);
		if (agentRetryAfterMs !== undefined) {
			throw new LlmRateLimitedError(recording.agent.failure, agentRetryAfterMs);
		}
	}

	const pages = visitPages<WebsiteCapture>(first, recording, canaries);
	const record = walk.reusedStored && params.storedVisit ? params.storedVisit : visitRecord(recording, pages);
	// A visit that walked the live site is evidence of how the values were entered and where they went.
	if (walk.recording) {
		await saveVisitEvidence({ submissionId, route: params.route, url, device: first.device, ...(first.userAgent ? { userAgent: first.userAgent } : {}), egress: walk.egress ?? first.egress, ...(first.egressCountry ? { egressCountry: first.egressCountry } : {}), recording, pages, canaries, dependencies });
		// Persist the completed single-page walk record before classification so a 429 deferral
		// during classification knows the walk genuinely finished (whereas an unfinished agent 429
		// or multi-page walk never qualifies for page-0 stored-capture reuse).
		if (
			!params.revisit
			&& params.route === 0
			&& pages.length === 1
			&& recording.agent.outcome === "completed"
			&& !recording.agent.endedOnError
			&& !recording.agent.report?.blockedByChallenge
		) {
			await params.onCompletedSinglePageWalk?.(record);
		}
	}

	// Each page with the navigation that led to it, what it sent, and the file it delivered.
	const lookups = dependencies.downloadLookups;
	const prefix = params.revisit ? continuedRevisit(params.revisit) : [];
	const archives: WebsiteCapture[] = [];
	let hopsBefore = prefix.length;
	for (const [position, page] of pages.entries()) {
		const [file] = page.downloads;
		const directDownload = file ? await offeredDownloadOf(file, page.archive.url, lookups) : undefined;
		const storeCheck = await inspectLinkedStoreExtensions({
			pageUrl: page.archive.url,
			html: page.archive.html.toString("utf-8"),
			hasDirectDownload: Boolean(directDownload),
			dependencies,
		});
		const offeredDownload = directDownload ?? storeCheck.offeredDownload;
		const linkedExtensions = storeCheck.linkedExtensions;
		const navigation = visitNavigation(pages.slice(0, position + 1));
		// The page's own hops follow every hop before it in the chain; their bodies keep their place.
		const hopBodies = (page.archive.hopBodies ?? []).map(({ hopIndex, body }) => ({ hopIndex: hopIndex + hopsBefore, body }));
		hopsBefore += page.archive.navigationHops.length;
		archives.push({
			...page.archive,
			requestedUrl: first.requestedUrl,
			navigationHops: [...prefix, ...navigation].map((hop, index) => ({ ...hop, index })),
			...(hopBodies.length ? { hopBodies } : {}),
			kitResources: mergedKitResources(...pages.slice(0, position + 1).map((shown) => shown.archive)),
			...(first.cloaking ? { cloaking: first.cloaking } : {}),
			...(first.providerWarning ? { providerWarning: first.providerWarning } : {}),
			...(first.device ? { device: first.device } : {}),
			...(offeredDownload ? { offeredDownload } : {}),
			...(linkedExtensions?.length ? { linkedExtensions } : {}),
			...(page.dataSent.length ? { dataSent: page.dataSent } : {}),
			...(page.clipboardWrites.length ? { clipboardWrites: page.clipboardWrites } : {}),
		});
	}

	// The narrative and the funnel read every page shown, the earlier visit's too.
	const shownPages: WebsiteShownPage[] = [
		...(params.revisit?.pages ?? []),
		...archives.map((page) => {
			// `page.html` comes from `capturedDocumentContent`, which strips `<script>` tags;
			// scan `documentHtml` when available so inline anti-DevTools scripts are observed.
			const evasion = detectPageEvasionSignals({ url: page.url, html: page.documentHtml ?? page.html.toString("utf-8"), kitResources: page.kitResources });
			return {
				url: page.url,
				...(pageTitle(page.html) ? { title: pageTitle(page.html) } : {}),
				text: page.text.toString("utf-8"),
				html: page.documentHtml ?? page.html.toString("utf-8"),
				...(evasion.length ? { evasion } : {}),
				hopIndex: capturedArchiveHop(page).index,
				capturedAt: page.archivedAt,
				page: { route: params.route, step: analyzedCaptureStep(page.navigationHops) },
			};
		}),
	];

	// Judge the pages in the order they were shown, each site until one of its pages is reportable; a navigation
	// lure's site goes on being judged, since a later page of it may be the step that collects the data. A reportable
	// verdict reached without a screenshot also keeps checking later hops on the same site that do have a screenshot,
	// so visual branding is seen (and reports get a screenshot).
	const walkInteracted = pages.length > 1 || record.accessSteps.length > 0 || Boolean(record.pages?.length);
	const staticLanding = !walkInteracted && (Boolean(walk.recording) || Boolean(walk.reusedStored && params.storedVisit));
	const pageVerdicts = new Map<string, { position: number; capturedHop: WebsiteNavigationHop; classification: WebsiteSiteClassification; snapshotKey?: string }>();
	const hasScreenshotAt = (position: number) => Boolean(archives[position]?.screenshotPng?.byteLength);
	const judge = (site: string, verdict: { position: number; capturedHop: WebsiteNavigationHop; classification: WebsiteSiteClassification; snapshotKey?: string }) => {
		const known = pageVerdicts.get(site);
		// Never let a non-reportable 4xx/5xx error response replace an earlier `200..399 text/html` verdict.
		if (known && isDegradedErrorRevisit(known.capturedHop, verdict.capturedHop, verdict.classification)) {
			return;
		}
		// Visual inspection of the exact same URL supersedes an earlier screenshotless reportable verdict.
		const visuallyRefutedSameUrl = Boolean(
			known
			&& isReportable(known.classification)
			&& !hasScreenshotAt(known.position)
			&& hasScreenshotAt(verdict.position)
			&& verdict.capturedHop.url === known.capturedHop.url
			&& (verdict.classification.finding === "benign" || verdict.classification.finding === "prank_or_troll"),
		);
		if (visuallyRefutedSameUrl && known?.snapshotKey) {
			seenSnapshots.set(known.snapshotKey, { classification: verdict.classification, mobileHandoff: false, staticLanding: false });
		}
		// A later page of a lure's site (or of a screenshotless reportable site) that shows nothing reportable leaves the verdict standing.
		if (!known || !isReportable(known.classification) || isReportable(verdict.classification) || visuallyRefutedSameUrl) {
			pageVerdicts.set(site, verdict);
		}
	};
	const seenSnapshots = params.seenSnapshots ?? new Map<string, SnapshotClassification>();
	let asksForPhone = recording.agent.report?.asksForPhone === true;
	for (const [position, archive] of archives.entries()) {
		const capturedHop = capturedArchiveHop(archive);
		// Every page but the captured one is a step of the case with its own evidence
		// package; a revisit's first page is a step too.
		if (position > 0 || params.revisit) await ArtifactsEntity.saveWebsiteArtifacts({ submissionId, archive, evidence: await websiteEvidence(submissionId, url, archive, dependencies, params.route) });
		const site = websiteSite(capturedHop.url);
		const known = pageVerdicts.get(site);
		if (known && isReportable(known.classification) && !isNavigationLure(known.classification) && (hasScreenshotAt(known.position) || !archive.screenshotPng?.byteLength)) continue;
		// Never let a later blank/DOM-wiped snapshot of the same site overwrite a captured page with content.
		if (known && hasCapturedContent(archives[known.position]!) && !hasCapturedContent(archive)) continue;
		// When the walk was blocked by a bot/CAPTCHA challenge and only a vendor challenge screen was captured,
		// skip classifying vendor challenge boilerplate with web_search and mark insufficient_evidence directly.
		if (recording.agent.report?.blockedByChallenge === true && archives.length === 1 && isCapturedChallengePage(archive)) {
			judge(site, { position, capturedHop, classification: { finding: "insufficient_evidence" } });
			continue;
		}
		const snapshotKey = snapshotCacheKey(capturedHop, archive);
		const cached = seenSnapshots.get(snapshotKey);
		if (cached) {
			if (walkInteracted) cached.staticLanding = false;
			asksForPhone ||= cached.mobileHandoff;
			judge(site, { position, capturedHop, classification: cached.classification, snapshotKey });
			continue;
		}
		await emitStep(submissionId, "classification", Math.min(70, 50 + position * 4));
		const classified = await classifyCapturedPage(submissionId, capturedHop, archive, dependencies, params.instructions?.analysis);
		seenSnapshots.set(snapshotKey, { ...classified, staticLanding });
		asksForPhone ||= classified.mobileHandoff;
		judge(site, { position, capturedHop, classification: classified.classification, snapshotKey });
	}
	// A navigation lure is phishing only when the walk saw the data it links to collected.
	const verdicts = provenLures(pageVerdicts, archives);

	// What a site sent to a host of the brand its verdict names went to the brand, not to a data drop of the kit.
	const brandOwned = new Map<string, BrandOwnership>();
	for (const { capturedHop, classification } of verdicts.values()) {
		const sent = pages.flatMap((page) => (isSameWebsite(page.archive.url, capturedHop.url) ? page.dataSent : []));
		for (const [host, ownership] of await brandOwnedEndpoints(classification, capturedHop.url, sent, dependencies.brandAffiliation ?? checkBrandAffiliation)) {
			if (!brandOwned.has(host)) brandOwned.set(host, ownership);
		}
	}
	const base = { canaries, record: { ...record, dataSent: record.dataSent.map((sent) => withBrandOwnership(sent, brandOwned)) } };
	// Whose traffic each page's is: a reportable site's pages are its own; a page of a site found to be the brand's sends
	// nothing of a kit's; any other page (a step not found reportable on its own) is a step of the reportable site shown
	// before it, else of the first, so a kit's later step still has its drops reported. A later site's traffic is never
	// an earlier one's: SpinPanda's own mirror's API and its Customer.io were reported as the drops of the fake warning
	// that forwarded to it (case 387303817848295536).
	const reportableSites = [...verdicts].filter(([, { classification }]) => isReportable(classification)).sort(([, a], [, b]) => a.position - b.position).map(([site]) => site);
	let shownSite: string | undefined;
	const pageOwners = pages.map((page) => {
		const site = websiteSite(page.archive.url);
		const classification = verdicts.get(site)?.classification;
		if (classification && isReportable(classification)) return (shownSite = site);
		return classification?.brandOwnSite ? undefined : shownSite ?? reportableSites[0];
	});
	const siteTraffic = (site: string): Pick<WebsiteChainSite, "dataDrops" | "backends" | "requests"> => {
		const owned = pages.filter((_, index) => pageOwners[index] === site);
		const backends = new Map<string, ExfiltrationBackend>();
		// Each page's drops are what it sent off its own host.
		for (const page of owned) {
			for (const backend of discoverExfiltrationBackends({ requests: page.requests, canaries, pageUrl: page.archive.url })) {
				if (!backends.has(backend.key) && !brandOwned.has(backend.hostname.toLowerCase())) backends.set(backend.key, backend);
			}
		}
		return {
			dataDrops: owned.flatMap((page) => page.dataSent.filter((sent) => !sent.sameSite).map((sent) => withBrandOwnership(sent, brandOwned))),
			backends: [...backends.values()],
			requests: owned.flatMap((page) => page.requests),
		};
	};

	const chain = archives.at(-1)!.navigationHops;
	// A site this visit did not reach again keeps the earlier visit's verdict;
	// a non-reportable 4xx/5xx error on a revisit never overwrites an earlier 2xx/3xx HTML verdict either.
	const siteVerdicts = new Map<string, SiteVerdict>(params.revisit?.verdicts ?? []);
	for (const [site, { capturedHop, classification }] of verdicts) {
		const prior = siteVerdicts.get(site);
		const priorHop = prior ? params.revisit?.hops.find((hop) => hop.index === prior.judgedHopIndex) : undefined;
		if (prior && priorHop && isDegradedErrorRevisit(priorHop, capturedHop, classification)) {
			continue;
		}
		siteVerdicts.set(site, { judgedHopIndex: capturedHop.index, classification });
	}
	const assessments = chainSiteAssessments(chain, siteVerdicts);
	// A revisit goes on from the chain's last hop, past any blank snapshot after the judged page: no hop of this walk stays the captured one.
	const again = (reopened: string, revisit: WebsiteRevisit): Revisit => ({ hops: chain, from: { ...chain.at(-1)!, url: reopened }, revisit, pages: shownPages, verdicts: siteVerdicts });
	const reportable = reportableSites.map((site): WebsiteChainSite => {
		const { position, capturedHop, classification } = verdicts.get(site)!;
		return { archive: archives[position]!, capturedHop, classification, ...siteTraffic(site) };
	});
	const judged = { ...base, chain, assessments, reportable, pages: shownPages, requests: recording.requests };
	if (reportable.length) {
		const [headline] = reportable;
		return { ...judged, archive: headline!.archive, capturedHop: headline!.capturedHop, classification: headline!.classification };
	}

	// Nothing reportable: keep the last real web page with content so a trailing
	// DOM-wiped snapshot or non-HTML/error response does not replace it.
	const archive = archives.findLast((candidate) => hasCapturedContent(candidate) && isHtmlSuccessHop(capturedArchiveHop(candidate)))
		?? archives.findLast((candidate) => hasCapturedContent(candidate) && isWebPage(capturedArchiveHop(candidate).contentType))
		?? archives.findLast(hasCapturedContent)
		?? archives.at(-1)!;
	const capturedHop = capturedArchiveHop(archive);
	const { classification } = verdicts.get(websiteSite(capturedHop.url))!;
	// A destination that answered empty and sent the visit back turned this network away:
	// the whole flow is walked again through the others, the gate passed again in each.
	// Every walk again starts where this one did, as this one's browser and device, its first page and live view its own.
	const walkAgain = (next: Partial<WalkParams>): WalkParams => ({ ...params, stored: undefined, reuseStoredCapture: undefined, storedVisit: undefined, onInitialPage: undefined, onCompletedSinglePageWalk: undefined, control: undefined, start: first.url, device: first.device, seenSnapshots, ...next });
	// Reconciles any revisit walk (explicit phone/macOS/desktop/challenge handoff or generic device fallback)
	// against this walk so a degraded 4xx/5xx revisit (e.g. `403 application/json` or intermediate `404`)
	// never overwrites an earlier `200..399 text/html` capture or verdict.
	const reconcileRevisit = (later: WebsiteVisitResult): WebsiteVisitResult => {
		if (later.reportable.length) return later;
		const preserveEarlier = isDegradedErrorRevisit(capturedHop, later.capturedHop, later.classification)
			|| (pages.length > 1 && later.skippedUnchangedRevisit === true);
		if (!preserveEarlier) {
			return {
				...later,
				...(walk.skippedUnchangedRevisit && later.skippedUnchangedRevisit ? { skippedUnchangedRevisit: true as const } : {}),
			};
		}
		return {
			...judged,
			chain: later.chain,
			assessments: later.assessments,
			pages: later.pages,
			archive,
			capturedHop,
			classification,
			...(later.inconclusive ? { inconclusive: later.inconclusive } : {}),
		};
	};
	const cloak = cloakedDestination(visitNavigation(pages), url);
	if (cloak) {
		const answered = [...(params.cloaked?.answered ?? []), walk.egress ?? params.egress ?? WEBSITE_CAPTURE_EGRESS[0]!];
		const notTried = [...(params.cloaked?.notTried ?? [])];
		const startedAt = params.cloaked?.startedAt ?? walk.startedAt;
		// Every network the visit would try, in its order.
		for (const egress of (params.networks ?? WEBSITE_CAPTURE_EGRESS).filter((candidate) => !answered.includes(candidate) && !notTried.some(({ network }) => network === FABRIC_EGRESS_LABEL[candidate]))) {
			const network = FABRIC_EGRESS_LABEL[egress];
			if (Date.now() - startedAt >= (dependencies.cloakedFlowBudgetMs ?? VISIT_BUDGET_MS)) {
				notTried.push({ network, reason: "the time budget for walking the flow again was used up" });
				continue;
			}
			await emitStep(submissionId, "revisit_cloaked_destination", 72);
			const next = walkAgain({ egress, cloaked: { answered, notTried, startedAt }, revisit: again(first.url, { reason: "destination_cloaked", route: network, site: cloak.site }) });
			const retried = await tryWalkLive(next, `Walking ${first.url} again from the ${network}`, (reason) => notTried.push({ network, reason }));
			if (retried) return reconcileRevisit(await judgeWalk(next, retried));
		}
		const cloakedRecord: WebsiteCloakedDestination = { host: cloak.host, site: cloak.site, answered: answered.map((egress) => FABRIC_EGRESS_LABEL[egress]), notTried };
		return { ...judged, archive, capturedHop, classification, cloakedDestination: cloakedRecord };
	}
	const currentProfile = presentedProfile(params.browser, walkDevice(params));
	const triedDevices = new Set<WebsiteDevice>(params.triedDevices ?? []);
	if (currentProfile === "desktop" || currentProfile === "macos" || currentProfile === "iphone") triedDevices.add(currentProfile);
	// A site that turns desktops away shows the phone something else.
	if (asksForPhone && !triedDevices.has("iphone")) {
		await emitStep(submissionId, "revisit_as_phone", 72);
		const next = walkAgain({
			device: "iphone",
			keepsDevice: true,
			triedDevices: [...triedDevices, "iphone"],
			revisit: again(capturedHop.url, { reason: "phone", device: "iphone" }),
		});
		return reconcileRevisit(await judgeWalk(next, (await walkLive(next))!));
	}
	// A site that explicitly turns non-macOS visitors away ("made for Mac", "requires macOS") may serve its payload to macOS.
	if (recording.agent.report?.asksForMac === true && !triedDevices.has("macos")) {
		await emitStep(submissionId, "revisit_as_macos", 72);
		const start = walkStart(params);
		const next = walkAgain({
			start,
			device: "macos",
			keepsDevice: true,
			triedDevices: [...triedDevices, "macos"],
			revisit: again(start, { reason: "macos", device: "macos" }),
		});
		const retried = await tryWalkLive(next, `Walking ${start} again as ${WEBSITE_DEVICE_LABEL.macos}`);
		if (retried) return reconcileRevisit(await judgeWalk(next, retried));
	}
	// A site that turns non-Windows or mobile visitors away ("only on desktop computers") may serve its payload to Windows (or macOS if opened from mobile); iPhone is pruned.
	if (recording.agent.report?.asksForDesktop === true && !triedDevices.has("desktop")) {
		await emitStep(submissionId, "revisit_as_desktop", 72);
		const start = walkStart(params);
		const next = walkAgain({
			start,
			device: "desktop",
			...(currentProfile === "iphone" || currentProfile === "other_mobile" ? {} : { keepsDevice: true }),
			triedDevices: [...new Set<WebsiteDevice>([...triedDevices, "desktop", "iphone"])],
			revisit: again(start, { reason: "desktop", device: "desktop" }),
		});
		const retried = await tryWalkLive(next, `Walking ${start} again as ${WEBSITE_DEVICE_LABEL.desktop}`);
		if (retried) return reconcileRevisit(await judgeWalk(next, retried));
	}
	// A challenge that would not clear for this network may let the residential exit through.
	// A visit that already came from there was decoyed or turned away everywhere else.
	const challenge = recording.agent.report?.blockedByChallenge;
	let unreached: string | undefined;
	if (challenge && !params.challengeRetried && walk.egress !== CHALLENGE_EGRESS && (params.networks ?? WEBSITE_CAPTURE_EGRESS).includes(CHALLENGE_EGRESS)) {
		await emitStep(submissionId, "revisit_from_other_exit", 72);
		// The page reopened is the one the visit started at, which the blocked page was reached from.
		const next = walkAgain({ challengeRetried: true, egress: CHALLENGE_EGRESS, revisit: again(first.url, { reason: "challenge", route: FABRIC_EGRESS_LABEL[CHALLENGE_EGRESS] }) });
		// The other network failing, whatever the reason, leaves the blocked visit's result.
		const retried = await tryWalkLive(next, `Revisiting ${first.url} from the ${FABRIC_EGRESS_LABEL[CHALLENGE_EGRESS]}`, (reason) => { unreached = reason; });
		if (retried) return reconcileRevisit(await judgeWalk(next, retried));
	}
	// A visit that did not get past the site's challenge or ended on a failed navigation saw nothing of the site behind it,
	// and one whose file never arrived did not see what the site hands out.
	const inconclusive = recording.agent.outcome !== "completed" ? recording.agent.failure ?? "The visiting agent did not finish the site's flow."
		: recording.agent.endedOnError ? recording.agent.endedOnError
		: challenge ? challengeInconclusive(recording.agent.report!.stoppedReason, { retried: params.challengeRetried === true, unreached })
		: unreadDownload(recording);
	// A walk that finished the flow and was shown nothing reportable, on the site or off to another one, may have been
	// cloaked by OS or device: walk again from the start as each uncovered canonical profile (Windows desktop, macOS desktop, then iPhone)
	// until one finds something reportable or none remain. A failing profile is skipped; if none open, the earlier result stands.
	// A chain through an affiliate tracking link is judged as one funnel, and its link is sampled again as other
	// browsers, Windows and iPhone among them: walking it again here would double the funnel it is judged as.
	// A later profile that the site of this walk's page sent elsewhere was shown the cloaker's decoy (often the
	// imitated brand's own site): unless a later walk found something reportable, this walk's page stays the
	// case's, every walk's chain kept, and the case says the site cloaks instead of judging the decoy.
	// Only short-circuit bare 404/410 pages on the initial walk so an intermediate macOS 404 never skips iPhone.
	const plainNotFound = !params.revisit && archives.length === 1 && isPlainNotFoundPage(archive, capturedHop, chain, walkStart(params));
	if (!inconclusive && !plainNotFound && !params.keepsDevice && !extractFunnel({ hops: chain, pages: shownPages }).trackingHops.length) {
		const start = walkStart(params);
		for (const candidate of CLOAKING_FALLBACK_DEVICES) {
			if (triedDevices.has(candidate)) continue;
			triedDevices.add(candidate);
			await emitStep(submissionId, "revisit_device_cloaking", 72);
			const next = walkAgain({
				start,
				device: candidate,
				triedDevices: [...triedDevices],
				revisit: again(start, { reason: "device_cloaked", device: candidate, shown: capturedHop.url }),
			});
			const retried = await tryWalkLive(next, `Walking ${start} again as ${WEBSITE_DEVICE_LABEL[candidate]}`);
			if (!retried) continue;
			const later = await judgeWalk(next, retried);
			const turnedAway = later.reportable.length ? [] : turnedAwayWalks(later.chain, chain.at(-1)!.index, websiteSite(capturedHop.url));
			if (turnedAway.length) {
				return {
					...judged,
					chain: later.chain,
					assessments: later.assessments,
					pages: later.pages,
					archive,
					capturedHop,
					classification,
					deviceCloaking: deviceCloaking(capturedHop.url, presentedBrowserLabel(params.browser, walkDevice(params)), turnedAway),
				};
			}
			return reconcileRevisit(later);
		}
	}
	// Judged last: a device the site does not refuse may still have been shown its page.
	const unseen = inconclusive ?? endedOnRefusal(archives);
	return {
		...judged,
		archive,
		capturedHop,
		classification,
		...(unseen ? { inconclusive: unseen } : {}),
		...(walk.skippedUnchangedRevisit ? { skippedUnchangedRevisit: true as const } : {}),
	};
}

/** The recording of a reused stored archive or unchanged revisit where the visiting agent was intentionally skipped. */
const completedWithoutWalk: SiteVisitRecording<WebsiteCapture> = {
	startedAt: new Date(0),
	steps: [],
	requests: [],
	downloads: [],
	downloadFailures: [],
	clipboardWrites: [],
	agent: { outcome: "completed", actions: [] },
};

/** The recording of a visit whose live page was not walked: every network tried was shown a decoy. */
const notWalked: SiteVisitRecording<WebsiteCapture> = {
	startedAt: new Date(0),
	steps: [],
	requests: [],
	downloads: [],
	downloadFailures: [],
	clipboardWrites: [],
	agent: { outcome: "failed", failure: "Every network the visit tried was shown a decoy; the visiting agent did not walk it.", actions: [] },
};

/** The document's own title, as a visitor reads it in the tab. */
export function pageTitle(html: Buffer): string | undefined {
	const raw = html.toString("utf-8").match(/<title[^>]*>([^<]{1,200})<\/title>/i)?.[1];
	return raw ? unescapeHtml(raw).replace(/\s+/g, " ").trim() || undefined : undefined;
}
