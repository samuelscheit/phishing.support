import type { Browser, Page, Protocol } from "rebrowser-puppeteer-core";

import type { ClipboardRecorder, ClipboardWrite } from "../browser/clipboard";
import { sendBeforeRun } from "../browser/cdp";
import { shownFrames } from "../browser/shown_frames";
import type { TaskSteering } from "../browser/task/agent";
import { matchedCanaries } from "../exfiltration/analysis";
import { VisitorTabs, type TabSetup, type VisitorTab } from "../browser/visitor_tabs";
import { isOwnServiceUrl, ownServiceBlockedUrlPatterns } from "../network/service_identity";
import { errorText } from "../util/error_text";
import { ExfiltrationNetworkRecorder } from "../exfiltration/recorder";
import type { CapturedNetworkRequest, ExfiltrationCanaries } from "../exfiltration/types";
import { interceptDownloads, type DownloadedFile, type DownloadInterceptor, type FailedDownload } from "../website/visit/download";
import { revealSyntheticSecret, type VisitAgent, type VisitAgentAction, type VisitAgentState } from "./agent";
import { buildSiteVisitTask, syntheticVisitValues, visitAgentReport, VISIT_BUDGET_MS, type VisitAgentReport } from "./visit_task";
import { documentSite, tabDocument, unvisitableDocument, type TabDocument } from "./tab_document";
import { sleep } from "../util/sleep";
import { abortable } from "../util/abort";
import { raceTimeout } from "../util/async";
import { pausableTimeout } from "../util/pausable_timeout";
import type { VisitControl, VisitControlEvent } from "./control";
import { isDocumentReplacedError } from "../website/archive/errors";

/**
 * One visit of a reported site, the way its victim goes through it: the
 * recording starts on the visitor's tab before the site loads, the page is
 * loaded and captured, then an agent may walk the site in that same browser
 * and tab, entering only synthetic values, while the recording keeps what
 * the evidence needs: each page it reaches, every request (where the
 * synthetic values go), every file it downloads, and everything its pages
 * put on the clipboard, from the first request of the first load on. The
 * agent follows the site into every tab it opens, and so does the
 * recording. The agent only moves; what it reports about itself is never
 * evidence.
 */

/** Pages recorded per visit beyond the first; a site that changes forever cannot hold it open. */
const MAX_STEPS = 12;
/** The same once a person took the browser over: they go further, and record pages on purpose. */
const MAX_STEPS_WITH_PERSON = 24;
const POLL_MS = 1_000;
/** A page change is recorded once the page has stayed the same this long. */
const STEP_QUIET_MS = 2_000;
/** How long the final step waits for a tab the walk opened last to have its page. */
const FINAL_TAB_WAIT_MS = 5_000;
/** How long a file the agent started may take to be announced after the walk; a server over Tor answers in seconds. */
const DOWNLOAD_START_MS = 30_000;
/** Snapshots in a row whose document a navigation replaced before the walk gives up: a page that never holds still is broken. */
const MAX_REPLACED_SNAPSHOTS = 3;

/**
 * What a visit tells its viewers while it runs: each recorded page, every
 * action (the agent's or a person's), downloads, and who drives. The screen
 * itself goes to viewers through the control's `LiveScreen`, never through
 * the event history.
 */
export type SiteVisitLiveEvent =
	| { type: "browser.step"; index: number; url: string; title: string }
	| { type: "browser.action"; kind: string; text: string; actor: "agent" | "human" }
	| { type: "browser.download"; fileName: string; url: string }
	| VisitControlEvent;

type SiteVisitAgentOutcome = {
	/** `completed`: the agent finished; `failed`: it failed or could not start; `timed_out`: the visit's budget ended it. */
	outcome: "completed" | "failed" | "timed_out";
	report?: VisitAgentReport;
	failure?: string;
	/** The walk's final navigation ended on an unvisitable document (e.g. Chromium's `chrome-error://` error page), which was not snapshotted. */
	endedOnError?: string;
	/** The page had left the site before the walk: the walk loaded this address again and started there. */
	reloadedFrom?: string;
	actions: VisitAgentAction[];
};

