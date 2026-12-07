import type { Page } from "rebrowser-puppeteer-core";

import { targetIdOf } from "../browser/visitor_tabs";
import { isOwnServiceUrl } from "../network/service_identity";
import { raceTimeout } from "../util/async";
import { errorText } from "../util/error_text";

/** A tab's document: its address, and the web origin it runs in (`self.origin`; "null" when opaque). */
export type TabDocument = { url: string; origin: string };

/** The isolated world the visit reads a tab's document from; the page's own scripts never see it. */
const DOCUMENT_WORLD = "phishing-support-document";
/** How long reading a tab's isolated world may take before falling back to `page.url()` (a stalled navigation blocks CDP for Puppeteer's 180s protocolTimeout otherwise). */
const TAB_DOCUMENT_TIMEOUT_MS = 3_000;

/**
 * The document a tab's main frame shows, read from the page itself, since a
 * document the page made in the browser (`about:blank`, `blob:`) carries its
 * origin nowhere else. It is read in an isolated world of its own
 * (`Page.createIsolatedWorld`, without enabling Runtime, which anti-bot kits
 * detect): the page's scripts can neither forge `self.origin` there nor see a
 * getter of theirs run. A page that cannot answer (it is navigating, or
 * closed) is judged by its address alone.
 */
export async function tabDocument(page: Page, timeoutMs = TAB_DOCUMENT_TIMEOUT_MS): Promise<TabDocument> {
	let cdp: Awaited<ReturnType<ReturnType<Page["target"]>["createCDPSession"]>> | undefined;
	let timedOut = false;
	const read = (async (): Promise<TabDocument> => {
		const session = await page.target().createCDPSession().catch(() => undefined);
		if (!session) throw new Error("the tab has no CDP session");
		if (timedOut) {
			await session.detach().catch(() => undefined);
			throw new Error("reading the tab's document timed out");
		}
		cdp = session;
		const { executionContextId } = await session.send("Page.createIsolatedWorld", { frameId: targetIdOf(page.target()), worldName: DOCUMENT_WORLD });
		const { result, exceptionDetails } = await session.send("Runtime.evaluate", { expression: "({ url: location.href, origin: self.origin })", contextId: executionContextId, returnByValue: true });
		const value = result.value as Partial<TabDocument> | undefined;
		if (exceptionDetails || typeof value?.url !== "string" || typeof value.origin !== "string") throw new Error(exceptionDetails?.text ?? "the page gave no document");
		return { url: value.url, origin: value.origin };
	})();
	try {
		return await raceTimeout(read, timeoutMs, () => {
			timedOut = true;
			return new Error(`reading the tab's document timed out after ${timeoutMs}ms`);
		});
	} catch (error) {
		const url = page.url();
		console.warn(`Reading the document of the tab at ${url} failed; it is judged by its address: ${errorText(error)}`);
		return { url, origin: URL.canParse(url) ? new URL(url).origin : "null" };
	} finally {
		await cdp?.detach().catch(() => undefined);
	}
}

/** The credential-free http(s) web origin `origin` serializes, or undefined (opaque "null", another scheme). */
function webOrigin(origin: string): string | undefined {
	if (!URL.canParse(origin)) return undefined;
	const parsed = new URL(origin);
	return /^https?:$/.test(parsed.protocol) && parsed.origin === origin ? origin : undefined;
}

/**
 * What keeps the agent from starting on a tab's document, or undefined when
 * the document is the site's own. Credentials, a local file, Chromium's error
 * page and any scheme but http(s), `about:` and `blob:` are refused whatever
 * origin they claim. A page the site served from its http(s) address is the
 * site's (a CSP sandbox makes its origin opaque, but the site still served
 * it); an `about:` or `blob:` document the page made in the browser is the
 * site's when it runs in an http(s) origin: a kit that smuggles its page in
 * as `blob:https://site/<uuid>`, or puts it into an `about:blank` it
 * navigated to. One on an opaque origin (`blob:null`, an `about:blank` a
 * sandboxed page opened) is not.
 */
export function unvisitableDocument({ url, origin }: TabDocument): string | undefined {
	if (!URL.canParse(url)) return "a document without a valid address";
	const address = new URL(url);
	if (address.username || address.password) return "an address with credentials";
	if (address.protocol === "file:") return "a local file";
	if (address.protocol === "chrome-error:") return "Chromium's error page (its navigation failed)";
	if (/^https?:$/.test(address.protocol)) {
		return isOwnServiceUrl(url) || isOwnServiceUrl(origin) ? "Phishing Support's own site" : undefined;
	}
	if (address.protocol === "about:" || address.protocol === "blob:") {
		if (!webOrigin(origin)) return `an opaque ${address.protocol === "about:" ? `about:${address.pathname}` : "blob:"} document`;
		return isOwnServiceUrl(url) || isOwnServiceUrl(origin) ? "Phishing Support's own site" : undefined;
	}
	return address.protocol === "data:" ? "an opaque data: document" : `a ${address.protocol} document`;
}

/** The web origin of the site a document belongs to, or undefined when the agent cannot act on it (`unvisitableDocument`). */
export function documentSite(document: TabDocument): string | undefined {
	if (unvisitableDocument(document)) return undefined;
	const address = new URL(document.url);
	return /^https?:$/.test(address.protocol) ? address.origin : document.origin;
}

/**
 * The http(s) address a captured main-frame document stands for: its own
 * when the site served it, or `loadedUrl` (the page the visitor loaded) when
 * the page made it in the browser on that page's origin. Undefined for a
 * document of no site, or of another site than the loaded page.
 */
export function documentAddress(shown: TabDocument, loadedUrl: string): string | undefined {
	const site = documentSite(shown);
	if (!site) return undefined;
	if (/^https?:$/.test(new URL(shown.url).protocol)) return shown.url;
	return site === new URL(loadedUrl).origin ? loadedUrl : undefined;
}
