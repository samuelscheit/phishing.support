import type { CDPSession, Page } from "rebrowser-puppeteer-core";

import { sendBeforeRun } from "../../browser/cdp";
import { isOwnServiceUrl } from "../../network/service_identity";
import { sleep } from "../../util/sleep";
import { passDocument, type DocumentAnswer, type PausedDocument } from "./document_bodies";
import { takeHeldBody } from "./held_body";

/**
 * Every file a visit downloads, taken without the browser ever saving or
 * opening it: a download response is held at the network layer, its body
 * read, and the download aborted. A file the page's script builds (`blob:`)
 * is read inside the page.
 */

/** A file larger than this is not read; a kit's stealer is small, and an installer this big is reported by size only. */
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_DOWNLOADS = 5;
/** How long a file may take to arrive; one still streaming after this is a tarpit, not a file to read. */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** The file, and the User-Agent of the visit that got it: a host may serve it only to that browser. */
export type DownloadedFile = { url: string; fileName: string; contentType?: string; bytes: Buffer; userAgent: string; observedAt: Date };

/** A download that started but could not be read: too large for any visit (`tooLarge`), or gone before its body arrived. */
export type FailedDownload = { url: string; reason: string; tooLarge?: true };

type Header = { name: string; value: string };

function header(headers: readonly Header[] | undefined, name: string): string | undefined {
	return headers?.find((candidate) => candidate.name.toLowerCase() === name)?.value;
}

/** The file name a download is saved as: the server's, else the browser's suggestion, else the URL's last segment. */
export function downloadFileName(url: string, disposition: string | undefined, suggested?: string): string {
	const encoded = disposition?.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/)?.[1];
	const plain = disposition?.match(/filename\s*=\s*"?([^";]+)"?/)?.[1];
	let name = suggested;
	try {
		name = (encoded ? decodeURIComponent(encoded) : plain) ?? suggested ?? decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
	} catch {
		name = plain ?? suggested;
	}
	return name?.replace(/[\\/\u0000-\u001f]/g, "_").trim().slice(0, 200) || "download";
}

/** A response the browser saves rather than shows: an attachment, or a document that is not a page. */
export function isDownloadResponse(paused: Pick<PausedDocument, "responseStatusCode" | "responseHeaders">): boolean {
	if (/^\s*attachment/i.test(header(paused.responseHeaders, "content-disposition") ?? "")) return true;
	const status = paused.responseStatusCode ?? 0;
	if (status < 200 || status >= 300) return false;
	const type = header(paused.responseHeaders, "content-type") ?? "";
	return !/^\s*(?:text\/html|application\/xhtml\+xml|text\/plain|image\/[\w.+-]+|application\/pdf)?\s*(?:;|$)/i.test(type);
}

/** Read a blob:, data:, or `<a download>` http(s): file inside the page (preserving cookies, origin, and browser egress). */
async function readInPage(
	page: Page,
	url: string,
): Promise<{ bytes: Buffer; contentType?: string; contentDisposition?: string } | { tooLarge: number } | { error: string }> {
	const read = await page.evaluate(async (href, limit, timeoutMs) => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetch(href, { credentials: "include", signal: controller.signal });
			if (!response.ok) return { error: `HTTP ${response.status}` };
			const headerLength = Number(response.headers.get("content-length"));
			if (Number.isFinite(headerLength) && headerLength > limit) return { tooLarge: headerLength };
			const blob = await response.blob();
			if (blob.size > limit) return { tooLarge: blob.size };
			const bytes = new Uint8Array(await blob.arrayBuffer());
			let binary = "";
			for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
			const contentDisposition = response.headers.get("content-disposition") || undefined;
			const contentType = blob.type || response.headers.get("content-type") || undefined;
			return { base64: btoa(binary), ...(contentType ? { contentType } : {}), ...(contentDisposition ? { contentDisposition } : {}) };
		} finally {
			clearTimeout(timer);
		}
	}, url, MAX_DOWNLOAD_BYTES, DOWNLOAD_TIMEOUT_MS);
	if ("tooLarge" in read) return { tooLarge: read.tooLarge! };
	if ("error" in read) return { error: read.error! };
	return {
		bytes: Buffer.from(read.base64!, "base64"),
		...(read.contentType ? { contentType: read.contentType } : {}),
		...(read.contentDisposition ? { contentDisposition: read.contentDisposition } : {}),
	};
}

/** Whether a `Page.downloadWillBegin` URL is safe and eligible to read in-page (`blob:`, `data:`, or public `http(s):`). */
export function isInPageDownloadUrl(url: string): boolean {
	if (/^(?:blob|data):/i.test(url)) return true;
	return /^https?:\/\//i.test(url) && !isOwnServiceUrl(url);
}

/**
 * A tab whose downloads are taken: its raw CDP session, its main frame's id
 * (the tab's target id), and its page once it has one (to read a file its
 * script built).
 */
export type DownloadTab = {
	targetId: string;
	session: CDPSession;
	page?: Page;
	/** Settings its first page must have applied before it is let through (a new tab's identity). */
	beforeFirstPage?: readonly Promise<unknown>[];
	/** Hears every answer its main frame gets, with the raw body of each page, read before the answer goes on. */
	recordDocumentAnswer?: (answer: DocumentAnswer) => void;
};

/** How long a first page waits for its tab's settings; a tab whose browser never answers still loads. */
const SETTINGS_WAIT_MS = 5_000;

