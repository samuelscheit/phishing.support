import { sha256Hex } from "../util/hash";

/** A rendered document served with validators: its strong ETag is its body's SHA-256, so equal bytes always revalidate. */
export type CachedDocument = {
	body: string;
	contentType: string;
	etag: string;
	/** The latest change to the data it was rendered from; absent while it holds none. */
	lastModified?: Date;
};

export function cachedDocument(body: string, contentType: string, lastModified?: Date): CachedDocument {
	return { body, contentType, etag: `"${sha256Hex(body)}"`, ...(lastModified ? { lastModified } : {}) };
}

/** RFC 9110 §13.1.2: weak comparison, any listed tag or `*` matches. */
function noneMatch(header: string, etag: string): boolean {
	const bare = etag.replace(/^W\//, "");
	return header.split(",").map((tag) => tag.trim()).some((tag) => tag === "*" || tag.replace(/^W\//, "") === bare);
}

/** RFC 9110 §13.1.3, only when the request has no If-None-Match: unchanged since the date, at HTTP-date's one-second precision. */
function notModifiedSince(header: string, lastModified: Date | undefined): boolean {
	const since = Date.parse(header);
	return lastModified !== undefined && Number.isFinite(since) && Math.floor(lastModified.getTime() / 1000) * 1000 <= since;
}

/** The document, or 304 Not Modified when the request's validators match it (RFC 9110 §13.2.2 precedence). */
export function conditionalResponse(request: Request, document: CachedDocument, cacheControl: string): Response {
	const headers: Record<string, string> = {
		"content-type": document.contentType,
		etag: document.etag,
		"cache-control": cacheControl,
		"x-content-type-options": "nosniff",
		...(document.lastModified ? { "last-modified": document.lastModified.toUTCString() } : {}),
	};
	const ifNoneMatch = request.headers.get("if-none-match");
	const ifModifiedSince = request.headers.get("if-modified-since");
	const unchanged = ifNoneMatch !== null ? noneMatch(ifNoneMatch, document.etag) : ifModifiedSince !== null && notModifiedSince(ifModifiedSince, document.lastModified);
	if (unchanged) {
		const { "content-type": _, ...validators } = headers;
		return new Response(null, { status: 304, headers: validators });
	}
	return new Response(document.body, { headers });
}
