import { describe, expect, test } from "bun:test";

import { BrowserUnavailableError, isBrowserUnavailable, type FabricEgress } from "../../browser/fabric";
import { BrowserInfrastructureError, isBrowserInfrastructureFailure, WebsiteCaptureFailedError, WebsiteHostOfflineError } from "./errors";
import { archiveBrowserFixture, fast, responseForNavigation, firstPage } from "./test_fixture";

test("a navigation failure over the residential exit and Tor is retried from the server's direct exit", async () => {
	const url = "https://www8-receitafazendagerador.com/Aplicacao/Mei/pgmei.app";
	const fixture = archiveBrowserFixture({
		pageUrl: url,
		goto: async ({ egress }) => {
			if (egress !== "reporting") throw new Error(`net::ERR_TIMED_OUT at ${url}`);
			return responseForNavigation(url, 200, { contentType: "text/html" });
		},
	});

	const archive = await firstPage({ url }, { ...fast, getBrowser: fixture.getBrowser });

	expect(fixture.leasedEgress).toEqual(["residential", "phishing", "reporting"]);
	expect(fixture.closeCount).toBe(3);
	expect(fixture.captureSnapshotCount).toBe(1);
	expect(archive.url).toBe(url);
	expect(archive.route).toBe("server IP");
});

test("a page the residential exit reaches is captured from it, and Tor and the server IP are never leased", async () => {
	const fixture = archiveBrowserFixture();

	const archive = await firstPage({ url: "https://example.test/" }, { ...fast, getBrowser: fixture.getBrowser });

	expect(fixture.leasedEgress).toEqual(["residential"]);
	expect(archive.egress).toBe("residential");
	expect(archive.cloaking).toBeUndefined();
});

test("an offline residential exit hands the capture to Tor", async () => {
	const fixture = archiveBrowserFixture();
	const getBrowser: typeof fixture.getBrowser = async (egress) => {
		if (egress === "residential") throw new Error("residential exit is offline");
		return fixture.getBrowser(egress);
	};

	const archive = await firstPage({ url: "https://example.test/" }, { ...fast, getBrowser });

	expect(archive.egress).toBe("phishing");
	expect(archive.route).toBe("Tor exit");
	expect(archive.cloaking).toBeUndefined();
});

test("website capture reports the navigation failure of every egress, including the residential exit, and closes each lease", async () => {
	const fixture = archiveBrowserFixture({
		goto: async () => { throw new Error("Navigation timeout of 30000 ms exceeded"); },
	});

	await expect(firstPage(
		{ url: "https://example.test/" },
		{ ...fast, getBrowser: fixture.getBrowser },
	)).rejects.toThrow("Failed to load page: Navigation timeout of 30000 ms exceeded via residential exit; Navigation timeout of 30000 ms exceeded via Tor exit; Navigation timeout of 30000 ms exceeded via server IP");
	expect(fixture.leasedEgress).toEqual(["residential", "phishing", "reporting"]);
	expect(fixture.screenshotCount).toBe(0);
	expect(fixture.captureSnapshotCount).toBe(0);
	expect(fixture.closeCount).toBe(3);
});

test("a failure after the page loaded over Tor is not retried on another egress", async () => {
	const fixture = archiveBrowserFixture({ goto: async ({ egress, url }) => {
		if (egress === "residential") throw new Error(`net::ERR_CONNECTION_CLOSED at ${url}`);
		return responseForNavigation(url, 200, { contentType: "text/html" });
	} });
	const getBrowser: typeof fixture.getBrowser = async (egress) => {
		const browser = await fixture.getBrowser(egress);
		const context = browser.defaultBrowserContext();
		const newPage = context.newPage.bind(context);
		context.newPage = async () => Object.assign(await newPage(), { screenshot: async () => { throw new Error("Protocol error (Page.captureScreenshot)"); } });
		return Object.assign(browser, { defaultBrowserContext: () => context });
	};

	await expect(firstPage({ url: "https://example.test/" }, { ...fast, getBrowser })).rejects.toThrow("Protocol error (Page.captureScreenshot)");
	expect(fixture.leasedEgress).toEqual(["residential", "phishing"]);
	expect(fixture.closeCount).toBe(2);
});