export type DownloadInterceptor<Tab extends DownloadTab> = {
	/** Take the downloads of one more tab; the tab must not have run yet for none to slip past. */
	attach(tab: Tab): Promise<void>;
	files(): DownloadedFile[];
	failures(): FailedDownload[];
	/**
	 * Whether any download has started, waiting up to `timeoutMs` for the first:
	 * the browser announces an `<a download>` only once the server answers,
	 * and shows no request for it before that.
	 */
	started(timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
	/** Resolves once every download that has started is read or failed. */
	settled(): Promise<void>;
};

/**
 * Hold every document response of the visit's tabs at the network layer:
 * pages pass on (their body read first for a tab that records it), a
 * download is read and aborted. Each tab's own CDP session
 * is used, so the agent driving it sees the download fail rather than
 * complete. `taken` hears of each tab that delivered a file, and whether
 * the tab's main frame had shown a page of its own before.
 */
export function interceptDownloads<Tab extends DownloadTab>(userAgent: string, taken: (tab: Tab, showedPage: boolean) => void = () => undefined): DownloadInterceptor<Tab> {
	const files: DownloadedFile[] = [];
	const failures: FailedDownload[] = [];
	const capturedUrls = new Set<string>();
	const first = Promise.withResolvers<true>();
	const begin = (url: string) => {
		capturedUrls.add(url);
		first.resolve(true);
	};
	const tooLarge = (url: string, size: number): FailedDownload => ({ url, reason: `the file is ${size} bytes, more than the ${MAX_DOWNLOAD_BYTES} bytes a visit reads`, tooLarge: true });
	const pending = new Set<Promise<unknown>>();
	const track = (work: Promise<unknown>) => {
		pending.add(work);
		void work.finally(() => pending.delete(work));
	};
	const full = () => files.length + failures.length >= MAX_DOWNLOADS;
	let denied = false;

	const attach = async (tab: Tab) => {
		const cdp = tab.session;
		let showedPage = false;
		cdp.on("Fetch.requestPaused", (paused: PausedDocument) => track((async () => {
			if (isOwnServiceUrl(paused.request.url)) {
				await cdp.send("Fetch.failRequest", { requestId: paused.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
				return;
			}
			if (!isDownloadResponse(paused) || full()) {
				if (paused.frameId === tab.targetId && !showedPage) {
					showedPage = true;
					// The tab runs by now, so the settings it was given while held are answered.
					await Promise.race([Promise.all(tab.beforeFirstPage ?? []), sleep(SETTINGS_WAIT_MS)]);
				}
				if (tab.recordDocumentAnswer) await passDocument(cdp, paused, tab.targetId, tab.recordDocumentAnswer);
				else await cdp.send("Fetch.continueRequest", { requestId: paused.requestId }).catch(() => undefined);
				return;
			}
			begin(paused.request.url);
			await takeResponse(cdp, paused);
			taken(tab, showedPage);
		})()));
		cdp.on("Page.downloadWillBegin", (event: { url: string; suggestedFilename: string }) => {
			// Handles blob:/data: downloads and `<a download href="https://...">` downloads
			// (which Chromium routes straight to the download manager instead of `Fetch` Document responses).
			if (!isInPageDownloadUrl(event.url) || capturedUrls.has(event.url) || full()) return;
			begin(event.url);
			track((async () => {
				const url = event.url.slice(0, 300);
				try {
					if (!tab.page) throw new Error("the tab that started the download has no page to read it from");
					const read = await readInPage(tab.page, event.url);
					if ("tooLarge" in read) {
						failures.push(tooLarge(url, read.tooLarge));
					} else if ("error" in read) {
						failures.push({ url, reason: read.error });
					} else {
						files.push({
							url,
							fileName: downloadFileName(event.url, read.contentDisposition, event.suggestedFilename),
							...(read.contentType ? { contentType: read.contentType } : {}),
							bytes: read.bytes,
							userAgent,
							observedAt: new Date(),
						});
						taken(tab, showedPage);
					}
				} catch (error) {
					failures.push({ url, reason: error instanceof Error ? error.message : String(error) });
				}
			})());
		});
		// The tab may be held before it runs: it answers Page only once it does; Fetch is the browser's own.
		sendBeforeRun(cdp, "Page.enable");
		await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] });
		if (denied) return;
		denied = true;
		// A file built by script would otherwise be saved; nothing reaches the browser's disk.
		await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true }).catch(() => undefined);
	};

	const takeResponse = async (cdp: CDPSession, paused: PausedDocument) => {
		try {
			const length = Number(header(paused.responseHeaders, "content-length"));
			if (length > MAX_DOWNLOAD_BYTES) {
				failures.push(tooLarge(paused.request.url, length));
			} else {
				const body = await takeHeldBody(cdp, paused.requestId, { maxBytes: MAX_DOWNLOAD_BYTES, timeoutMs: DOWNLOAD_TIMEOUT_MS });
				const contentType = header(paused.responseHeaders, "content-type");
				if (!body.complete) failures.push({ url: paused.request.url, reason: body.reason });
				else files.push({
					url: paused.request.url,
					fileName: downloadFileName(paused.request.url, header(paused.responseHeaders, "content-disposition")),
					...(contentType ? { contentType } : {}),
					bytes: body.bytes,
					userAgent,
					observedAt: new Date(),
				});
			}
		} catch (error) {
			failures.push({ url: paused.request.url, reason: error instanceof Error ? error.message : String(error) });
		}
		// The browser never saves the file.
		await cdp.send("Fetch.failRequest", { requestId: paused.requestId, errorReason: "Aborted" }).catch(() => undefined);
	};

	return {
		attach,
		files: () => [...files],
		failures: () => [...failures],
		started: (timeoutMs, signal) => Promise.race([first.promise, sleep(timeoutMs, signal).then(() => false)]),
		settled: async () => {
			while (pending.size) await Promise.allSettled([...pending]);
		},
	};
}
