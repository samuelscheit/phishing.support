import { type HTTPResponse, type Page } from "rebrowser-puppeteer-core";

import { getBrowser, getBrowserPage } from "../../browser";
import { agentAddressOf } from "../../browser/browser";
import { ClipboardRecorder } from "../../browser/clipboard";
import { fabricEgressLabel, type FabricEgress } from "../../browser/fabric";
import { presentIdentityToNewTab, presentIdentityToPage } from "../../browser/page";
import { observedPuppeteerResponse, observeSessionResponses } from "../../browser/tab_traffic";
import { targetIdOf, type TabSetup, type VisitorTab } from "../../browser/visitor_tabs";
import { isOwnServiceUrl } from "../../network/service_identity";
import { raceTimeout } from "../../util/async";
import { errorText } from "../../util/error_text";
import { startSiteRecording, type SiteRecording, type SiteVisitRecording } from "../../site_visit/visit";
import { documentAddress, tabDocument } from "../../site_visit/tab_document";
import type { VisitControl } from "../../site_visit/control";
import { hiddenFrames, recordFrameTraffic, type FrameTrafficRecorder } from "../visit/hidden_frames";
import { passProviderWarning } from "../analysis/provider_warning";
import { actionResultHops, documentNavigationHops, isDocumentAnswer, isNetworkDocument, recordTab, type CapturedChain, type TabRecording } from "../visit/tab_recording";
import { interceptDocumentAnswers } from "../visit/document_bodies";
import type { WebsiteProviderWarning } from "../types";
import { BrowserInfrastructureError, isBrowserInfrastructureFailure, isDocumentReplacedError, WebsiteTargetRefusedError, WebsiteUnreachableError } from "./errors";
import { getMhtmlArchiveLocation, parseMhtmlSnapshot } from "./mhtml";
import { capturePaintedScreenshot } from "./screenshot";
import { WEBSITE_INTERSTITIAL_SETTLE_MS, settleInterstitial, turnedAway } from "./interstitial";
import { WEBSITE_RENDER_SETTLE_MS, followScriptedDocument, settleRendering } from "./settle";
import type { SiteVisitDependencies, SiteVisitOptions, SiteWalk, WebsiteArchiveResult } from "./types";
import { passVerificationGate } from "./verification";

const WEBSITE_NAVIGATION_TIMEOUT_MS = 30_000;
/** How long `Page.captureSnapshot` (MHTML) may take before failing instead of hanging for Puppeteer's 180s protocolTimeout. */
const MHTML_SNAPSHOT_TIMEOUT_MS = 20_000;
/** How long reading raw `document.documentElement.outerHTML` may take before skipping it. */
const DOCUMENT_HTML_TIMEOUT_MS = 5_000;

/** A tab of a live page: what was recorded of it, and where the step before it ended. */
type RecordedTab = {
	recording: TabRecording;
	/** Its frames' traffic, recorded once puppeteer has its page. */
	frameTraffic?: FrameTrafficRecorder;
	/** The address the tab loaded, until a document says otherwise. */
	loadedUrl?: string;
	/** Its documents before this index belong to steps already recorded. */
	stepFrom: number;
};

/** The site loaded over one route: its first page (step 0), and the open browser the visit walks on in. */
export type LivePage = {
	initial: WebsiteArchiveResult;
	/** Walk on from the first page with the visiting agent; once. */
	walk(walk: SiteWalk & { control?: VisitControl; signal?: AbortSignal }): Promise<SiteVisitRecording<WebsiteArchiveResult>>;
	/** Stop recording and release the browser; later calls do nothing. */
	close(): Promise<void>;
};

/**
 * Load the site over one route in a browser of its own and capture its first
 * page. Everything the visit records (the tab's document answers and
 * traffic, its clipboard, every request and download of every tab) starts
 * before the first request; the live view shows the tab from then on. A
 * failure is handed to `failed` while the browser is still open (the live
 * view lets go of its tab first), then the browser is closed.
 */