export type SiteVisitRecording<Step> = {
	/** When the agent began; the captured page was shown from its load until the first step. */
	startedAt: Date;
	/** Each page the visit reached after the captured one, in order. */
	steps: Array<{ step: Step; observedAt: Date }>;
	requests: CapturedNetworkRequest[];
	downloads: DownloadedFile[];
	downloadFailures: FailedDownload[];
	/** What the pages put on the clipboard, since the site first loaded. */
	clipboardWrites: ClipboardWrite[];
	agent: SiteVisitAgentOutcome;
};

export type SiteRecordingParams = {
	browser: Browser;
	/** The visitor's tab, before it loads the site. */
	page: Page;
	/**
	 * The identity the tab presents. Chromium resets a document's
	 * navigator.platform when a session without it attaches, so every
	 * session the recording holds on the tab presents it too.
	 */
	userAgentOverride: Protocol.Emulation.SetUserAgentOverrideRequest;
	/** Prepares each tab the site opens before it runs, on top of the recording's own. */
	tabSetup?: TabSetup;
	/** Records the visitor's tab's clipboard writes; the recording adds each tab the site opens. */
	clipboard: ClipboardRecorder;
};

export type SiteWalkParams<Step> = {
	/** Where the agent attaches to the same browser. */
	agentAddress: string;
	/**
	 * The last page the site served the visitor's tab (a 2xx answer to a GET:
	 * loading it again repeats no form submission). When the tab's page left
	 * the site for a document the agent cannot act on (an opaque `blob:` or
	 * `about:blank` document, Chromium's error page), the walk loads it again
	 * and starts there; undefined, the walk ends there.
	 */
	siteUrl?: string;
	canaries: ExfiltrationCanaries;
	agent: VisitAgent;
	/** Extra instructions for the visiting agent, on top of the walk itself. */
	instructions?: string;
	/** Record the tab's page as it stands as the visit's next step. */
	snapshot: (tab: VisitorTab) => Promise<Step>;
	live?: (event: SiteVisitLiveEvent) => void;
	/** Lets people watching the visit drive it; without one, only the agent does. */
	control?: VisitControl;
	/** The tab emulates a touch screen (a phone capture): a person's pointer is a finger. */
	touch?: boolean;
	budgetMs?: number;
	signal?: AbortSignal;
	/** Test seam for the waits between polls. */
	pollMs?: number;
	stepQuietMs?: number;
	/** Test seam for how long a file the agent started may take to be announced. */
	downloadStartMs?: number;
};

/** How long loading the site again may take when the tab's page left it before the walk. */
const SITE_RELOAD_TIMEOUT_MS = 30_000;

/**
 * The tab's document the agent starts on, or why it cannot start. A page that
 * left the site for a document the agent cannot act on is loaded again from
 * `siteUrl`, the last page the site served the tab; it must land on a
 * document of that same site. Never throws; a stop ends the reload at once.
 */
async function walkStart(page: Page, siteUrl: string | undefined, signal: AbortSignal): Promise<{ start: TabDocument; reloadedFrom?: string } | { failure: string }> {
	const shown = await tabDocument(page);
	const refused = unvisitableDocument(shown);
	if (!refused) return { start: shown };
	const left = `The page replaced itself with ${refused}; the agent cannot act on it`;
	if (!siteUrl || signal.aborted) return { failure: `${left}.` };
	// Puppeteer's navigation does not end on the signal: a stop cancels the load in the tab itself, or a page
	// that never answers would hold the end of the walk (its last step is read from that tab).
	const stop = () => void stopLoading(page);
	signal.addEventListener("abort", stop, { once: true });
	const reload = await abortable(page.goto(siteUrl, { waitUntil: "domcontentloaded", timeout: SITE_RELOAD_TIMEOUT_MS }), signal)
		.then(() => undefined, (error: unknown) => errorText(error).slice(0, 200))
		.finally(() => signal.removeEventListener("abort", stop));
	if (signal.aborted) return { failure: `${left}.` };
	const reloaded = await tabDocument(page);
	const stillRefused = unvisitableDocument(reloaded);
	if (stillRefused) return { failure: `${left}; loading ${siteUrl} again ended on ${stillRefused}${reload ? `: ${reload}` : ""}.` };
	if (documentSite(reloaded) !== new URL(siteUrl).origin) return { failure: `${left}; loading ${siteUrl} again led to ${reloaded.url}, another site.` };
	return { start: reloaded, reloadedFrom: siteUrl };
}

