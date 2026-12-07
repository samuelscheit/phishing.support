import { describe, expect, test } from "bun:test";
import type { Page } from "rebrowser-puppeteer-core";
import sharp from "sharp";

import { capturePaintedScreenshot } from "./screenshot";

async function nonBlankPng(): Promise<Uint8Array> {
	const box = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#000000" } }).png().toBuffer();
	return sharp({ create: { width: 100, height: 100, channels: 3, background: "#ffffff" } })
		.composite([{ input: box, left: 10, top: 10 }])
		.png()
		.toBuffer();
}

function fakePage(screenshot: (options: { fullPage?: boolean; captureBeyondViewport?: boolean }) => Promise<Uint8Array>, fitsViewport = false): Page {
	return {
		url: () => "https://app.centripe.com/register",
		screenshot: screenshot as Page["screenshot"],
		evaluate: async () => fitsViewport,
	} as unknown as Page;
}

describe("capturePaintedScreenshot", () => {
	test("falls back to a viewport screenshot when full-page capture fails with Unable to capture screenshot", async () => {
		const png = await nonBlankPng();
		const calls: Array<boolean | undefined> = [];
		const page = fakePage(async (options) => {
			calls.push(options.fullPage);
			if (options.fullPage) throw new Error("Protocol error (Page.captureScreenshot): Unable to capture screenshot");
			return png;
		});
		const captured = await capturePaintedScreenshot(page);
		expect(calls).toEqual([true, false]);
		expect(captured).toEqual(png);
	});

	test("returns undefined when both full-page and viewport fail with Unable to capture screenshot", async () => {
		const calls: Array<boolean | undefined> = [];
		const page = fakePage(async (options) => {
			calls.push(options.fullPage);
			throw new Error("Protocol error (Page.captureScreenshot): Unable to capture screenshot");
		});
		expect(await capturePaintedScreenshot(page)).toBeUndefined();
		expect(calls).toEqual([true, false]);
	});

	test("rethrows real browser disconnect errors instead of swallowing them", async () => {
		const page = fakePage(async () => {
			throw new Error("Protocol error (Page.captureScreenshot): Target closed");
		});
		await expect(capturePaintedScreenshot(page)).rejects.toThrow("Target closed");
	});

	test("uses viewport capture without captureBeyondViewport when the document already fits the viewport", async () => {
		// Avoids Chromium's crbug.com/40727379 1×1 temporary resize and window resize event
		// that trips anti-DevTools outerWidth - innerWidth checks (production cases 386642078861365249 & 385908436119851012).
		const png = await nonBlankPng();
		const calls: Array<{ fullPage?: boolean; captureBeyondViewport?: boolean }> = [];
		const page = fakePage(async (options) => {
			calls.push({ fullPage: options.fullPage, captureBeyondViewport: options.captureBeyondViewport });
			return png;
		}, true);
		const captured = await capturePaintedScreenshot(page);
		expect(calls).toEqual([{ fullPage: false, captureBeyondViewport: false }]);
		expect(captured).toEqual(png);
	});

	test("does not hang when fitsInViewport's page.evaluate stalls on a navigating tab", async () => {
		const png = await nonBlankPng();
		const calls: Array<boolean | undefined> = [];
		const page = {
			url: () => "https://wassimbala40-pixel.github.io/fb/",
			frames: () => [],
			screenshot: async (options: { fullPage?: boolean }) => {
				calls.push(options.fullPage);
				return png;
			},
			evaluate: () => new Promise(() => undefined),
		} as unknown as Page;
		const started = Date.now();
		const captured = await capturePaintedScreenshot(page, 1_000, 100);
		expect(Date.now() - started).toBeLessThan(4_000);
		expect(calls).toEqual([true]);
		expect(captured).toEqual(png);
	});

	test("falls back to a viewport screenshot when full-page capture times out", async () => {
		const png = await nonBlankPng();
		const calls: Array<boolean | undefined> = [];
		const page = fakePage(async (options) => {
			calls.push(options.fullPage);
			if (options.fullPage) return new Promise(() => undefined);
			return png;
		});
		const captured = await capturePaintedScreenshot(page, 60, 100);
		expect(calls).toEqual([true, false]);
		expect(captured).toEqual(png);
	});

	test("returns undefined when both full-page and viewport captures time out", async () => {
		const calls: Array<boolean | undefined> = [];
		const page = fakePage(async (options) => {
			calls.push(options.fullPage);
			return new Promise(() => undefined);
		});
		const captured = await capturePaintedScreenshot(page, 60, 100);
		expect(calls).toEqual([true, false]);
		expect(captured).toBeUndefined();
	});
});
