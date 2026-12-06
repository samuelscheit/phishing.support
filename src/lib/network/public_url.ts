import { CANARY_TEXT } from "../exfiltration/canaries";

/** What stands in for a value the public never sees. */
const REDACTED = "redacted";

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
/** A run long enough to hide an address in Base64 or Base64url. */
const BASE64_RUN = /[A-Za-z0-9+/_-]{12,}={0,2}/g;

function percentDecoded(text: string): string {
	let decoded = text;
	// Twice-encoded values (`%2540`) are common in lure links.
	for (let round = 0; round < 3; round += 1) {
		let next: string;
		try {
			next = decodeURIComponent(decoded);
		} catch {
			return decoded;
		}
		if (next === decoded) return decoded;
		decoded = next;
	}
	return decoded;
}

function base64Decoded(run: string): string {
	return Buffer.from(run.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("latin1");
}

const personal = (text: string) => EMAIL.test(text) || CANARY_TEXT.test(text);

/** The text names a person: an email address or one of our canaries, as written, percent-encoded or in Base64/Base64url. */
export function namesPerson(text: string): boolean {
	const decoded = percentDecoded(text);
	return personal(decoded) || [...decoded.matchAll(BASE64_RUN)].some(([run]) => personal(base64Decoded(run)));
}

const redactedSegment = (segment: string) => (namesPerson(segment) ? REDACTED : segment);

/** Each `key=value` with its value replaced, a key that itself names a person replaced too. */
function redactedQuery(query: string): string {
	return query.split("&").filter(Boolean).map((pair) => {
		const separator = pair.indexOf("=");
		if (separator < 0) return redactedSegment(pair);
		return `${redactedSegment(pair.slice(0, separator))}=${separator === pair.length - 1 ? "" : REDACTED}`;
	}).join("&");
}

/**
 * A site's or endpoint's address as public pages and feeds show it:
 * scheme, host and path, every query value replaced and the fragment and
 * any user info dropped, and a path segment that names a person (an email
 * address, our canary values, either percent-encoded or in Base64) replaced.
 * Lure links carry the victim's address and kits' GET endpoints the values
 * our visits entered; the address a provider is told stays as it is.
 */
export function publicUrl(address: string): string {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		const [path = "", query = ""] = address.split("#", 1)[0]!.split(/\?(.*)/s);
		return `${path.split("/").map(redactedSegment).join("/")}${query ? `?${redactedQuery(query)}` : ""}`;
	}
	const path = url.pathname.split("/").map(redactedSegment).join("/");
	const query = redactedQuery(url.search.slice(1));
	return `${url.protocol}${url.host ? `//${url.host}` : ""}${path}${query ? `?${query}` : ""}`;
}