/** Cancel the tab's pending navigation; a tab already gone has none. */
async function stopLoading(page: Page): Promise<void> {
	const cdp = await page.target().createCDPSession().catch(() => undefined);
	await cdp?.send("Page.stopLoading").catch(() => undefined);
	await cdp?.detach().catch(() => undefined);
}

/** The tab's address and title, what all its frames show (`text`), and what is typed into their fields (`fields`). */
type PageState = { url: string; title: string; text: string; fields: string };

/** How long reading the tab's top-level address and title may take before treating the page as mid-navigation/unresponsive (avoids Puppeteer's 180s protocolTimeout stalling every poll and checkpoint, case 388229749664649287). */
const PAGE_STATE_TIMEOUT_MS = 2_000;

/**
 * The tab's page as a fingerprint, to tell one step from the next: its
 * address and the text of every frame, so a site that lives in frames
 * (a wrapper of an Apps Script app) changes steps as its frames do. Digits
 * do not count: a page's clock or countdown is not a new page.
 */
async function pageState(page: Page): Promise<PageState | undefined> {
	const top = await raceTimeout(
		page.evaluate(() => ({ url: location.href, title: document.title })),
		PAGE_STATE_TIMEOUT_MS,
		() => new Error("reading page state timed out"),
	).catch(() => undefined);
	if (!top) return undefined;
	const frames = await shownFrames(page);
	return { ...top, text: frames.map((frame) => frame.text).join("\n").replace(/\d/g, "0"), fields: JSON.stringify(frames.map((frame) => frame.fields)) };
}

/** Whether two states show the same page, whatever is typed into its fields. */
function showsSame(state: PageState, other: PageState | undefined): boolean {
	return state.url === other?.url && state.text === other.text;
}

/**
 * When the walk looks at the page: `poll` records a page that changed and
 * then stayed the same for the quiet period; `turn`, before each of the
 * agent's turns, records the page it is about to act on at once, and holds
 * it when only its fields changed (see `walkSite`); `force` records any
 * change at once.
 */
type StepTrigger = "poll" | "turn" | "force";

/** A visit's recording, running from before the site loads: the visitor's tabs, and the walk it may take. */
export type SiteRecording = {
	/** The visitor's tabs; the first is the tab the site loads in. */
	tabs: VisitorTabs;
	/** Walk the site with the agent from the tab's page; once per recording. */
	walk<Step>(params: SiteWalkParams<Step>): Promise<SiteVisitRecording<Step>>;
	/** Stop recording; every tab keeps running. Idempotent. */
	stop(): Promise<void>;
};

/**
 * Start recording a visit on the visitor's tab before it loads the site:
 * every request of every tab (where the synthetic values go), every file
 * any tab downloads (a drive-by download of the first load included), and
 * what each tab the site opens puts on the clipboard.
 */
