import { describe, expect, test } from "bun:test";

import { BrowserUnavailableError } from "../../browser/fabric";
import { BrowserInfrastructureError, isBrowserInfrastructureFailure, isDocumentReplacedError, WebsiteCaptureFailedError, WebsiteHostOfflineError, WebsiteTargetRefusedError, WebsiteUnreachableError } from "./errors";

describe("WebsiteHostOfflineError", () => {
	test("is a final, readable verdict about the site", () => {
		const offline = new WebsiteHostOfflineError("login-paypa1.example", { cause: new Error("net::ERR_TUNNEL_CONNECTION_FAILED") });
		expect(offline.message).toBe("login-paypa1.example no longer resolves in DNS (offline)");
		expect(offline.hostname).toBe("login-paypa1.example");
		expect(offline.retryable).toBe(false);
		expect(offline.name).toBe("WebsiteHostOfflineError");
		expect(offline).toBeInstanceOf(Error);
	});
});

describe("isDocumentReplacedError", () => {
	test("tells what Chromium answers a capture whose document a navigation replaced", () => {
		for (const message of [
			"Protocol error (Page.captureSnapshot): Not attached to an active page",
			"Protocol error (Page.captureSnapshot): Failed to generate MHTML",
			"Execution context was destroyed, most likely because of a navigation.",
			"Protocol error (DOM.describeNode): Cannot find context with specified id",
			"Navigating frame was detached",
		]) expect(isDocumentReplacedError(new Error(message))).toBeTrue();
	});

	test("leaves every other failure to its caller", () => {
		for (const message of [
			"Protocol error (Page.captureSnapshot): Not attached to a page",
			"Protocol error (Page.captureSnapshot): Target closed",
			"Protocol error (Target.setAutoAttach): Session closed. Most likely the page has been closed.",
			"net::ERR_TUNNEL_CONNECTION_FAILED",
		]) expect(isDocumentReplacedError(new Error(message))).toBeFalse();
		expect(isDocumentReplacedError(undefined)).toBeFalse();
	});
});

describe("isBrowserInfrastructureFailure", () => {
	test("blames the browser service for its own failures, but leaves BrowserUnavailableError to the worker outage pause", () => {
		expect(isBrowserInfrastructureFailure(new BrowserInfrastructureError("relay full"))).toBeTrue();
		expect(isBrowserInfrastructureFailure(new Error("Protocol error (Page.navigate): Target closed"))).toBeTrue();
		expect(isBrowserInfrastructureFailure(new Error("Browser Fabric transport request failed (connect ECONNREFUSED)"))).toBeTrue();
		expect(isBrowserInfrastructureFailure(new BrowserUnavailableError(new Error("Expected 101 status code")))).toBeFalse();
		expect(isBrowserInfrastructureFailure(new BrowserUnavailableError(new Error("Browser Fabric transport request failed (ECONNREFUSED)")))).toBeFalse();
	});

	test("never blames it for a verdict about the site, even one quoting browser trouble", () => {
		expect(isBrowserInfrastructureFailure(new WebsiteHostOfflineError("gone.example"))).toBeFalse();
		expect(isBrowserInfrastructureFailure(new WebsiteTargetRefusedError("https://phishing.support/", "Phishing Support's own site cannot be visited."))).toBeFalse();
		expect(isBrowserInfrastructureFailure(new WebsiteUnreachableError("phishing", "net::ERR_CONNECTION_RESET (Target closed)"))).toBeFalse();
		expect(isBrowserInfrastructureFailure(new WebsiteCaptureFailedError([new WebsiteUnreachableError("phishing", "Session closed")]))).toBeFalse();
	});

	test("never blames it for a cancelled capture, whatever the cancellation left behind", () => {
		expect(isBrowserInfrastructureFailure(new DOMException("This operation was aborted", "AbortError"))).toBeFalse();
		expect(isBrowserInfrastructureFailure(new DOMException("The operation timed out.", "TimeoutError"))).toBeFalse();
		expect(isBrowserInfrastructureFailure(new Error("Protocol error: Target closed", { cause: new DOMException("aborted", "AbortError") }))).toBeFalse();
	});
});
