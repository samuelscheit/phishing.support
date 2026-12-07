import { describe, expect, test } from "bun:test";

import { chromiumAvailable, launchTestChromium } from "../browser/task/test_helpers";
import { documentAddress, documentSite, tabDocument, unvisitableDocument } from "./tab_document";

describe("a tab's document the agent may act on", () => {
	test("is a page the site served from its http(s) address, or a document the page made in the browser on an http(s) origin", () => {
		expect(unvisitableDocument({ url: "https://phish.example/", origin: "https://phish.example" })).toBeUndefined();
		expect(unvisitableDocument({ url: "http://phish.example:8080/a?b#c", origin: "http://phish.example:8080" })).toBeUndefined();
		// A CSP `sandbox` header makes the origin opaque, but the site served the page from its own address.
		expect(unvisitableDocument({ url: "https://phish.example/", origin: "null" })).toBeUndefined();
		// Kits that build their page in the browser (production case 381783517136165791 smuggled it in as a blob).
		expect(unvisitableDocument({ url: "blob:https://solatclock.com/d23bb6f3-711d-487f-a2bb-308e4305ce77#", origin: "https://solatclock.com" })).toBeUndefined();
		expect(unvisitableDocument({ url: "about:blank", origin: "https://phish.example" })).toBeUndefined();
		expect(unvisitableDocument({ url: "about:srcdoc", origin: "https://phish.example" })).toBeUndefined();
	});

	test("never has credentials, a local file, Chromium's error page or another scheme, whatever origin it claims", () => {
		for (const origin of ["https://phish.example", "null", "file://"]) {
			expect(unvisitableDocument({ url: "https://user:pass@phish.example/", origin })).toBe("an address with credentials");
			expect(unvisitableDocument({ url: "https://user@phish.example/", origin })).toBe("an address with credentials");
			expect(unvisitableDocument({ url: "file:///etc/passwd", origin })).toBe("a local file");
			expect(unvisitableDocument({ url: "chrome-error://chromewebdata/", origin })).toBe("Chromium's error page (its navigation failed)");
			expect(unvisitableDocument({ url: "data:text/html,<h1>Sign in</h1>", origin })).toBe("an opaque data: document");
			expect(unvisitableDocument({ url: "chrome://settings/", origin })).toBe("a chrome: document");
			expect(unvisitableDocument({ url: "javascript:alert(1)", origin })).toBe("a javascript: document");
		}
		expect(unvisitableDocument({ url: "not a url", origin: "https://phish.example" })).toBe("a document without a valid address");
	});

	test("is not a browser-made document on an opaque or non-web origin, nor one whose origin is not an exact http(s) serialization", () => {
		expect(unvisitableDocument({ url: "blob:null/2f1d", origin: "null" })).toBe("an opaque blob: document");
		expect(unvisitableDocument({ url: "blob:file:///2f1d", origin: "file://" })).toBe("an opaque blob: document");
		expect(unvisitableDocument({ url: "about:blank#kit", origin: "null" })).toBe("an opaque about:blank document");
		expect(unvisitableDocument({ url: "about:srcdoc", origin: "null" })).toBe("an opaque about:srcdoc document");
		expect(unvisitableDocument({ url: "about:blank", origin: "https://phish.example/" })).toBe("an opaque about:blank document");
		expect(unvisitableDocument({ url: "about:blank", origin: "https://user:pass@phish.example" })).toBe("an opaque about:blank document");
		expect(unvisitableDocument({ url: "about:blank", origin: "ftp://phish.example" })).toBe("an opaque about:blank document");
	});

	test("is never Phishing Support's own site or a browser-made document on its origin", () => {
		expect(unvisitableDocument({ url: "https://phishing.support/abuse-reporting", origin: "https://phishing.support" })).toBe("Phishing Support's own site");
		expect(unvisitableDocument({ url: "https://sub.phishing.support/path", origin: "null" })).toBe("Phishing Support's own site");
		expect(unvisitableDocument({ url: "blob:https://phishing.support/2f1d", origin: "https://phishing.support" })).toBe("Phishing Support's own site");
		expect(unvisitableDocument({ url: "about:blank", origin: "https://phishing.support" })).toBe("Phishing Support's own site");
		expect(documentSite({ url: "https://phishing.support/", origin: "https://phishing.support" })).toBeUndefined();
		expect(documentAddress({ url: "https://phishing.support/abuse-reporting", origin: "https://phishing.support" }, "https://phish.example/")).toBeUndefined();
	});

	test("belongs to the site of its address when the site served it, else to its origin", () => {
		expect(documentSite({ url: "https://phish.example/a", origin: "null" })).toBe("https://phish.example");
		expect(documentSite({ url: "about:blank", origin: "https://phish.example" })).toBe("https://phish.example");
		expect(documentSite({ url: "data:text/html,x", origin: "https://phish.example" })).toBeUndefined();
		expect(documentSite({ url: "about:blank", origin: "null" })).toBeUndefined();
	});
});