export async function startSiteRecording(params: SiteRecordingParams): Promise<SiteRecording> {
	const { browser, page, clipboard } = params;
	const network = new ExfiltrationNetworkRecorder();
	let tabs: VisitorTabs | undefined;
	// A tab the site opened only to deliver a file is closed once it did, as Chrome closes it.
	const downloads: DownloadInterceptor<VisitorTab> = interceptDownloads<VisitorTab>(params.userAgentOverride.userAgent, (tab, showedPage) => {
		if (tab.opener && !showedPage) void tabs?.close(tab);
	});
	let stopping: Promise<void> | undefined;
	const stop = () => stopping ??= (async () => {
		await network.stop().catch(() => undefined);
		for (const tab of tabs?.tabs() ?? []) await tab.session.send("Fetch.disable").catch(() => undefined);
		await tabs?.stop();
	})();
	const blockOwnService: TabSetup = async (tab) => {
		const urls = ownServiceBlockedUrlPatterns();
		if (!tab.opener) {
			await tab.session.send("Network.enable").catch(() => undefined);
			await tab.session.send("Network.setBlockedURLs", { urls }).catch(() => undefined);
			return;
		}
		sendBeforeRun(tab.session, "Network.setBlockedURLs", { urls });
	};
	try {
		await network.start(browser, { userAgentOverride: params.userAgentOverride });
		tabs = await VisitorTabs.start(browser, page, [
			// Never let a visited site redirect, frame, open a tab, or submit a request to Phishing Support itself.
			blockOwnService,
			// The visitor's tab's own session keeps its identity; a tab the site opens is given it by `tabSetup`.
			(tab) => (tab.opener ? undefined : tab.session.send("Emulation.setUserAgentOverride", params.userAgentOverride)),
			// Every file any tab downloads.
			(tab) => downloads.attach(tab),
			...(params.tabSetup ? [params.tabSetup] : []),
			// What every tab the site opens puts on the clipboard; it is held until then.
			(tab) => (tab.opener ? clipboard.attach(tab.session, { held: true }) : undefined),
		]);
	} catch (error) {
		await stop();
		throw error;
	}
	const visitorTabs = tabs;
	let walked = false;
	return {
		tabs: visitorTabs,
		walk: async <Step>(walk: SiteWalkParams<Step>) => {
			if (walked) throw new Error("The visit was walked already.");
			if (stopping) throw new Error("The visit's recording has stopped.");
			walked = true;
			return walkSite({ ...walk, page, tabs: visitorTabs, network, downloads, clipboard });
		},
		stop,
	};
}

/**
 * Walk the site with the agent and record it. The visit never throws for
 * what the agent does: a failed or late agent ends the walk, and what was
 * recorded up to then is returned with the outcome. A broken browser throws.
 */
