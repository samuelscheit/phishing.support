import { describe, expect, test } from "bun:test";
import type { Browser, BrowserContext, Page } from "rebrowser-puppeteer-core";

import { chromiumAvailable, launchTestChromium } from "./task/test_helpers";
import { chromeBrands, dismissDialog, getBrowserPage, IPHONE_SCREEN, IPHONE_USER_AGENT, macosDesktopIdentity, presentIdentityToNewTab, presentIdentityToPage, windowsDesktopIdentity } from "./page";
import { reporterBrowserIdentity } from "./reporter_identity";

function fakePage() {
	const goto = async () => null;
	const context = {} as BrowserContext;
	const browser = { defaultBrowserContext: () => context, version: async () => "Chrome/156.0.8078.73" } as unknown as Browser;
	const userAgents: unknown[] = [];
	const handlers = new Map<string, (...args: unknown[]) => void>();
	const cdpCalls: Array<{ method: string; params: unknown }> = [];
	const documentScripts: string[] = [];
	let detached = false;
	const page = {
		browser: () => browser,
		browserContext: () => context,
		createCDPSession: async () => ({
			send: async (method: string, params: unknown) => {
				cdpCalls.push({ method, params });
				return method === "Browser.getWindowForTarget" ? { windowId: 7 } : {};
			},
			detach: async () => { detached = true; },
		}),
		setUserAgent: async (options: unknown) => { userAgents.push(options); },
		evaluateOnNewDocument: async (script: string) => { documentScripts.push(script); },
		on: (event: string, listener: (...args: unknown[]) => void) => { handlers.set(event, listener); },
		goto,
	} as unknown as Page;
	return { page, goto, handlers, cdpCalls, userAgents, documentScripts, isDetached: () => detached };
}

test("a reporter's browser replaces the Windows default, on the same desktop window", async () => {
	// Production case 380697679325302795: macmorrow.app showed its Terminal command
	// only to a Mac; the Windows capture got "MacMorrow is made for Mac".
	const { page, userAgents, cdpCalls, documentScripts } = fakePage();
	const visitor = reporterBrowserIdentity({
		"user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
		"sec-ch-ua": "\"Not-A.Brand\";v=\"99\", \"Google Chrome\";v=\"157\", \"Chromium\";v=\"157\"",
		"accept-language": "de-DE,de;q=0.9",
	})!;

	const { userAgent } = await getBrowserPage(page, "desktop", visitor);

	expect(userAgent).toBe(visitor.override.userAgent);
	expect(userAgents).toEqual([{ userAgent, userAgentMetadata: visitor.override.userAgentMetadata, platform: "MacIntel" }]);
	expect(cdpCalls[0]).toEqual({ method: "Emulation.setUserAgentOverride", params: visitor.override });
	expect(cdpCalls.map(({ method }) => method).slice(1)).toEqual(["Browser.getWindowForTarget", "Browser.setWindowBounds", "Emulation.setDeviceMetricsOverride"]);
	// Chrome keeps its client hints.
	expect(documentScripts).toEqual([]);
});

test("a Firefox on macOS reporter gets the running Chromium's Chrome version on macOS with matching client hints", async () => {
	const { page, userAgents, cdpCalls, documentScripts } = fakePage();
	const visitor = reporterBrowserIdentity({
		"user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:162.0) Gecko/20100101 Firefox/162.0",
		"accept-language": "pl,en-US;q=0.7",
	})!;

	const { userAgent, identity } = await getBrowserPage(page, "desktop", visitor);

	expect(userAgent).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36");
	expect(identity.override.platform).toBe("MacIntel");
	expect(identity.override.acceptLanguage).toBe("pl,en-US");
	expect(identity.override.userAgentMetadata).toMatchObject({
		brands: chromeBrands(156, "156"),
		fullVersionList: chromeBrands(156, "156.0.8078.73"),
		fullVersion: "156.0.8078.73",
		platform: "macOS",
		mobile: false,
	});
	expect(userAgents).toEqual([{ userAgent, userAgentMetadata: identity.override.userAgentMetadata, platform: "MacIntel" }]);
	expect(cdpCalls[0]).toEqual({ method: "Emulation.setUserAgentOverride", params: identity.override });
	expect(documentScripts).toEqual([]);
});