test("any failure of the residential exit, even after the page loaded, falls through to Tor", async () => {
	const fixture = archiveBrowserFixture();
	const getBrowser: typeof fixture.getBrowser = async (egress) => {
		const browser = await fixture.getBrowser(egress);
		if (egress !== "residential") return browser;
		const context = browser.defaultBrowserContext();
		const newPage = context.newPage.bind(context);
		context.newPage = async () => Object.assign(await newPage(), { screenshot: async () => { throw new Error("Protocol error (Page.captureScreenshot)"); } });
		return Object.assign(browser, { defaultBrowserContext: () => context });
	};

	const archive = await firstPage({ url: "https://example.test/" }, { ...fast, getBrowser });

	expect(archive.egress).toBe("phishing");
	expect(fixture.leasedEgress).toEqual(["residential", "phishing"]);
	expect(fixture.closeCount).toBe(2);
});

test("browser-service failures are told apart from a site that cannot be reached", async () => {
	const unavailable = archiveBrowserFixture();
	const relayDown = async () => { throw Object.assign(new Event("error"), { message: "Unexpected server response: 503" }); };
	const relayError = await firstPage({ url: "https://example.test/" }, { ...fast, getBrowser: relayDown }).then(() => undefined, (error: unknown) => error);
	expect(relayError).toBeInstanceOf(BrowserInfrastructureError);
	expect((relayError as Error).message).toBe("Browser service unavailable: Unexpected server response: 503");
	expect(isBrowserInfrastructureFailure(relayError)).toBe(true);
	expect(unavailable.leasedEgress).toEqual([]);

	// A browser that closes during navigation is the service's fault, not the site's.
	const closed = archiveBrowserFixture({ goto: async () => { throw new Error("Protocol error (Page.navigate): Target closed"); } });
	const closedError = await firstPage({ url: "https://example.test/" }, { ...fast, getBrowser: closed.getBrowser }).then(() => undefined, (error: unknown) => error);
	expect(isBrowserInfrastructureFailure(closedError)).toBe(true);
	expect(closed.leasedEgress).toEqual(["residential", "phishing"]);
	// A frame the browser dropped under the capture (production case 383429267624562688's sampled visit).
	expect(isBrowserInfrastructureFailure(new Error("Attempted to use detached Frame 'F312968E370A7BA0C31894A079BFC237'."))).toBe(true);

	// A site that answers no route is final, even when a route's reason mentions a closed connection.
	const blocked = archiveBrowserFixture({ goto: async () => { throw new Error("net::ERR_CONNECTION_CLOSED at https://example.test/"); } });
	const blockedError = await firstPage({ url: "https://example.test/" }, { ...fast, getBrowser: blocked.getBrowser }).then(() => undefined, (error: unknown) => error);
	expect(blockedError).toBeInstanceOf(WebsiteCaptureFailedError);
	expect(isBrowserInfrastructureFailure(blockedError)).toBe(false);
	expect(blocked.leasedEgress).toEqual(["residential", "phishing", "reporting"]);
});

