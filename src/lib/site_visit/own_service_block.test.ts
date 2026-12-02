import { describe, expect, test } from "bun:test";

import { ClipboardRecorder } from "../browser/clipboard";
import { chromiumAvailable, launchTestChromium } from "../browser/task/test_helpers";
import { startSiteRecording } from "./visit";

describe.skipIf(!chromiumAvailable)("own-service network block in a real browser", () => {
	test("blocks a visited page from fetching, posting, or opening a tab to phishing.support with ERR_BLOCKED_BY_CLIENT", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response(
				`<!DOCTYPE html><html><body><a id="open" href="https://phishing.support/abuse-reporting" target="_blank">open</a></body></html>`,
				{ headers: { "content-type": "text/html; charset=utf-8" } },
			),
		});
		const browser = await launchTestChromium();
		try {
			const [page] = await browser.defaultBrowserContext().pages();
			const tab = page ?? await browser.newPage();
			const blockedErrors: Array<{ url?: string; errorText: string; blockedReason?: string }> = [];
			const requestUrls = new Map<string, string>();
			const recording = await startSiteRecording({
				browser,
				page: tab,
				userAgentOverride: { userAgent: "TestAgent/1.0" },
				clipboard: new ClipboardRecorder(),
				tabSetup: (opened) => {
					opened.session.on("Network.requestWillBeSent", (event: { requestId: string; request: { url: string } }) => {
						requestUrls.set(event.requestId, event.request.url);
					});
					opened.session.on("Network.loadingFailed", (event: { requestId: string; errorText: string; blockedReason?: string }) => {
						blockedErrors.push({ url: requestUrls.get(event.requestId), errorText: event.errorText, blockedReason: event.blockedReason });
					});
				},
			});
			try {
				await tab.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: "domcontentloaded" });
				const fetchResult = await tab.evaluate(async () => {
					const results: string[] = [];
					for (const target of ["https://phishing.support/api/submissions/website", "https://mail.phishing.support/"]) {
						try {
							await fetch(target, { method: "POST", body: "{}" });
							results.push("reached");
						} catch (error) {
							results.push(error instanceof Error ? error.message : String(error));
						}
					}
					return results;
				});
				expect(fetchResult.every((entry) => entry !== "reached")).toBeTrue();

				// Opening a new tab targeting phishing.support must also be blocked before it can reach the server.
				await tab.click("#open");
				await recording.tabs.settled(3_000);
				await new Promise((resolve) => setTimeout(resolve, 500));

				const blockedApex = blockedErrors.filter((entry) => entry.url?.includes("phishing.support"));
				expect(blockedApex.length).toBeGreaterThanOrEqual(3);
				for (const entry of blockedApex) {
					expect(entry.blockedReason === "inspector" || entry.errorText === "net::ERR_BLOCKED_BY_CLIENT").toBeTrue();
				}
			} finally {
				await recording.stop();
			}
		} finally {
			await browser.close();
			server.stop(true);
		}
	}, 30_000);
});
