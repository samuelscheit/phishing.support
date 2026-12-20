import type { Browser, BrowserContext, CDPSession, Dialog, Page, Protocol } from "rebrowser-puppeteer-core";

import { sleep } from "../util/sleep";
import type { WebsiteDevice } from "../website/types";
import { getBrowser } from "./browser";
import { sendBeforeRun } from "./cdp";

/**
 * A desktop browser as a visitor has it: a 1920×1080 screen, a window below
 * the menu bar, and the page below the window's own tab and address bar.
 * Cloakers compare these: a headless default (an 800×600 screen holding a
 * page larger than its window) is answered with a decoy, and so is a window no
 * taller than the page it shows (production case 375199039110516736).
 */
const DESKTOP_SCREEN = { width: 1920, height: 1080 } as const;
const DESKTOP_WINDOW = { left: 0, top: 25, width: 1920, height: 1050 } as const;
const BROWSER_TOOLBAR_HEIGHT = 87;

/**
 * Chrome's brand list for a major version, as Chrome builds it: a GREASE brand
 * whose characters, version and position follow from the major version, then
 * Chromium and Google Chrome (Chromium's user_agent_utils.cc).
 */
export function chromeBrands(major: number, version: string): Protocol.Emulation.UserAgentBrandVersion[] {
	const greaseChars = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
	const grease = { brand: `Not${greaseChars[major % greaseChars.length]}A${greaseChars[(major + 1) % greaseChars.length]}Brand`, version: ["8", "99", "24"][major % 3]! };
	const brands = [grease, { brand: "Chromium", version }, { brand: "Google Chrome", version }];
	const order = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]][major % 6]!;
	const shuffled: Protocol.Emulation.UserAgentBrandVersion[] = [];
	order.forEach((position, index) => { shuffled[position] = brands[index]!; });
	return shuffled;
}

function parseChromeProduct(product: string): { major: string; fullVersion: string } {
	const fullVersion = /^(?:Headless)?Chrome\/(\d+)\.[\d.]+$/.exec(product) ? product.slice(product.indexOf("/") + 1) : undefined;
	if (!fullVersion) throw new Error(`The browser reports no Chrome version: ${product}`);
	return { major: fullVersion.split(".")[0]!, fullVersion };
}

type DesktopChromeSpec = {
	uaPlatform: string;
	navigatorPlatform: string;
	clientHintPlatform: string;
	platformVersion: string;
	architecture: string;
	bitness: string;
};