describe("the address a captured document stands for", () => {
	const loaded = "https://phish.example/wp-blog.html";

	test("is its own when the site served it, sandboxed or not", () => {
		expect(documentAddress({ url: "https://phish.example/next", origin: "https://phish.example" }, loaded)).toBe("https://phish.example/next");
		expect(documentAddress({ url: "https://other.example/", origin: "null" }, loaded)).toBe("https://other.example/");
	});

	test("is the loaded page for a document the page made in the browser on that page's origin", () => {
		expect(documentAddress({ url: "blob:https://phish.example/2f1d", origin: "https://phish.example" }, loaded)).toBe(loaded);
		expect(documentAddress({ url: "about:blank", origin: "https://phish.example" }, loaded)).toBe(loaded);
	});

	test("is none for a document of another origin, an opaque one, an error page, a local file or credentials", () => {
		expect(documentAddress({ url: "about:blank", origin: "https://other.example" }, loaded)).toBeUndefined();
		// An opaque document never matches, however its origin compares.
		expect(documentAddress({ url: "blob:null/2f1d", origin: "null" }, "blob:null/2f1d")).toBeUndefined();
		expect(documentAddress({ url: "about:blank", origin: "null" }, loaded)).toBeUndefined();
		expect(documentAddress({ url: "data:text/html,x", origin: "https://phish.example" }, loaded)).toBeUndefined();
		expect(documentAddress({ url: "chrome-error://chromewebdata/", origin: "https://phish.example" }, loaded)).toBeUndefined();
		expect(documentAddress({ url: "file:///etc/passwd", origin: "https://phish.example" }, loaded)).toBeUndefined();
		expect(documentAddress({ url: "https://user:pass@phish.example/", origin: "https://phish.example" }, loaded)).toBeUndefined();
	});

	test("falls back to the tab's address when CDP stalls mid-navigation instead of hanging for Puppeteer's 180s protocolTimeout", async () => {
		let detached = false;
		const hungPage = {
			url: () => "https://wassimbala40-pixel.github.io/fb/",
			target: () => ({
				_targetId: "T1",
				createCDPSession: async () => ({
					send: () => new Promise(() => undefined),
					detach: async () => { detached = true; },
				}),
			}),
		} as unknown as Parameters<typeof tabDocument>[0];
		const started = Date.now();
		expect(await tabDocument(hungPage, 50)).toEqual({
			url: "https://wassimbala40-pixel.github.io/fb/",
			origin: "https://wassimbala40-pixel.github.io",
		});
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(detached).toBe(true);
	});
});

/** A page that forges `origin` as `forged` and flags any read of `self` or `origin` in `window.probed`. */
const forging = (forged: string) => `<script>
window.probed = [];
Object.defineProperty(window, "origin", { get() { window.probed.push("origin"); return ${JSON.stringify(forged)}; }, configurable: true });
Object.defineProperty(window, "self", { get() { window.probed.push("self"); return window; }, configurable: true });
</script><h1>Sign in</h1>`;

describe.skipIf(!chromiumAvailable)("a tab's document, read in a real browser", () => {
	test("is its real address and origin, whatever the page forges in its own world, and the page never sees it read", async () => {
		const server = Bun.serve({ port: 0, fetch: () => new Response(forging("https://bank.example"), { headers: { "content-type": "text/html" } }) });
		const browser = await launchTestChromium();
		try {
			const page = await browser.newPage();
			// The page's own world believes the forgery.
			await page.goto(`http://localhost:${server.port}/`);
			expect(await page.evaluate(() => window.origin)).toBe("https://bank.example");
			expect(await tabDocument(page)).toEqual({ url: `http://localhost:${server.port}/`, origin: `http://localhost:${server.port}` });
			// A data: page that claims the site's origin is still opaque (only the browser itself may open one at the top).
			const data = `data:text/html,${encodeURIComponent(forging(`http://localhost:${server.port}`))}`;
			await page.goto(data);
			const shown = await tabDocument(page);
			expect(shown).toEqual({ url: data, origin: "null" });
			expect(unvisitableDocument(shown)).toBe("an opaque data: document");
			expect(await page.evaluate(() => (window as unknown as { probed: string[] }).probed)).toEqual([]);
		} finally {
			await browser.close();
			server.stop(true);
		}
	}, 60_000);

	test("of a closed tab is judged by its address, without throwing", async () => {
		const browser = await launchTestChromium();
		try {
			const page = await browser.newPage();
			await page.goto("about:blank");
			await page.close();
			expect(await tabDocument(page)).toEqual({ url: "about:blank", origin: "null" });
		} finally {
			await browser.close();
		}
	}, 60_000);
});