async function walkSite<Step>(params: SiteWalkParams<Step> & { page: Page; tabs: VisitorTabs; network: ExfiltrationNetworkRecorder; downloads: DownloadInterceptor<VisitorTab>; clipboard: ClipboardRecorder }): Promise<SiteVisitRecording<Step>> {
	const { page, agent, control, network, downloads, tabs: visitorTabs, live = () => undefined } = params;
	const pollMs = params.pollMs ?? POLL_MS;
	const quietMs = params.stepQuietMs ?? STEP_QUIET_MS;
	// The visit's clock stops while a person drives; their own turns are limited by the control.
	const clock = pausableTimeout(params.budgetMs ?? VISIT_BUDGET_MS);
	const budget = clock.signal;
	const walkAbort = new AbortController();
	const stopped = AbortSignal.any([budget, walkAbort.signal, ...(params.signal ? [params.signal] : [])]);

	const startedAt = new Date();
	const steps: SiteVisitRecording<Step>["steps"] = [];
	const actions: VisitAgentAction[] = [];
	const agentOutcome: SiteVisitAgentOutcome = { outcome: "failed", actions };
	const stoppedReason = () => budget.aborted ? `The visit's ${Math.round((params.budgetMs ?? VISIT_BUDGET_MS) / 60_000)}-minute budget ended the walk.` : "The visit was canceled.";
	let walk: Promise<VisitAgentState> | undefined;
	try {
		let recorded = await pageState(page);
		// Where the agent starts, before anyone may drive: a reload must not race a person's input.
		const start = await walkStart(page, params.siteUrl, stopped);
		let pending: { state: PageState; since: number } | undefined;
		/**
		 * The page as the agent was about to act on it with values typed into
		 * its fields: the filled form before its submit. It becomes a step once
		 * a request carries synthetic values off while it is the newest page
		 * (the submit sent them, and the request belongs to the page that sent
		 * it); any other step drops it, and the agent's next turn replaces it.
		 */
		let held: { step: Step; observedAt: Date; state: PageState } | undefined;
		let announcedDownloads = 0;
		const maxSteps = () => (control?.tookOver ? MAX_STEPS_WITH_PERSON : MAX_STEPS);
		const addStep = (step: Step, observedAt: Date, state: PageState) => {
			recorded = state;
			held = undefined;
			steps.push({ step, observedAt });
			live({ type: "browser.step", index: steps.length, url: state.url, title: state.title });
		};
		const sentSyntheticSince = (since: Date) => network.snapshot().some((request) => Date.parse(request.timestamp) >= since.getTime() && matchedCanaries(request, params.canaries).length > 0);
		let replacedSnapshots = 0;
		/** Whether a navigation replaced the document of the last snapshot taken. */
		let lastSnapshotReplaced = false;
		/**
		 * The tab's snapshot, or undefined when a navigation committed under it
		 * (the agent's click, the page's own redirect or reload): the page it
		 * went to is recorded once it shows.
		 */
		const snapshotOf = async (tab: VisitorTab): Promise<Step | undefined> => {
			try {
				const step = await params.snapshot(tab);
				replacedSnapshots = 0;
				lastSnapshotReplaced = false;
				return step;
			} catch (error) {
				if (!isDocumentReplacedError(error) || ++replacedSnapshots > MAX_REPLACED_SNAPSHOTS) throw error;
				lastSnapshotReplaced = true;
				console.warn(`A navigation replaced the page under its snapshot (${errorText(error)}); recording the page it went to.`);
				return undefined;
			}
		};
		/** Record the visitor's tab when its page changed (see `StepTrigger`); whether it recorded a step. */
		const recordChangedStep = async (trigger: StepTrigger): Promise<boolean> => {
			lastSnapshotReplaced = false;
			// A walk that ended (a broken snapshot threw) records nothing more.
			if (walkAbort.signal.aborted) return false;
			if (held && steps.length < maxSteps() && sentSyntheticSince(held.observedAt)) addStep(held.step, held.observedAt, held.state);
			if (steps.length >= maxSteps()) return false;
			const tab = visitorTabs.active();
			const state = tab.page ? await pageState(tab.page) : undefined;
			if (!state || !tab.page) return false;
			if (isOwnServiceUrl(state.url)) {
				walkAbort.abort();
				return false;
			}
			// Never snapshot Chromium's own error page (chrome-error://) or an opaque document as a
			// visited step: recording chrome-error:// as archiveUrl poisons retries and replaces the
			// last real page with a browser error (production case 386571237746282512).
			const doc = await tabDocument(tab.page);
			const refused = unvisitableDocument(doc);
			if (refused) {
				if (isOwnServiceUrl(doc.url) || isOwnServiceUrl(doc.origin)) {
					walkAbort.abort();
				} else if (trigger === "force" && agentOutcome.outcome === "completed") {
					agentOutcome.endedOnError = `The final navigation ended on ${refused}.`;
				}
				pending = undefined;
				return false;
			}
			if (showsSame(state, recorded)) {
				pending = undefined;
				// Values typed into the page the agent acts on next, unlike the page held before.
				if (trigger === "turn" && state.fields !== (held?.state ?? recorded)?.fields) {
					const step = await snapshotOf(tab);
					if (step) held = { step, observedAt: new Date(), state };
				}
				return false;
			}
			if (trigger === "poll") {
				if (!pending || !showsSame(state, pending.state)) {
					pending = { state, since: Date.now() };
					return false;
				}
				if (Date.now() - pending.since < quietMs) return false;
			}
			pending = undefined;
			const step = await snapshotOf(tab);
			// Only a page whose snapshot was taken counts as recorded: one a navigation replaced is tried again.
			if (!step) return false;
			addStep(step, new Date(), state);
			return true;
		};
		// The poll, the agent's turns and a person's "record this page" never snapshot at the same time.
		let recording: Promise<boolean> = Promise.resolve(false);
		const recordStep = (trigger: StepTrigger) => (recording = recording.catch(() => false).then(() => recordChangedStep(trigger)));
		// Before each of its turns, the agent acts on the page as it stands: that page is a step, also when the address
		// never changes (a dialog opened in a frame, an error a fetch submit showed). A person's steering comes first.
		/** A snapshot that failed before one of the agent's turns: the poll ends the walk with it, as with its own. */
		let turnFailure: unknown;
		const steering: TaskSteering = {
			checkpoint: async (signal) => {
				const resumed = control ? await control.steering.checkpoint(signal) : { notes: [] };
				await abortable(recordStep("turn"), signal).catch((error: unknown) => {
					if (!signal.aborted) turnFailure ??= error;
				});
				return resumed;
			},
			turn: () => control?.steering.turn() ?? new AbortController().signal,
		};
		const publishAction = (action: VisitAgentAction) => {
			if (!actions.includes(action)) actions.push(action);
			live({ type: "browser.action", kind: action.kind, text: action.text, actor: action.actor });
		};
		control?.attach({
			tabs: visitorTabs,
			touch: params.touch ?? false,
			values: syntheticVisitValues(params.canaries),
			recordStep: () => recordStep("force"),
			onAction: publishAction,
			onDriving: (driving) => (driving ? clock.pause() : clock.resume()),
		});
		const announceDownloads = () => {
			for (const file of downloads.files().slice(announcedDownloads)) live({ type: "browser.download", fileName: file.fileName, url: file.url });
			announcedDownloads = downloads.files().length;
		};

		if (stopped.aborted) {
			agentOutcome.outcome = "timed_out";
			agentOutcome.failure = stoppedReason();
			control?.agentEnded();
		} else if ("failure" in start) {
			agentOutcome.failure = start.failure;
			control?.agentEnded();
		} else try {
			if (start.reloadedFrom) agentOutcome.reloadedFrom = start.reloadedFrom;
			const task = buildSiteVisitTask(start.start, params.canaries, undefined, params.instructions);
			walk = agent({
				task,
				cdpEndpoint: params.agentAddress,
				targetId: visitorTabs.first.targetId,
				signal: stopped,
				steering,
				onAction: (logged) => publishAction(revealSyntheticSecret(logged, params.canaries)),
			}).catch((error: unknown) => ({ state: "failed" as const, reason: errorText(error).slice(0, 300) }));
		} catch (error) {
			agentOutcome.failure = `The visiting agent could not start: ${errorText(error).slice(0, 300)}`;
			control?.agentEnded();
		}

		if (walk) {
			let ended: VisitAgentState | undefined;
			void walk.then((state) => {
				ended = state;
				control?.agentEnded();
			});
			// A person who drives when the agent finished goes on until they hand back.
			while ((!ended || control?.holding) && !stopped.aborted) {
				await Promise.race([sleep(pollMs, stopped), ...(ended ? [] : [walk])]);
				if (stopped.aborted) break;
				if (control) await abortable(control.follow(), stopped).catch(() => undefined);
				if (turnFailure) throw turnFailure;
				if (stopped.aborted) break;
				await abortable(recordStep("poll"), stopped).catch((error: unknown) => {
					if (!stopped.aborted) throw error;
				});
				announceDownloads();
			}
			// An aborted walk winds down on its own signal; wait for it so it no longer acts.
			const state = ended ?? await walk;
			if (stopped.aborted && state.state !== "completed") {
				agentOutcome.outcome = "timed_out";
				agentOutcome.failure = stoppedReason();
			} else if (state.state === "completed") {
				agentOutcome.outcome = "completed";
				const report = visitAgentReport(state.output);
				if (report) agentOutcome.report = report;
			} else {
				agentOutcome.failure = state.reason;
			}
		}
		// Nobody drives while the visit records where it ended.
		await control?.end();
		const downloadStartMs = params.downloadStartMs ?? DOWNLOAD_START_MS;
		const missingDownload = agentOutcome.report?.startedDownload === true && !await downloads.started(downloadStartMs, stopped);
		// The page the walk ended on is a step of its own, whatever the quiet period,
		// also when the walk ended right after opening a tab puppeteer has no page for yet.
		await visitorTabs.settled(FINAL_TAB_WAIT_MS);
		// A navigation that replaced the page under the final snapshot left the visitor on the page it went to: that is where the walk ended.
		while (!(await recordStep("force")) && lastSnapshotReplaced);
		await downloads.settled();
		announceDownloads();
		return {
			startedAt,
			steps,
			requests: network.snapshot(),
			downloads: downloads.files(),
			downloadFailures: [
				...downloads.failures(),
				...(missingDownload ? [{ url: visitorTabs.active().page?.url() ?? page.url(), reason: `the page's download was started, but no file arrived within ${downloadStartMs / 1_000} s` }] : []),
			],
			clipboardWrites: params.clipboard.writes(),
			agent: agentOutcome,
		};
	} finally {
		// Any throw out of the walk (such as a broken snapshot) must stop the background agent
		// before the control ends and before the budget timer is cleared.
		walkAbort.abort();
		clock.clear();
		await control?.end();
		if (walk) await Promise.race([walk.catch(() => undefined), sleep(5_000)]);
	}
}
