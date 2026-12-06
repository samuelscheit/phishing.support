import { parse as parseMhtml } from "mhtml-to-html";
import parse, { HTMLElement } from "node-html-parser";
import { squash } from "../../util/text";

type MhtmlResource = ReturnType<typeof parseMhtml>["resources"][string];

const TEXT_ATTRIBUTES = ["placeholder", "aria-placeholder", "aria-label"] as const;
const CAPTION_INPUT_TYPES = new Set(["button", "reset", "submit"]);

/**
 * Text a visitor reads from attributes rather than text nodes: field hints,
 * button captions, image alternatives, and accessible labels. Kits often label
 * their fields only with placeholders and their buttons with input values.
 * Each caption becomes its own line where its element stands, so the text
 * keeps the order a visitor reads and a quote spanning a heading and the
 * fields below it appears in the text as it does on the page.
 */
function inlineAttributeText(dom: HTMLElement): void {
	for (const element of dom.querySelectorAll("[placeholder], [aria-placeholder], [aria-label], img[alt], input[value]")) {
		const tag = element.tagName.toLowerCase();
		const ownText = squash(element.textContent ?? "");
		const captions = new Set([
			...TEXT_ATTRIBUTES.map((attribute) => element.getAttribute(attribute)),
			tag === "img" ? element.getAttribute("alt") : undefined,
			tag === "input" && CAPTION_INPUT_TYPES.has(element.getAttribute("type")?.trim().toLowerCase() ?? "") ? element.getAttribute("value") : undefined,
		].map((caption) => squash(caption ?? "")).filter((caption) => caption && caption !== ownText));
		for (const caption of captions) {
			const line = new HTMLElement("div", {}, "");
			line.textContent = caption;
			element.before(line);
		}
	}
}

/**
 * Inline styles that keep an element's text from any visitor. Kits pad pages
 * with large blocks of such text (zero font size, zero opacity) so that a
 * scanner reading the document sees harmless filler instead of the login form.
 * Fractional values such as `opacity: 0.5` remain visible.
 */
const HIDING_INLINE_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?|font-size\s*:\s*0(?:px|pt|em|rem|%)?)\s*(?:!\s*important\s*)?(?=;|$)/i;

/** Frames nest this deep on real pages: Google Sites → Apps Script sandbox → the script's own page. */
const MAX_INLINED_FRAME_DEPTH = 5;

function parseDocument(html: string): HTMLElement {
	// The doctype parses as a text node and would otherwise lead the page text.
	return parse(html.replace(/^\s*<!DOCTYPE[^>]*>/i, ""), { comment: false });
}

function decodeHtmlResource(resource: MhtmlResource | undefined): string | undefined {
	if (!resource || typeof resource.data !== "string") return undefined;
	if (resource.transferEncoding === "base64") {
		try {
			return Buffer.from(resource.data, "base64").toString("utf8");
		} catch {
			return undefined;
		}
	}
	return resource.data;
}

function normalizeFrameKey(key: string): string {
	return key.trim().replace(/^cid:/i, "").replace(/^<|>$/g, "");
}

function resolveFrameDocument(frame: HTMLElement, frames: ReadonlyMap<string, string> | undefined): { key?: string; html?: string } {
	const srcdoc = frame.getAttribute("srcdoc");
	if (srcdoc) return { html: srcdoc };
	const src = frame.getAttribute("src");
	if (!src || !frames?.size) return {};
	const exact = frames.get(src);
	if (exact !== undefined) return { key: src, html: exact };
	const normalized = normalizeFrameKey(src);
	const byNormalized = frames.get(normalized);
	return byNormalized !== undefined ? { key: normalized, html: byNormalized } : {};
}

/**
 * Replace each frame with the document it showed. Chromium's MHTML keeps a
 * frame's document either as a `srcdoc` attribute or as a separate MIME part
 * referenced by `src` (e.g. `cid:frame-...@mhtml.blink`); a visitor sees it in
 * place. The frame's own hiding attributes move to its content.
 */