export async function openLivePage(options: SiteVisitOptions, egress: FabricEgress, dependencies: SiteVisitDependencies, failed: (error: unknown) => Promise<void>): Promise<LivePage> {
	const { url, control, signal } = options;
	if (isOwnServiceUrl(url)) {
		throw new WebsiteTargetRefusedError(url, "Phishing Support's own site cannot be visited.");
	}
	const torCountry = egress === "phishing" ? options.egressCountry : undefined;
	const route = fabricEgressLabel(egress, torCountry);
	let close = async () => undefined as void;
	try {
		control?.setStatus(`Starting browser via ${route}…`);
		const browser = await (dependencies.getBrowser ?? getBrowser)(egress, {
			...(signal ? { signal } : {}),
			...(torCountry ? { egressCountry: torCountry } : {}),
		}).catch((error: unknown) => {
			signal?.throwIfAborted();
			throw new BrowserInfrastructureError(`Browser service unavailable: ${errorText(error)}`, { cause: error });
		});
		let recording: SiteRecording | undefined;
		let stopAnswers: (() => Promise<void>) | undefined;
		let closing: Promise<void> | undefined;
		close = () => closing ??= (async () => {
			await stopAnswers?.().catch(() => undefined);
			await recording?.stop().catch(() => undefined);
			await browser.close();
		})();

		// Browser Fabric owns the leased profile context. Creating an
		// application-side incognito context would bypass that profile and egress
		// boundary, so visits always use the Fabric lease's default context.
		const device = options.device ?? "desktop";
		// The tab the browser already has, which the visiting agent attaches to as well: both must see the same tab.
		const context = browser.defaultBrowserContext();
		const [existing] = await context.pages();
		const { page, userAgent, identity } = await getBrowserPage(existing ?? await context.newPage(), device, options.visitor);

		// The visitor's tab's documents: the submitted page, where its script sent
		// the visitor (even from its <head>, before the navigation resolves), what
		// a clicked verification gate navigated to, and what each page action opened.
		const visitorTab: RecordedTab = { recording: recordTab(), frameTraffic: recordFrameTraffic(page), loadedUrl: url, stepFrom: 0 };
		// Every answer of the tab with when it arrived, and the body of every page, interstitials that navigate on at once included.
		// The session presents the tab's identity: a session attached later without it resets navigator.platform,
		// so everything else the visit records on the tab shares it.
		const recordingSession = await page.target().createCDPSession().catch((error: unknown) => {
			console.warn(`The visitor's tab of ${url} cannot be recorded: ${errorText(error)}`);
			return undefined;
		});
		stopAnswers = recordingSession && await interceptDocumentAnswers(recordingSession, targetIdOf(page.target()), visitorTab.recording.recordAnswer, identity.override)
			.catch((error: unknown) => {
				console.warn(`The document answers of ${url} cannot be recorded: ${errorText(error)}`);
				return undefined;
			});
		// What the site puts on the clipboard from its first page on: a fake verification the visit clicks may copy its command.
		const clipboard = new ClipboardRecorder();
		if (recordingSession) {
			await clipboard.attach(recordingSession).catch((error: unknown) => console.warn(`The clipboard writes of ${url} cannot be recorded: ${errorText(error)}`));
		}
		/** The tabs the site opens and what was recorded of each. */
		const openedTabs = new Map<string, RecordedTab>();
		/**
		 * A tab the site opened is recorded from its first request, as the visitor's own browser shows it.
		 * Its frames' traffic is recorded once puppeteer has its page, so a frame of its first load is
		 * listed as hidden without the code it ran.
		 */
		const recordOpenedTab: TabSetup = async (tab) => {
			if (!tab.opener) return;
			const recorded: RecordedTab = { recording: recordTab(), stepFrom: 0 };
			openedTabs.set(tab.targetId, recorded);
			observeSessionResponses(tab.session, tab.targetId, recorded.recording.observe);
			// The visit holds the tab's document responses already; it reads each page's body for this recording.
			tab.recordDocumentAnswer = recorded.recording.recordAnswer;
			await presentIdentityToNewTab(tab, identity);
			void tab.pageReady.then(async (shown) => {
				recorded.frameTraffic = recordFrameTraffic(shown);
				await presentIdentityToPage(shown, identity);
			}).catch(() => undefined);
		};
		// Every request and download of every tab, from the first load on: a drive-by download of the page itself is kept.
		recording = await startSiteRecording({ browser, page, userAgentOverride: identity.override, tabSetup: recordOpenedTab, clipboard });
		const tabs = recording.tabs;
		// Viewers watch the tab from before its first request.
		await control?.watchTab({ session: tabs.first.session, page }, `Loading page via ${route}…`);

		// The last final (non-redirect) main-frame document response, so a
		// document that replaces an interstitial is seen.
		let latestDocumentResponse = null as HTTPResponse | null;
		let redirectedToOwnService = false;
		page.on("response", (response) => {
			const observed = observedPuppeteerResponse(page, response);
			visitorTab.recording.observe(observed);
			if (observed.mainFrameNavigation && observed.status !== null && observed.status >= 300 && observed.status < 400) {
				const location = observed.headers.location;
				if (location) {
					try {
						if (isOwnServiceUrl(new URL(location, observed.url).toString())) redirectedToOwnService = true;
					} catch {
						// Ignore malformed Location headers.
					}
				}
			}
			if (isDocumentAnswer(observed)) latestDocumentResponse = response;
		});

		// Navigation completes once the document exists; a stalled image or
		// third-party resource must not hold the entire visit open. Fabric owns
		// browser egress, so this navigation needs no app-level interception layer.
		// Whatever HTTP status the site answered with, its page is what a
		// visitor sees (kits serve their pages with 403, 404 or 500 too): the
		// route fails only when the navigation got no page, or the page it got
		// turned this network away (see `turnedAway`).
		let navigationResponse = await page.goto(url, { waitUntil: "domcontentloaded", timeout: WEBSITE_NAVIGATION_TIMEOUT_MS }).catch((error: unknown) => {
			signal?.throwIfAborted();
			if (redirectedToOwnService && /ERR_BLOCKED_BY_CLIENT/i.test(errorText(error))) {
				throw new WebsiteTargetRefusedError(url, "The page redirected to Phishing Support's own site and cannot be visited.");
			}
			// A browser that died under the navigation says nothing about the site.
			if (isBrowserInfrastructureFailure(error)) throw new BrowserInfrastructureError(errorText(error), { cause: error });
			throw new WebsiteUnreachableError(egress, errorText(error));
		});
		signal?.throwIfAborted();
		// A kit that swaps in its blob: page before DOMContentLoaded makes the
		// navigation resolve with that blob: document; the site's own response is
		// the document the visitor loaded.
		if (navigationResponse && !isNetworkDocument(navigationResponse.url())) navigationResponse = latestDocumentResponse;
		// A provider's warning or a bot check may stand before the site: the
		// page that replaces it is the site.
		const providerWarning: WebsiteProviderWarning | undefined = await passProviderWarning(page);
		signal?.throwIfAborted();
		if (navigationResponse) {
			const replaced = await settleInterstitial(page, () => latestDocumentResponse, navigationResponse, {
				dismissed: providerWarning !== undefined,
				settleMs: dependencies.interstitialSettleMs ?? WEBSITE_INTERSTITIAL_SETTLE_MS,
				...(signal ? { signal } : {}),
			});
			if (replaced) {
				visitorTab.recording.discardBefore(replaced.url());
				navigationResponse = replaced;
			}
			if (replaced || providerWarning) await control?.follow();
		}
		signal?.throwIfAborted();

		// Site builders and single-page apps build the visible page from XHR
		// responses after DOMContentLoaded; the network going idle says they are done.
		const renderSettleMs = dependencies.renderSettleMs ?? WEBSITE_RENDER_SETTLE_MS;
		await settleRendering(page, renderSettleMs);
		// A cloaking interstitial loads, asks its server where to send this visitor,
		// then navigates the main frame by script, while it loads or renders. The
		// visit captures the page the visitor ends up on, rendered in turn, and the
		// scripted step is its own hop. The MHTML's own Chromium URL header
		// identifies the captured document either way.
		const scripted = await followScriptedDocument(page, latestDocumentResponse, navigationResponse, renderSettleMs);
		signal?.throwIfAborted();
		await control?.follow();
		// A navigation that ended in a network failure, or in an HTTP answer
		// without a page to show, leaves Chromium's own error document
		// (chrome-error://) in the main frame. That is not a site: the
		// destination was unreachable.
		let currentDocumentResponse = scripted ?? navigationResponse;
		let loadedUrl = visitorTab.loadedUrl = currentDocumentResponse?.url() ?? url;
		const shownDocument = await tabDocument(page);
		if (isOwnServiceUrl(loadedUrl) || isOwnServiceUrl(shownDocument.url) || isOwnServiceUrl(shownDocument.origin)) {
			throw new WebsiteTargetRefusedError(loadedUrl, "The page led to Phishing Support's own site and cannot be visited.");
		}
		if (!documentAddress(shownDocument, loadedUrl)) {
			const failure = latestDocumentResponse !== navigationResponse ? latestDocumentResponse : null;
			throw new WebsiteUnreachableError(egress, failure
				? `the page sent the visitor to ${failure.request().redirectChain()[0]?.url() ?? failure.url()}, which ended in HTTP ${failure.status()} at ${failure.url()}`
				: "the page's own navigation failed before reaching a site");
		}
		// A bot check that never passed, a WAF's block page or a bare gateway
		// error is this network turned away, not the site: the next route may
		// get the site.
		const turned = await turnedAway(page, scripted ?? navigationResponse);
		signal?.throwIfAborted();
		if (turned) throw new WebsiteUnreachableError(egress, turned);
		const verificationGate = await passVerificationGate(page, renderSettleMs);
		if (verificationGate) await control?.follow();
		signal?.throwIfAborted();

		/** A tab's page as it stands: screenshot, MHTML, and the hops that led to it. */
		const snapshot = async (shown: Page, tab: RecordedTab, chainTo: (capturedDocumentUrl: string) => CapturedChain): Promise<WebsiteArchiveResult> => {
			const documentUrl = tab.recording.documents.at(-1)?.url ?? tab.loadedUrl ?? shown.url();
			const shownAddress = documentAddress(await tabDocument(shown), documentUrl);
			const screenshotBytes = await capturePaintedScreenshot(shown, dependencies.screenshotTimeoutMs, dependencies.screenshotPaintWaitMs);
			const cdp = await shown.target().createCDPSession();
			let resolvedMhtml: Buffer;
			try {
				const captured = await raceTimeout(
					cdp.send("Page.captureSnapshot", { format: "mhtml" }),
					MHTML_SNAPSHOT_TIMEOUT_MS,
					() => new Error(`MHTML snapshot of ${shown.url()} timed out after ${MHTML_SNAPSHOT_TIMEOUT_MS / 1000}s`),
				);
				resolvedMhtml = Buffer.from(captured.data, "utf-8");
			} finally {
				await cdp.detach().catch(() => undefined);
			}
			const documentHtml = await raceTimeout(
				shown.evaluate(() => document.documentElement.outerHTML),
				DOCUMENT_HTML_TIMEOUT_MS,
				() => new Error("reading document outerHTML timed out"),
			).catch(() => undefined);
			const capturedDocumentUrl = getMhtmlArchiveLocation(resolvedMhtml) ?? shownAddress ?? shown.url();
			tab.recording.settleAnswers();
			const chain = chainTo(capturedDocumentUrl);
			const capturedDocument = await parseMhtmlSnapshot({ url, archivedUrl: capturedDocumentUrl, navigationHops: chain.hops, mhtmlSnapshot: resolvedMhtml });
			const frames = tab.frameTraffic ? await hiddenFrames(shown, tab.frameTraffic, userAgent) : [];
			return {
				...capturedDocument,
				...(chain.bodies.length ? { hopBodies: chain.bodies } : {}),
				route,
				egress,
				...(torCountry ? { egressCountry: torCountry } : {}),
				screenshotPng: screenshotBytes && shownAddress === capturedDocumentUrl ? Buffer.from(screenshotBytes) : undefined,
				...(documentHtml ? { documentHtml } : {}),
				kitResources: await tab.recording.kitResources(),
				...(frames.length ? { hiddenFrames: frames } : {}),
				...(device !== "desktop" ? { device } : {}),
				userAgent,
				...(verificationGate ? { verificationGate } : {}),
				...(providerWarning ? { providerWarning } : {}),
			};
		};

		const captureInitial = () => snapshot(page, visitorTab, (capturedDocumentUrl) => documentNavigationHops(visitorTab.recording.documents, capturedDocumentUrl));
		const followMidSnapshot = async (): Promise<void> => {
			const followed = await followScriptedDocument(page, latestDocumentResponse, currentDocumentResponse, renderSettleMs);
			signal?.throwIfAborted();
			await control?.follow();
			currentDocumentResponse = followed ?? latestDocumentResponse ?? currentDocumentResponse;
			loadedUrl = visitorTab.loadedUrl = currentDocumentResponse?.url() ?? loadedUrl;
			const nextShown = await tabDocument(page);
			if (isOwnServiceUrl(loadedUrl) || isOwnServiceUrl(nextShown.url) || isOwnServiceUrl(nextShown.origin)) {
				throw new WebsiteTargetRefusedError(loadedUrl, "The page led to Phishing Support's own site and cannot be visited.");
			}
			if (!documentAddress(nextShown, loadedUrl)) {
				throw new WebsiteUnreachableError(egress, "the page's own navigation failed before reaching a site");
			}
			const turnedAfter = await turnedAway(page, currentDocumentResponse);
			signal?.throwIfAborted();
			if (turnedAfter) throw new WebsiteUnreachableError(egress, turnedAfter);
		};
		const MAX_MID_SNAPSHOT_FOLLOWS = 2;
		let initial: WebsiteArchiveResult;
		for (let follow = 0; ; follow++) {
			try {
				const captured = await captureInitial();
				// A delayed script redirect (e.g. setTimeout) firing mid-snapshot can land on the
				// destination without throwing: shownAddress !== capturedDocumentUrl drops the
				// screenshot and the destination never got settleRendering (production case
				// 386642078861365249: macstorehub.download -> macos-app.org). Follow, settle, and
				// snapshot once more so the destination's dynamic data and screenshot are captured.
				const driftedMidSnapshot = follow < MAX_MID_SNAPSHOT_FOLLOWS
					&& ((latestDocumentResponse !== null && latestDocumentResponse !== currentDocumentResponse)
						|| (!captured.screenshotPng && captured.url !== loadedUrl));
				if (!driftedMidSnapshot) {
					initial = captured;
					break;
				}
				await followMidSnapshot();
			} catch (error) {
				signal?.throwIfAborted();
				// A navigation committing mid-snapshot (a timed script redirect, a bot check's reload once it passed)
				// replaces the captured document: follow the destination document and snapshot once more rather
				// than blaming the browser service.
				const navigatedMidSnapshot = follow < MAX_MID_SNAPSHOT_FOLLOWS
					&& isDocumentReplacedError(error)
					&& (latestDocumentResponse !== currentDocumentResponse || page.url() !== loadedUrl);
				if (!navigatedMidSnapshot) throw error;
				await followMidSnapshot();
			}
		}
		const walk: LivePage["walk"] = (params) => {
			// Each step of a walk holds the documents its tab received since that tab's step before.
			visitorTab.stepFrom = visitorTab.recording.documents.length;
			// The last page the site served the tab that loading again repeats no submission of.
			const siteUrl = visitorTab.recording.documents.findLast((document) => {
				const status = document.hops.at(-1)?.status;
				return document.method === "GET" && status != null && status >= 200 && status < 300;
			})?.url;
			return recording!.walk({
				agentAddress: agentAddressOf(browser) ?? browser.wsEndpoint(),
				...(siteUrl ? { siteUrl } : {}),
				touch: identity.screen !== "desktop",
				...params,
				snapshot: async (tab: VisitorTab) => {
					const recorded = openedTabs.get(tab.targetId) ?? visitorTab;
					const { documents } = recorded.recording;
					const from = recorded.stepFrom;
					let to = from;
					const step = await snapshot(tab.page!, recorded, (capturedDocumentUrl) => {
						to = documents.length;
						return actionResultHops(documents.slice(from, to), documents.at(to - 1), capturedDocumentUrl);
					});
					// Only a snapshot taken claims its documents: the next step of a failed one holds them too.
					recorded.stepFrom = to;
					return step;
				},
				...(dependencies.visitBudgetMs ? { budgetMs: dependencies.visitBudgetMs } : {}),
				...(dependencies.visitPollMs ? { pollMs: dependencies.visitPollMs } : {}),
				...(dependencies.visitStepQuietMs ? { stepQuietMs: dependencies.visitStepQuietMs } : {}),
				...(dependencies.visitDownloadStartMs ? { downloadStartMs: dependencies.visitDownloadStartMs } : {}),
			});
		};
		return { initial, walk, close };
	} catch (error) {
		await failed(error).catch(() => undefined);
		await close().catch(() => undefined);
		throw error;
	}
}