describe("a host no exit can reach", () => {
	const url = "https://login.gone-kit.example/verify";
	const tunnelFailing = () => archiveBrowserFixture({ goto: async () => { throw new Error(`net::ERR_TUNNEL_CONNECTION_FAILED at ${url}`); } });

	test("is offline when every exit's proxy failed to tunnel and public DNS confirms its name does not exist", async () => {
		const fixture = tunnelFailing();
		const asked: string[] = [];
		const failure = await firstPage({ url }, { ...fast, getBrowser: fixture.getBrowser, confirmHostNxdomain: async (hostname) => { asked.push(hostname); return true; } }).catch((error) => error);
		expect(failure).toBeInstanceOf(WebsiteHostOfflineError);
		expect(failure.cause).toBeInstanceOf(WebsiteCaptureFailedError);
		expect(asked).toEqual(["login.gone-kit.example"]);
		expect(fixture.leasedEgress).toEqual(["residential", "phishing", "reporting"]);
		expect(fixture.closeCount).toBe(3);
	});

	test("is only unreachable while its name still resolves, or when any exit failed otherwise", async () => {
		const resolving = tunnelFailing();
		await expect(firstPage({ url }, { ...fast, getBrowser: resolving.getBrowser, confirmHostNxdomain: async () => false })).rejects.toBeInstanceOf(WebsiteCaptureFailedError);

		const asked: string[] = [];
		const mixed = archiveBrowserFixture({ goto: async ({ egress }) => { throw new Error(egress === "phishing" ? "net::ERR_TIMED_OUT" : `net::ERR_TUNNEL_CONNECTION_FAILED at ${url}`); } });
		const failure = await firstPage({ url }, { ...fast, getBrowser: mixed.getBrowser, confirmHostNxdomain: async (hostname) => { asked.push(hostname); return true; } }).catch((error) => error);
		expect(failure).toBeInstanceOf(WebsiteCaptureFailedError);
		expect(failure).not.toBeInstanceOf(WebsiteHostOfflineError);
		// A timeout says the host may exist: DNS is not asked.
		expect(asked).toEqual([]);
	});

	test("an offline residential exit does not mask an NXDOMAIN host when Tor and direct both fail to tunnel", async () => {
		const fixture = archiveBrowserFixture({
			goto: async ({ egress }) => {
				throw new Error(egress === "residential" ? "net::ERR_PROXY_CONNECTION_FAILED" : `net::ERR_TUNNEL_CONNECTION_FAILED at ${url}`);
			},
		});
		const asked: string[] = [];
		const failure = await firstPage({ url }, { ...fast, getBrowser: fixture.getBrowser, confirmHostNxdomain: async (hostname) => { asked.push(hostname); return true; } }).catch((error) => error);
		expect(failure).toBeInstanceOf(WebsiteHostOfflineError);
		expect(asked).toEqual(["login.gone-kit.example"]);
	});

	test("a cancelled visit stops between exits and is not reported offline", async () => {
		const controller = new AbortController();
		const fixture = archiveBrowserFixture({ goto: async () => { controller.abort(new Error("the case was cancelled")); throw new Error(`net::ERR_TUNNEL_CONNECTION_FAILED at ${url}`); } });
		let asked = 0;
		await expect(firstPage({ url, signal: controller.signal }, { ...fast, getBrowser: fixture.getBrowser, confirmHostNxdomain: async () => { asked++; return true; } })).rejects.toThrow("the case was cancelled");
		expect(fixture.leasedEgress).toEqual(["residential"]);
		expect(fixture.closeCount).toBe(1);
		expect(asked).toBe(0);
	});
});

describe("a route no browser was free for", () => {
	const url = "https://api.zc3dw.xyz/";
	const busy = () => new BrowserUnavailableError(new Error("all 3 browser leases of this process stayed busy for 120 s"));
	/** No browser for the residential exit; Tor and the server IP answer as `others` says. */
	function visit(others: (egress: FabricEgress) => Promise<ReturnType<typeof responseForNavigation>>, nxdomain = false) {
		const fixture = archiveBrowserFixture({ pageUrl: url, goto: async ({ egress }) => others(egress) });
		const getBrowser: typeof fixture.getBrowser = async (egress) => {
			if (egress === "residential") throw busy();
			return fixture.getBrowser(egress);
		};
		return { fixture, result: firstPage({ url }, { ...fast, getBrowser, confirmHostNxdomain: async () => nxdomain }) };
	}

	test("leaves the visit waiting for a browser when the other routes fail: the site was not tried from there (cases 394107869550615551, 394107623118478323)", async () => {
		for (const failure of ["net::ERR_TUNNEL_CONNECTION_FAILED", "Navigation timeout of 30000 ms exceeded"]) {
			const { fixture, result } = visit(async () => { throw new Error(failure); });
			const error = await result.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(WebsiteCaptureFailedError);
			expect(isBrowserUnavailable(error)).toBeTrue();
			expect((error as Error).message).toContain("stayed busy for 120 s");
			expect(fixture.leasedEgress).toEqual(["phishing", "reporting"]);
		}
	});

	test("does not hold up a site another route reaches", async () => {
		const archive = await visit(async () => responseForNavigation(url, 200, { contentType: "text/html" })).result;
		expect(archive.egress).toBe("phishing");
	});

	test("changes nothing about a host that is gone from DNS: no browser would reach it", async () => {
		const error = await visit(async () => { throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED"); }, true).result.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(WebsiteHostOfflineError);
		expect(isBrowserUnavailable(error)).toBeFalse();
	});

	test("is told apart from an exit that is down or a site that cannot be reached, which end the visit", async () => {
		const fixture = archiveBrowserFixture({ pageUrl: url, goto: async () => { throw new Error("net::ERR_PROXY_CONNECTION_FAILED"); } });
		const error = await firstPage({ url }, { ...fast, getBrowser: fixture.getBrowser, confirmHostNxdomain: async () => false }).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(WebsiteCaptureFailedError);
		expect(isBrowserUnavailable(error)).toBeFalse();
	});
});
