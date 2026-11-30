import type { Page } from "rebrowser-puppeteer-core";

import { raceTimeout } from "../util/async";

/**
 * What one frame of a page shows a visitor: its visible text, the values
 * typed or chosen into its fields, and whether it embeds content that paints
 * on its own (a frame, an image, a canvas, a video).
 */
export type ShownFrame = { text: string; fields: string[]; embeds: boolean };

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
	const read = await Promise.all(frames.map((frame) => raceTimeout(
		frame.evaluate((maxText) => ({
			text: (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, maxText),
			fields: [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input:not([type=hidden]), textarea, select")]
				.map((field) => (field instanceof HTMLInputElement && (field.type === "checkbox" || field.type === "radio") ? String(field.checked) : field.value)),
			embeds: document.querySelector("iframe, frame, embed, object, canvas, img, svg, video") !== null,
		}), MAX_FRAME_TEXT),
		FRAME_READ_TIMEOUT_MS,
		() => new Error("the frame did not answer"),
	).catch(() => undefined)));
	return read.filter((frame): frame is ShownFrame => frame !== undefined);
}

/** Whether the page has anything to paint: text in any frame, or content a frame embeds. */
export function drawsContent(frames: readonly ShownFrame[]): boolean {
	return frames.some((frame) => frame.text.length > 0 || frame.embeds);
}