test("a macOS device request presents Google Chrome on macOS with matching client hints even when a reporter browser is known", async () => {
	// Production case 392843986957508554: alcovemac.pro 302-redirects Windows/iPhone to tryalcove.com
	// and gates its client-side install flow on Macintosh + MacIntel with non-touch input.
	const { page, userAgents, cdpCalls, documentScripts } = fakePage();
	const visitor = reporterBrowserIdentity({ "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" })!;

	const { userAgent, identity } = await getBrowserPage(page, "macos", visitor);

	const expected = macosDesktopIdentity("Chrome/156.0.8078.73");
	expect(userAgent).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36");
	expect(expected).toEqual({
		userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
		platform: "MacIntel",
		userAgentMetadata: {
			brands: [{ brand: "Not:A-Brand", version: "8" }, { brand: "Chromium", version: "156" }, { brand: "Google Chrome", version: "156" }],
			fullVersionList: [{ brand: "Not:A-Brand", version: "8" }, { brand: "Chromium", version: "156.0.8078.73" }, { brand: "Google Chrome", version: "156.0.8078.73" }],
			fullVersion: "156.0.8078.73",
			platform: "macOS",
			platformVersion: "15.6.1",
			architecture: "arm",
			bitness: "64",
			model: "",
			mobile: false,
			wow64: false,
		},
	});
	expect(identity).toEqual({ override: expected, screen: "desktop" });
	expect(userAgents).toEqual([{ userAgent: expected.userAgent, userAgentMetadata: expected.userAgentMetadata, platform: "MacIntel" }]);
	expect(cdpCalls[0]).toEqual({ method: "Emulation.setUserAgentOverride", params: expected });
	expect(cdpCalls.map(({ method }) => method).slice(1)).toEqual(["Browser.getWindowForTarget", "Browser.setWindowBounds", "Emulation.setDeviceMetricsOverride"]);
	expect(documentScripts).toEqual([]);
});

test("a phone handoff presents the iPhone even when the reporter's browser is known", async () => {
	const { page, cdpCalls, documentScripts } = fakePage();
	const visitor = reporterBrowserIdentity({ "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" })!;

	const { userAgent } = await getBrowserPage(page, "iphone", visitor);

	expect(userAgent).toBe(IPHONE_USER_AGENT);
	expect(cdpCalls).toEqual([
		{ method: "Emulation.setUserAgentOverride", params: { userAgent: IPHONE_USER_AGENT, platform: "iPhone" } },
		{ method: "Emulation.setDeviceMetricsOverride", params: { ...IPHONE_SCREEN, screenWidth: 393, screenHeight: 852 } },
		{ method: "Emulation.setTouchEmulationEnabled", params: { enabled: true, maxTouchPoints: 5 } },
	]);
	// Safari exposes no client hints.
	expect(documentScripts).toEqual(["delete Navigator.prototype.userAgentData;"]);
});

test("getBrowserPage leaves Puppeteer's native navigation lifecycle untouched", async () => {
	const { page, goto, handlers } = fakePage();

	const result = await getBrowserPage(page);

	expect(result.page).toBe(page);
	expect(result.page.goto).toBe(goto);
	expect([...handlers.keys()].sort()).toEqual(["console", "dialog"]);
});

test("the page sits in a desktop-sized window on a desktop-sized screen, as cloakers expect", async () => {
	// Production 2026-11-01: s-url.sbs answered the headless 800×600 screen with
	// "outerW<innerW", and a window no taller than its page with "headless-pattern".
	const { page, cdpCalls, isDetached } = fakePage();

	await getBrowserPage(page);

	expect(cdpCalls.slice(1)).toEqual([
		{ method: "Browser.getWindowForTarget", params: undefined },
		{ method: "Browser.setWindowBounds", params: { windowId: 7, bounds: { windowState: "normal", left: 0, top: 25, width: 1920, height: 1050 } } },
		{ method: "Emulation.setDeviceMetricsOverride", params: { width: 1920, height: 963, deviceScaleFactor: 1, mobile: false, screenWidth: 1920, screenHeight: 1080 } },
	]);
	// Detaching would drop the override.
	expect(isDetached()).toBe(false);
});

