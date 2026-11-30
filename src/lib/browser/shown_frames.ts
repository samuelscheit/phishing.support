import type { Frame, Page } from "rebrowser-puppeteer-core";

import { raceTimeout } from "../util/async";
import { sleep } from "../util/sleep";

/**
 * What one frame of a page shows a visitor: its visible text, the values
 * typed or chosen into its fields, and whether it embeds content that paints
 * on its own (a frame, an image, a canvas, a video). A frame inside the page
 * has `area`: the share of the page's viewport its element covers.
 */
export type ShownFrame = { text: string; fields: string[]; embeds: boolean; area?: number };

/** How long one frame may take to answer; a frame that is still loading is read as showing nothing yet. */
const FRAME_READ_TIMEOUT_MS = 2_000;
/** Visible text kept per frame: enough to tell one state of a page from the next. */
const MAX_FRAME_TEXT = 20_000;

/**
 * What every frame of the page shows, the main frame first, cross-site
 * frames (their own processes) and frames nested in them included: a site
 * that is only a full-screen frame of another (an Apps Script app, a site
 * builder's embed) shows everything in those. A frame that cannot be read
 * (detached, still loading) is left out.
 */
export async function shownFrames(page: Page): Promise<ShownFrame[]> {
	const frames = page.frames().filter((frame) => !frame.detached);
	const read = await Promise.all(frames.map((frame) => raceTimeout(readFrame(frame), FRAME_READ_TIMEOUT_MS, () => new Error("the frame did not answer")).catch(() => undefined)));
	const viewport = read[0]?.viewport;
	return read.flatMap((frame) => {
		if (!frame) return [];
		const { box, viewport: _viewport, ...shown } = frame;
		return [box && viewport ? { ...shown, area: (box.width * box.height) / (viewport.width * viewport.height) } : shown];
	});
}

/** A frame as read: what it shows, its viewport, and for a frame inside the page its element's box. */
type FrameRead = Omit<ShownFrame, "area"> & { viewport: { width: number; height: number }; box?: { width: number; height: number } };

async function readFrame(frame: Frame): Promise<FrameRead> {
	const shown = await frame.evaluate((maxText) => ({
		text: (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, maxText),
		fields: [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input:not([type=hidden]), textarea, select")]
			.map((field) => (field instanceof HTMLInputElement && (field.type === "checkbox" || field.type === "radio") ? String(field.checked) : field.value)),
		embeds: document.querySelector("iframe, frame, embed, object, canvas, img, svg, video") !== null,
		viewport: { width: innerWidth, height: innerHeight },
	}), MAX_FRAME_TEXT);
	if (!frame.parentFrame()) return shown;
	// The frame's element as the page lays it out; a frame hidden or detached meanwhile covers nothing.
	const element = await frame.frameElement().catch(() => null);
	const box = await element?.boundingBox().catch(() => null);
	await element?.dispose().catch(() => undefined);
	return { ...shown, box: box ?? { width: 0, height: 0 } };
}

/** Whether the page has anything to paint: text in any frame, or content a frame embeds. */
export function drawsContent(frames: readonly ShownFrame[]): boolean {
	return frames.some((frame) => frame.text.length > 0 || frame.embeds);
}

/** A frame covering this share of the viewport is the page a visitor looks at: while it is empty, the page has not painted. */
const PAGE_SIZED_FRAME_AREA = 0.25;
/** How often a page whose frames still change is read again. */
const FRAME_SETTLE_POLL_MS = 250;

/**
 * Wait, until `deadline` at most, for the page's frames to show what they
 * load: no page-sized frame left empty (an app a wrapper loads into a
 * full-screen frame, which fills it seconds after the wrapper loaded:
 * production case 385161350663380482), and the text of every frame the same
 * on two reads in a row (a script still building the page).
 */
export async function settleFrames(page: Page, deadline: number): Promise<void> {
	let previous: string | undefined;
	for (;;) {
		const frames = await shownFrames(page).catch(() => []);
		const shown = JSON.stringify(frames.map(({ text, embeds }) => [text, embeds]));
		const empty = frames.some((frame) => (frame.area ?? 0) >= PAGE_SIZED_FRAME_AREA && !frame.text && !frame.embeds);
		if ((!empty && shown === previous) || Date.now() >= deadline) return;
		previous = shown;
		await sleep(Math.min(FRAME_SETTLE_POLL_MS, Math.max(0, deadline - Date.now())));
	}
}