function desktopChromeIdentity(product: string, spec: DesktopChromeSpec): Protocol.Emulation.SetUserAgentOverrideRequest {
	const { major, fullVersion } = parseChromeProduct(product);
	return {
		userAgent: `Mozilla/5.0 (${spec.uaPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
		platform: spec.navigatorPlatform,
		userAgentMetadata: {
			brands: chromeBrands(Number(major), major),
			fullVersionList: chromeBrands(Number(major), fullVersion),
			fullVersion,
			platform: spec.clientHintPlatform,
			platformVersion: spec.platformVersion,
			architecture: spec.architecture,
			bitness: spec.bitness,
			model: "",
			mobile: false,
			wow64: false,
		},
	};
}

/**
 * The browser's own Chrome build, presented as Google Chrome on 64-bit
 * Windows: the User-Agent header, navigator.userAgent/platform and the client
 * hints all say so. Fabric's browsers are Chromium on Linux, and kits send
 * Linux desktops, which few real victims use, to a dead decoy host
 * (device.ledger-access.live → ogenhoallin.com for production case 374589286864916480).
 */
export function windowsDesktopIdentity(product: string): Protocol.Emulation.SetUserAgentOverrideRequest {
	return desktopChromeIdentity(product, {
		uaPlatform: "Windows NT 10.0; Win64; x64",
		navigatorPlatform: "Win32",
		clientHintPlatform: "Windows",
		platformVersion: "19.0.0",
		architecture: "x86",
		bitness: "64",
	});
}

/**
 * The browser's own Chrome build, presented as Google Chrome on macOS: macOS-only
 * kits (e.g. alcovemac.pro, production case 392843986957508554) 302-redirect
 * Windows and iPhone visitors to the real brand's site and also gate their
 * client-side install flow on `Macintosh`/`MacIntel` with non-touch input.
 */
export function macosDesktopIdentity(product: string): Protocol.Emulation.SetUserAgentOverrideRequest {
	return desktopChromeIdentity(product, {
		uaPlatform: "Macintosh; Intel Mac OS X 10_15_7",
		navigatorPlatform: "MacIntel",
		clientHintPlatform: "macOS",
		platformVersion: "15.6.1",
		architecture: "arm",
		bitness: "64",
	});
}

/** A touch device's screen, which its page fills. */
export type TouchScreen = { width: number; height: number; deviceScaleFactor: number; mobile: boolean };

/**
 * Who the browser claims to be: its User-Agent, navigator.platform, client
 * hints and languages, on a desktop window or a touch screen. A browser
 * without `userAgentMetadata` (Safari, Firefox) exposes no client hints.
 */
export type BrowserIdentity = {
	override: Protocol.Emulation.SetUserAgentOverrideRequest;
	screen: "desktop" | TouchScreen;
	/**
	 * True when this identity was synthesized as Chrome for a non-Chromium
	 * reporter (e.g. Firefox or desktop Safari) so `getBrowserPage` aligns
	 * its Chrome version and client hints with the running Chromium binary.
	 */
	matchBrowserChromeVersion?: boolean;
};

/** Align a synthesized Chrome identity's User-Agent and client hints with the running Chromium build. */
export function resolveBrowserIdentity(identity: BrowserIdentity, product: string): BrowserIdentity {
	if (!identity.matchBrowserChromeVersion) return identity;
	const { major, fullVersion } = parseChromeProduct(product);
	const { override } = identity;
	return {
		screen: identity.screen,
		override: {
			...override,
			userAgent: override.userAgent.replace(/\bChrome\/\d+(?:\.\d+)*/, `Chrome/${major}.0.0.0`),
			...(override.userAgentMetadata
				? {
					userAgentMetadata: {
						...override.userAgentMetadata,
						brands: chromeBrands(Number(major), major),
						fullVersionList: chromeBrands(Number(major), fullVersion),
						fullVersion,
					},
				}
				: {}),
		},
	};
}

/** Safari and Firefox expose no User-Agent client hints; Chromium's would give the Linux build away. */
const NO_CLIENT_HINTS = "delete Navigator.prototype.userAgentData;";

/**
 * Puppeteer's own primary CDP session for a page, falling back to a fresh
 * session only for test fakes that do not expose `_client()`. Applying
 * `Emulation.setDeviceMetricsOverride` on the primary session is critical:
 * Chromium's `PageHandler::CaptureScreenshot` (`page.screenshot()`) reads
 * `emulation_handler_->device_emulation_enabled()` from the session running
 * the screenshot and restores that session's params in `ScreenshotCaptured`.
 * If metrics were set only on a side session, `page.screenshot({ fullPage: true,
 * captureBeyondViewport: true })` sees no emulation on the primary session and
 * calls `DisableDeviceEmulation()`, reverting `innerWidth` to the raw Xvfb
 * viewport inside the 1920×1050 window and tripping `outerWidth - innerWidth > 160`
 * anti-DevTools DOM wipes (production cases 386642078861365249 & 385908436119851012).
 */
async function primaryPageSession(page: Page): Promise<CDPSession> {
	const primary = (page as Page & { _client?: () => CDPSession })._client?.();
	return primary ?? page.createCDPSession();
}

/**
 * Present an identity to the page. Puppeteer applies it to the page and to
 * every worker and out-of-process frame it attaches later, but through the
 * Network domain, whose platform Chrome ignores: navigator.platform stayed
 * "Linux x86_64". The same identity through the Emulation domain on the
 * page's primary session sets both navigator.platform and the viewport
 * override where `page.screenshot()` also sees it. Dedicated workers keep
 * their own navigator.platform, which neither domain reaches.
 */
async function presentIdentity(page: Page, identity: BrowserIdentity): Promise<string> {
	const cdp = await primaryPageSession(page);
	const { userAgent, userAgentMetadata, platform } = identity.override;
	await page.setUserAgent({ userAgent, userAgentMetadata, platform });
	await cdp.send("Emulation.setUserAgentOverride", identity.override);
	// On the page's own session: a script added through a side session never runs.
	if (!userAgentMetadata) await page.evaluateOnNewDocument(NO_CLIENT_HINTS);
	await presentScreen(cdp, identity, (method, params) => cdp.send(method, params as never));
	return userAgent;
}

/**
 * Present the identity to a tab the site opened, on the raw session that
 * holds it before its first request: the overrides of the tab that opened it
 * do not carry over, and a new tab showing Linux Chromium gives the visit
 * away. Being the session the tab starts with, its script does run.
 * Once puppeteer has the tab's page, `presentIdentityToPage` covers the
 * workers, frames, and Puppeteer's primary session (so screenshots preserve
 * the viewport emulation).
 */
export async function presentIdentityToNewTab(tab: { session: CDPSession; beforeFirstPage: Promise<unknown>[] }, identity: BrowserIdentity): Promise<void> {
	const send = (...command: Parameters<CDPSession["send"]>) => { tab.beforeFirstPage.push(sendBeforeRun(tab.session, ...command)); };
	send("Network.setUserAgentOverride", identity.override);
	send("Emulation.setUserAgentOverride", identity.override);
	if (!identity.override.userAgentMetadata) {
		send("Page.enable");
		send("Page.addScriptToEvaluateOnNewDocument", { source: NO_CLIENT_HINTS });
	}
	await presentScreen(tab.session, identity, async (method, params) => send(method, params as never));
}

/**
 * The identity on puppeteer's page of a tab whose raw session already presented
 * it: covers later workers/frames and mirrors the Emulation overrides onto
 * Puppeteer's primary CDP session so `page.screenshot()` preserves the viewport.
 */
export async function presentIdentityToPage(page: Page, identity: BrowserIdentity): Promise<void> {
	const { userAgent, userAgentMetadata, platform } = identity.override;
	await page.setUserAgent({ userAgent, userAgentMetadata, platform });
	const primary = (page as Page & { _client?: () => CDPSession })._client?.();
	if (!primary) return;
	await primary.send("Emulation.setUserAgentOverride", identity.override);
	await presentScreen(primary, identity, (method, params) => primary.send(method, params as never), { resizeWindow: false });
}

/** Sends a command the page itself answers: awaited on a running tab, only sent to a held one. */
type PageCommand = (method: "Emulation.setDeviceMetricsOverride" | "Emulation.setTouchEmulationEnabled", params: Protocol.Emulation.SetDeviceMetricsOverrideRequest | Protocol.Emulation.SetTouchEmulationEnabledRequest) => Promise<unknown>;

function presentScreen(cdp: CDPSession, identity: BrowserIdentity, send: PageCommand, options: { resizeWindow?: boolean } = {}): Promise<void> {
	return identity.screen === "desktop" ? useDesktopWindow(cdp, send, options.resizeWindow ?? true) : useTouchScreen(send, identity.screen);
}

async function useDesktopWindow(cdp: CDPSession, send: PageCommand, resizeWindow = true): Promise<void> {
	// The window is the browser's own: it answers for a held tab too, except when a
	// brand-new tab is not yet attached to a window. Never let a window-bounds error
	// skip the viewport override, or the new tab falls back to the raw Xvfb viewport
	// inside the 1920×1050 window and trips outerWidth - innerWidth DevTools checks
	// (production case 385908436119851012: macorax.com blanked itself).
	if (resizeWindow) {
		try {
			const { windowId } = await cdp.send("Browser.getWindowForTarget");
			await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal", ...DESKTOP_WINDOW } });
		} catch {
			// The opener tab already sized the browser window; still apply the viewport override.
		}
	}
	await send("Emulation.setDeviceMetricsOverride", {
		width: DESKTOP_WINDOW.width,
		height: DESKTOP_WINDOW.height - BROWSER_TOOLBAR_HEIGHT,
		deviceScaleFactor: 1,
		mobile: false,
		screenWidth: DESKTOP_SCREEN.width,
		screenHeight: DESKTOP_SCREEN.height,
	});
}

async function useTouchScreen(send: PageCommand, screen: TouchScreen): Promise<void> {
	await send("Emulation.setDeviceMetricsOverride", { ...screen, screenWidth: screen.width, screenHeight: screen.height });
	await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
}

/**
 * Safari on an iPhone 15 with iOS 18.6.2. Mobile-only kits turn desktops
 * away with a QR code and serve their exploit loader only to iPhones of the
 * versions it targets (production case 377486973465530391 gates on
 * 18.5–18.6.2 and below 18); a current iOS is served nothing. The exploit
 * code is built for Apple's WebKit and only runs to its first failure in
 * Chromium, which is how the capture sees the stages it loads.
 */
export const IPHONE_USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
export const IPHONE_SCREEN: TouchScreen = { width: 393, height: 852, deviceScaleFactor: 3, mobile: true };
const IPHONE_IDENTITY: BrowserIdentity = { override: { userAgent: IPHONE_USER_AGENT, platform: "iPhone" }, screen: IPHONE_SCREEN };

/** How long a visitor reads a dialog before closing it, in ms. */
function dialogReadingMs(): number {
	return 1000 * Math.random() + 1000;
}

/**
 * Dismiss a dialog the page opened, after the moment a visitor takes to read
 * it. Meanwhile the dialog may close without us: the visiting agent, which
 * drives the same tab over its own connection, or a person in the live view
 * answers it, or the page navigates or closes. Such a dialog is handled
 * already (puppeteer refuses to dismiss it again, Chromium answers "No
 * dialog is showing" or that the target closed): nothing is left to dismiss.
 */
export async function dismissDialog(dialog: Dialog, readingMs = dialogReadingMs()): Promise<void> {
	await sleep(readingMs);
	await dialog.dismiss().catch(() => undefined);
}

/**
 * Set up a page attached to a Fabric-owned browser lease. A desktop capture
 * presents the reporter's own browser when it is known (`visitor`), since
 * kits serve their payload only to the platforms they target, and otherwise
 * Google Chrome on Windows; a phone handoff presents the iPhone.
 */
export async function getBrowserPage(existingPage?: Page, device: WebsiteDevice = "desktop", visitor?: BrowserIdentity) {
	const browser = (existingPage ? existingPage.browser() : await getBrowser()) as Browser;
	const context = (existingPage ? existingPage.browserContext() : browser.defaultBrowserContext()) as BrowserContext;
	const page = existingPage || (await context.newPage());

	page.on("console", (message) => {
		console.log(`[Browser Console] [${message.type()}] ${message.text()}`);
	});

	page.on("dialog", (dialog) => void dismissDialog(dialog));
	/** The User-Agent every request of the page sends. */
	const identity = device === "iphone"
		? IPHONE_IDENTITY
		: device === "macos"
			? { override: macosDesktopIdentity(await browser.version()), screen: "desktop" as const }
			: visitor
				? (visitor.matchBrowserChromeVersion ? resolveBrowserIdentity(visitor, await browser.version()) : visitor)
				: { override: windowsDesktopIdentity(await browser.version()), screen: "desktop" as const };
	const userAgent = await presentIdentity(page, identity);

	return { page, context, browser, userAgent, identity };
}
