import { FABRIC_EGRESS_LABEL, isBrowserUnavailable, type FabricEgress } from "../../browser/fabric";
import { isAbortError } from "../../util/abort";
import { errorText } from "../../util/error_text";

/**
 * The browser service failed rather than the site: Fabric's relay was full or
 * unreachable, the CDP connection dropped, or the leased browser closed under
 * the capture. These say nothing about the site and are worth retrying later.
 */
export class BrowserInfrastructureError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "BrowserInfrastructureError";
	}
}

/**
 * Messages indicating the browser/CDP session died or detached underneath an
 * active capture or visiting-agent walk. Excludes recoverable document-replacement
 * errors (`DOCUMENT_REPLACED`) and free-form page text so dead CDP sessions are
 * detected accurately without false positives.
 */
export const BROWSER_SESSION_FAILURE = /CDP connection (?:is )?closed|Target(?: with given id)? (?:not found|closed|detached)|No target with given id|Session with given id not found|Session closed|browser has disconnected|WebSocket is not open|Attempted to use detached Frame|Browser Fabric (?:transport request failed|session ended)|(?:Target|Session)\.[A-Za-z]+.*(?:closed|not found|detached)/i;

export function isBrowserSessionFailure(text: string): boolean {
	if (DOCUMENT_REPLACED.test(text)) return false;
	return BROWSER_SESSION_FAILURE.test(text);
}

const BROWSER_INFRASTRUCTURE_FAILURE = new RegExp(
	`${BROWSER_SESSION_FAILURE.source}|Connection closed|Protocol error|Navigating frame was detached|Expected 101 status code|Unexpected server response: (?:502|503|504)|ECONNREFUSED|ECONNRESET|socket hang up|Execution context was destroyed`,
	"i",
);

/** Every route failed to reach the site; its reasons may quote a route's own browser trouble. */
export class WebsiteCaptureFailedError extends Error {
	/** `cause`: the missing browser that kept a route from being tried, so the visit waits for one (`isBrowserUnavailable`). */
	constructor(readonly failures: readonly WebsiteUnreachableError[], options?: { cause?: unknown }) {
		super(`Failed to load page: ${failures.map((error) => error.message).join("; ")}`, options);
		this.name = "WebsiteCaptureFailedError";
	}
}

/**
 * The site's host name is gone from DNS (confirmed NXDOMAIN): the site is
 * offline, and visiting it again cannot change that.
 */
export class WebsiteHostOfflineError extends Error {
	readonly retryable = false as const;

	constructor(readonly hostname: string, options?: { cause?: unknown }) {
		super(`${hostname} no longer resolves in DNS (offline)`, options);
		this.name = "WebsiteHostOfflineError";
	}
}

/**
 * The target URL cannot be visited (for example, Phishing Support's own site).
 * Neither another egress route nor a retry changes it.
 */
export class WebsiteTargetRefusedError extends Error {
	readonly retryable = false as const;

	constructor(readonly url: string, message: string) {
		super(message);
		this.name = "WebsiteTargetRefusedError";
	}
}

/**
 * What Chromium answers a capture of a document that a navigation replaced
 * under it: the document's execution context or frame is gone, the session's
 * frame is no longer the tab's active page ("Not attached to an active page",
 * the old document went to the back/forward cache or is being unloaded), or
 * a frame vanished while it was serialized ("Failed to generate MHTML").
 * A bot check that passed and reloaded the page (DataDome) or a timed script
 * redirect commits like that (production case 386781125164404856).
 */
const DOCUMENT_REPLACED = /Execution context was destroyed|Cannot find context|Navigating frame was detached|Not attached to an active page|Failed to generate MHTML/i;

/** Whether a capture failed because a navigation replaced the captured document under it: the page it went to can be captured. */
export function isDocumentReplacedError(error: unknown): boolean {
	return DOCUMENT_REPLACED.test(errorText(error));
}

/**
 * Whether a capture failure came from the browser service rather than the
 * site. A verdict about the site and a cancelled capture never are.
 */
export function isBrowserInfrastructureFailure(error: unknown): boolean {
	// A missing browser (`BrowserUnavailableError`) belongs to the worker's outage pause, not a local capture retry loop.
	if (error instanceof WebsiteUnreachableError || error instanceof WebsiteCaptureFailedError || error instanceof WebsiteHostOfflineError || error instanceof WebsiteTargetRefusedError || isBrowserUnavailable(error) || isAbortError(error)) return false;
	return error instanceof BrowserInfrastructureError || BROWSER_INFRASTRUCTURE_FAILURE.test(errorText(error));
}

/**
 * The site's main document could not be loaded over one egress route: the
 * navigation failed, or it answered with an HTTP error that did not resolve itself.
 */
export class WebsiteUnreachableError extends Error {
	constructor(readonly egress: FabricEgress, readonly reason: string, options?: { cause?: unknown }) {
		super(`${reason} via ${FABRIC_EGRESS_LABEL[egress]}`, options);
		this.name = "WebsiteUnreachableError";
	}
}