test("the page presents the browser's own Chrome build as Google Chrome on Windows, workers included", async () => {
	// Production 2026-11-04: device.ledger-access.live sent the Linux desktop
	// Fabric reports to a dead decoy host and served Mac, Windows and phones the kit.
	const { page, userAgents, cdpCalls } = fakePage();

	await getBrowserPage(page);

	// Puppeteer's setUserAgent also covers workers and cross-site frames; its
	// Network-domain platform is ignored, so the page's own session sets that.
	const identity = windowsDesktopIdentity("Chrome/156.0.8078.73");
	expect(userAgents).toEqual([{ userAgent: identity.userAgent, userAgentMetadata: identity.userAgentMetadata, platform: identity.platform }]);
	expect(cdpCalls[0]).toEqual({ method: "Emulation.setUserAgentOverride", params: identity });
});

test("the Windows identity keeps the browser's Chrome version in every place a site can read it", () => {
	expect(windowsDesktopIdentity("Chrome/156.0.8078.73")).toEqual({
		userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
		platform: "Win32",
		userAgentMetadata: {
			// The Sec-CH-UA header Google Chrome 156 on macOS sent with submission 376291398434951215.
			brands: [{ brand: "Not:A-Brand", version: "8" }, { brand: "Chromium", version: "156" }, { brand: "Google Chrome", version: "156" }],
			fullVersionList: [{ brand: "Not:A-Brand", version: "8" }, { brand: "Chromium", version: "156.0.8078.73" }, { brand: "Google Chrome", version: "156.0.8078.73" }],
			fullVersion: "156.0.8078.73",
			platform: "Windows",
			platformVersion: "19.0.0",
			architecture: "x86",
			bitness: "64",
			model: "",
			mobile: false,
			wow64: false,
		},
	});
	expect(windowsDesktopIdentity("HeadlessChrome/141.0.7390.54").userAgent).toBe("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36");
	// A browser that is not Chrome must fail loudly rather than claim a made-up version.
	expect(() => windowsDesktopIdentity("Firefox/140.0")).toThrow("The browser reports no Chrome version: Firefox/140.0");
	expect(() => windowsDesktopIdentity("Chrome/")).toThrow("no Chrome version");
});

test("Chrome's brand list matches what real Chrome releases send, including its rotating order", () => {
	const header = (major: number) => chromeBrands(major, String(major)).map(({ brand, version }) => `"${brand}";v="${version}"`).join(", ");
	expect(header(120)).toBe('"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"');
	expect(header(124)).toBe('"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"');
	expect(header(131)).toBe('"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"');
	expect(header(156)).toBe('"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"');
});

test("presentIdentityToNewTab still applies desktop viewport metrics if Browser.getWindowForTarget fails", async () => {
	// Production case 385908436119851012: macorax.com opened in a new tab and blanked
	// itself via `outerWidth - innerWidth > 160` when Emulation.setDeviceMetricsOverride was skipped.
	const cdpCalls: Array<{ method: string; params: unknown }> = [];
	const session = {
		send: async (method: string, params: unknown) => {
			cdpCalls.push({ method, params });
			if (method === "Browser.getWindowForTarget") throw new Error("No window found for target");
			return {};
		},
	} as unknown as Parameters<typeof presentIdentityToNewTab>[0]["session"];
	const beforeFirstPage: Promise<unknown>[] = [];
	const identity = { override: windowsDesktopIdentity("Chrome/158.0.0.0"), screen: "desktop" as const };

	await presentIdentityToNewTab({ session, beforeFirstPage }, identity);
	await Promise.all(beforeFirstPage);

	expect(cdpCalls.map(({ method }) => method)).toEqual([
		"Network.setUserAgentOverride",
		"Emulation.setUserAgentOverride",
		"Browser.getWindowForTarget",
		"Emulation.setDeviceMetricsOverride",
	]);
	expect(cdpCalls.at(-1)?.params).toEqual({
		width: 1920,
		height: 963,
		deviceScaleFactor: 1,
		mobile: false,
		screenWidth: 1920,
		screenHeight: 1080,
	});
});