function inlineFrames(dom: HTMLElement, frames?: ReadonlyMap<string, string>, depth = 0, visited = new Set<string>()): void {
	for (const frame of dom.querySelectorAll("iframe, frame")) {
		const { key, html } = resolveFrameDocument(frame, frames);
		const content = new HTMLElement("div", {}, "");
		for (const attribute of ["hidden", "style"]) {
			const value = frame.getAttribute(attribute);
			if (value !== undefined) content.setAttribute(attribute, value);
		}
		if (html && depth < MAX_INLINED_FRAME_DEPTH && (!key || !visited.has(key))) {
			const nextVisited = key ? new Set([...visited, key]) : visited;
			const document = parseDocument(html);
			inlineFrames(document, frames, depth + 1, nextVisited);
			content.set_content((document.querySelector("body") ?? document).innerHTML);
		}
		frame.replaceWith(content);
	}
}

/**
 * Sanitized HTML and visitor-readable text extracted directly from an MHTML
 * archive's `text/html` MIME parts, without inlining binary images, fonts, or
 * stylesheets (which `mhtml-to-html`'s `convert()` can blow up to gigabytes).
 */
export function mhtmlDocumentContent(mhtml: Buffer): { html: string; text: string } {
	const archive = parseMhtml(new Uint8Array(mhtml));
	const mainResource = archive.resources[archive.index]
		?? archive.frames[archive.index]
		?? Object.values(archive.resources).find((resource) => resource.contentType.toLowerCase().includes("html"))
		?? Object.values(archive.frames).find((resource) => resource.contentType.toLowerCase().includes("html"));
	const mainHtml = decodeHtmlResource(mainResource) ?? "";
	const frames = new Map<string, string>();
	for (const [rawKey, resource] of [...Object.entries(archive.frames), ...Object.entries(archive.resources)]) {
		if (!resource.contentType.toLowerCase().includes("html")) continue;
		const html = decodeHtmlResource(resource);
		if (html === undefined) continue;
		frames.set(rawKey, html);
		frames.set(normalizeFrameKey(rawKey), html);
		if (resource.id) {
			frames.set(resource.id, html);
			frames.set(normalizeFrameKey(resource.id), html);
		}
	}
	return capturedDocumentContent(mainHtml, frames);
}

/** What a visitor reads on a stored MHTML capture. */
export async function mhtmlVisitorText(mhtml: Buffer): Promise<string> {
	return mhtmlDocumentContent(mhtml).text;
}

/** Sanitized HTML and visitor-readable text of a captured document, with its frames shown in place. */
export function capturedDocumentContent(documentHtml: string, frames?: ReadonlyMap<string, string>): { html: string; text: string } {
	const dom = parseDocument(documentHtml);
	const title = dom.querySelector("title")?.textContent ?? "";
	const description = dom.querySelector("meta[name='description'], meta[property='og:description'], meta[property='twitter:description']")?.getAttribute("content") ?? "";
	inlineFrames(dom, frames);
	dom.querySelectorAll("script, style, link, svg, noscript").forEach((element) => element.remove());
	dom.querySelectorAll("[hidden], [style]")
		.filter((element) => element.hasAttribute("hidden") || HIDING_INLINE_STYLE.test(element.getAttribute("style") ?? ""))
		.forEach((element) => element.remove());
	dom.querySelectorAll("*").forEach((element) => element.removeAttribute("style"));
	const textDom = parse(dom.outerHTML);
	inlineAttributeText(textDom);
	dom.querySelectorAll("img").forEach((element) => element.remove());
	const text = [title, description, textDom.structuredText].filter(Boolean).join("\n\n")
		.replaceAll(/ +/g, " ")
		.replaceAll(/ *\n[\n ]*/g, "\n")
		.trim();
	return { html: dom.outerHTML, text };
}
