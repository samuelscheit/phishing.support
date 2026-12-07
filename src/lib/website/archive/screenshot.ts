import type { Page } from "rebrowser-puppeteer-core";

import { drawsContent, settleFrames, shownFrames } from "../../browser/shown_frames";
import { errorText } from "../../util/error_text";
import { sleep } from "../../util/sleep";
import { raceTimeout } from "../../util/async";
import { isBlankCapture } from "../visit/page_preview";

/**
 * How long a page that has content but pictures blank may take to paint it:
 * a wrapper whose app loads in frames it adds by script, nested frames of
 * another site (an Apps Script app, which fills its full-screen frame some
 * 10–15 s after the wrapper loaded over a proxy), a site builder's late embed.
 */
const SCREENSHOT_PAINT_WAIT_MS = 20_000;
/** The longest pause between two attempts at a painted screenshot. */
const MAX_PAINT_RETRY_PAUSE_MS = 2_000;

/**
 * A page that cannot be pictured: Chromium refuses a document with no
 * laid-out content ("Cannot take screenshot with 0 width"), or never answers
 * for one that stopped producing frames (a redirect script whose target
 * answered 204 No Content, production case 380167497774534682: full-page,
 * viewport and raw CDP screenshots all hung while its layout was 1920×963).
 * That is the page, not a broken browser: it is captured without a
 * screenshot, and its MHTML and text remain the evidence.
 */
const UNPICTURABLE_PAGE = /Cannot take screenshot with 0 (?:width|height)|Unable to capture screenshot/i;
/**
 * A page too tall for one picture: Chromium refuses a full-page screenshot
 * past its texture limit (a tarpit streaming visible filler, an endless feed),
 * or cannot composite a full-page capture ("Unable to capture screenshot").
 * What the visitor sees of it, the viewport, is pictured instead.
 */
const PAGE_TOO_LARGE = /Page is too large|Unable to capture screenshot/i;
/** How long one screenshot may take before the page counts as one that cannot be pictured. */
const SCREENSHOT_TIMEOUT_MS = 20_000;

class ScreenshotTimeoutError extends Error {}

/**
 * A full-page screenshot of what the page shows, never a blank one. Headless
 * Chromium sometimes returns a frame it has not painted yet: a blank page over
 * a document full of text (a Google Site captured right after its embedded
 * kit navigated), or over frames that have not painted yet (a wrapper whose
 * only content is a full-screen frame of another site, which nests its own
 * frames, production case 385161350663380482). The picture is taken once the
 * page's frames settled (`settleFrames`); while any frame shows text or
 * embeds content but the picture is blank, wait for the next frames to paint
 * and capture again, up to `SCREENSHOT_PAINT_WAIT_MS`. A page that pictures
 * blank after all has no picture: one flat colour shows a reader nothing, and
 * its MHTML and text remain the evidence.
 */
/**
 * Whether the entire document already fits inside the unscrolled viewport.
 * Chromium's `Page.captureScreenshot` with `captureBeyondViewport: true`
 * temporarily sets `view_size` to `1×1` (`crbug.com/40727379`) and fires
 * `window` `resize` events, which trips anti-DevTools scripts checking
 * `outerWidth - innerWidth > 160` (production cases 386642078861365249 &
 * 385908436119851012). Skipping `captureBeyondViewport` when the page
 * already fits captures the exact same full page with zero resize events.
 */
/** How long a lightweight viewport or animation-frame probe may take before falling back (avoids Puppeteer's 180s protocolTimeout). */
const VIEWPORT_CHECK_TIMEOUT_MS = 2_000;

async function fitsInViewport(page: Page): Promise<boolean> {
	return raceTimeout(
		page.evaluate(() => {
			const root = document.documentElement;
			const body = document.body;
			if (!root || !(window.innerWidth > 0) || !(window.innerHeight > 0)) return false;
			if (window.scrollX !== 0 || window.scrollY !== 0) return false;
			const scrollWidth = Math.max(root.scrollWidth, body?.scrollWidth ?? 0);
			const scrollHeight = Math.max(root.scrollHeight, body?.scrollHeight ?? 0);
			return scrollWidth <= window.innerWidth && scrollHeight <= window.innerHeight;
		}),
		VIEWPORT_CHECK_TIMEOUT_MS,
		() => new Error("viewport size check timed out"),
	).then((fits) => fits === true, () => false);
}

export async function capturePaintedScreenshot(page: Page, timeoutMs = SCREENSHOT_TIMEOUT_MS, paintWaitMs = SCREENSHOT_PAINT_WAIT_MS): Promise<Uint8Array | undefined> {
	const deadline = Date.now() + paintWaitMs;
	await settleFrames(page, deadline);
	let fullPage = !(await fitsInViewport(page));
	const capture = async (): Promise<Uint8Array | undefined> => {
		const shot = page.screenshot({ fullPage, captureBeyondViewport: fullPage, type: "png" });
		try {
			return await raceTimeout(shot, timeoutMs, () => new ScreenshotTimeoutError());
		} catch (error) {
			if (error instanceof ScreenshotTimeoutError) {
				// The hung call may still settle later; nobody is waiting for it.
				void shot.catch(() => undefined);
				if (fullPage) {
					console.warn(`Full-page screenshot of ${page.url()} did not answer within ${timeoutMs / 1000}s; its viewport is pictured instead.`);
					fullPage = false;
					return capture();
				}
				console.warn(`Screenshot of ${page.url()} did not answer within ${timeoutMs / 1000}s; captured without one.`);
				return undefined;
			}
			if (fullPage && PAGE_TOO_LARGE.test(errorText(error))) {
				console.warn(`Screenshot of ${page.url()} refused (${errorText(error)}); its viewport is pictured instead.`);
				fullPage = false;
				return capture();
			}
			if (UNPICTURABLE_PAGE.test(errorText(error))) {
				console.warn(`Screenshot of ${page.url()} refused (${errorText(error)}); captured without one.`);
				return undefined;
			}
			throw error;
		}
	};
	let screenshot = await capture();
	for (let attempt = 1; screenshot && await isBlankCapture(Buffer.from(screenshot)); attempt++) {
		if (Date.now() >= deadline || !drawsContent(await shownFrames(page))) {
			console.warn(`Screenshot of ${page.url()} stayed blank; captured without one.`);
			return undefined;
		}
		await raceTimeout(
			page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
			Math.min(VIEWPORT_CHECK_TIMEOUT_MS, Math.max(100, deadline - Date.now())),
			() => new Error("animation frame wait timed out"),
		).catch(() => undefined);
		await sleep(Math.min(250 * attempt, MAX_PAINT_RETRY_PAUSE_MS, Math.max(0, deadline - Date.now())));
		screenshot = await capture();
	}
	return screenshot;
}