test("getBrowserPage applies Emulation overrides on Puppeteer's primary CDP session when available", async () => {
	// Production cases 386642078861365249 & 385908436119851012: if Emulation.setDeviceMetricsOverride
	// lives only on a side session, page.screenshot({ captureBeyondViewport: true }) on the primary
	// session calls DisableDeviceEmulation() and trips outerWidth - innerWidth > 160 DevTools wipes.
	const context = {} as BrowserContext;
	const browser = { defaultBrowserContext: () => context, version: async () => "Chrome/158.0.0.0" } as unknown as Browser;
	const primaryCalls: Array<{ method: string; params: unknown }> = [];
	let sideSessionsCreated = 0;
	const primary = {
		send: async (method: string, params: unknown) => {
			primaryCalls.push({ method, params });
			return method === "Browser.getWindowForTarget" ? { windowId: 9 } : {};
		},
	};
	const page = {
		browser: () => browser,
		browserContext: () => context,
		_client: () => primary,
		createCDPSession: async () => {
			sideSessionsCreated++;
			return { send: async () => ({}) };
		},
		setUserAgent: async () => undefined,
		evaluateOnNewDocument: async () => undefined,
		on: () => undefined,
	} as unknown as Page;

	await getBrowserPage(page);

	expect(sideSessionsCreated).toBe(0);
	expect(primaryCalls.map(({ method }) => method)).toEqual([
		"Emulation.setUserAgentOverride",
		"Browser.getWindowForTarget",
		"Browser.setWindowBounds",
		"Emulation.setDeviceMetricsOverride",
	]);
});

test("presentIdentityToPage mirrors Emulation overrides onto Puppeteer's primary session without resizing the window", async () => {
	const primaryCalls: Array<{ method: string; params: unknown }> = [];
	const userAgents: unknown[] = [];
	const page = {
		_client: () => ({
			send: async (method: string, params: unknown) => {
				primaryCalls.push({ method, params });
				return {};
			},
		}),
		setUserAgent: async (options: unknown) => { userAgents.push(options); },
	} as unknown as Page;
	const desktopIdentity = { override: windowsDesktopIdentity("Chrome/158.0.0.0"), screen: "desktop" as const };

	await presentIdentityToPage(page, desktopIdentity);

	expect(userAgents).toHaveLength(1);
	expect(primaryCalls).toEqual([
		{ method: "Emulation.setUserAgentOverride", params: desktopIdentity.override },
		{ method: "Emulation.setDeviceMetricsOverride", params: { width: 1920, height: 963, deviceScaleFactor: 1, mobile: false, screenWidth: 1920, screenHeight: 1080 } },
	]);
});

describe.skipIf(!chromiumAvailable)("a page's dialogs, in a real browser", () => {
	/** A page of a fresh browser, and the unhandled rejections while `run` runs. */
	async function withPage(run: (page: Page) => Promise<void>): Promise<unknown[]> {
		const browser = await launchTestChromium();
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => { rejections.push(reason); };
		process.on("unhandledRejection", onRejection);
		try {
			await run(await browser.newPage());
		} finally {
			process.off("unhandledRejection", onRejection);
			await browser.close();
		}
		return rejections;
	}

	test("a dialog the visiting agent answers during the reading pause is left to it, without an unhandled rejection", async () => {
		// Production 2026-12-05 (five times in a minute): the visiting agent, on its own connection to the
		// tab, answered a page's dialogs; dismissing them afterwards threw "Cannot dismiss dialog which is
		// already handled!" out of the dialog listener.
		const rejections = await withPage(async (page) => {
			await getBrowserPage(page);
			const agent = await page.target().createCDPSession();
			await agent.send("Page.enable");
			agent.on("Page.javascriptDialogOpening", () => void agent.send("Page.handleJavaScriptDialog", { accept: true }));

			expect(await page.evaluate(() => confirm("Continue?"))).toBeTrue();
			expect(await page.evaluate(() => confirm("And again?"))).toBeTrue();
			// Past the longest reading pause of both dialogs.
			await Bun.sleep(2_300);
		});

		expect(rejections).toEqual([]);
	}, 20_000);

	test("a dialog nobody else answers is dismissed after the reading pause", async () => {
		const rejections = await withPage(async (page) => {
			page.on("dialog", (dialog) => void dismissDialog(dialog, 200));
			const started = Date.now();

			expect(await page.evaluate(() => confirm("Continue?"))).toBeFalse();
			expect(Date.now() - started).toBeGreaterThanOrEqual(200);
			expect(await page.evaluate(() => prompt("Your name?", "default"))).toBeNull();
		});

		expect(rejections).toEqual([]);
	}, 20_000);
});
