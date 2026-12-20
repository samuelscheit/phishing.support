import { getDomain } from "tldts";

import type { FetchLike } from "../http/fetch";
import { fetchJson, RequestStatusError } from "../network/bounded_fetch";
import { asRecord, parseJson } from "../util/values";

/**
 * An X post a case was submitted with: what X shows of it and where its
 * link (an ad's website card, else the first link of its text) sends readers.
 * Malvertising on X runs as promoted-only posts of hijacked verified
 * accounts: they never appear in search or on the account's timeline, so
 * the post's own URL, as a reader who was shown the ad copies it, is the only
 * way to it.
 */
export type XPost = {
	/** `https://x.com/<handle>/status/<id>`, the post's canonical URL. */
	url: string;
	postId: string;
	/** The author's handle without `@`, as X spells it. */
	handle: string;
	/** The author's account ID: stays when a hijacker renames the account. */
	userId: string;
	name: string;
	text: string;
	createdAt: string;
	/** Where the post's link sends readers. */
	destinationUrl: string;
	/** The domain the card shows in place of `destinationUrl` (an ad's "vanity" URL). */
	displayedDomain?: string;
	/** The post carries a website card made in X Ads (`unified_card`): it is an ad, usually promoted-only. */
	ad: boolean;
	/** When the post was read from X. */
	observedAt: string;
};

const X_HOSTS = new Set(["x.com", "twitter.com", "mobile.twitter.com", "mobile.x.com", "www.x.com", "www.twitter.com"]);
const STATUS_PATH = /^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,20})(?:\/|$)/;
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

/** The evidence file of an X post's report. */
export const X_POST_EVIDENCE_NAME = "x-post-evidence.json";

/** The `service_account` an X post's notice names: the account that posted it, by handle, as X's form asks for it. */
export function xAccountTarget(handle: string): string {
	return `x-account:${handle.toLowerCase()}`;
}

/** The post ID a submitted X status URL names (any X host, any query such as `?s=20`), or undefined. */
export function xPostIdOf(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
	if (!X_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
	return STATUS_PATH.exec(parsed.pathname)?.[2];
}

export function xPostUrl(handle: string, postId: string): string {
	return `https://x.com/${handle}/status/${postId}`;
}

/** Whether `url` is a post URL of `handle`: what X's DSA form accepts as content of the reported account. */
export function isXPostUrlOf(url: string, handle: string): boolean {
	const match = STATUS_PATH.exec(new URL(url).pathname);
	return Boolean(match && match[1]!.toLowerCase() === handle.toLowerCase() && xPostIdOf(url));
}

/**
 * The registrable redirector domain behind a spoofed vanity card (e.g. `s.gy`
 * when a card displays `tryalcove.com` but sends readers to `alcove.s.gy/mac`),
 * or undefined when the card has no displayed domain or matches it.
 */
export function xPostRedirectorApex(post: Pick<XPost, "destinationUrl" | "displayedDomain">): string | undefined {
	if (!post.displayedDomain) return undefined;
	let destinationHost: string;
	try {
		destinationHost = new URL(post.destinationUrl).hostname;
	} catch {
		return undefined;
	}
	const destinationApex = getDomain(destinationHost, { allowPrivateDomains: false })?.toLowerCase();
	const displayedApex = getDomain(post.displayedDomain, { allowPrivateDomains: false })?.toLowerCase();
	if (!destinationApex || !displayedApex || destinationApex === displayedApex) return undefined;
	return destinationApex;
}

/** Whether a syndicated X post is an ad whose website card displays a different registrable domain than it links to. */
export function isSpoofedVanityAd(post: Pick<XPost, "ad" | "destinationUrl" | "displayedDomain">): boolean {
	return Boolean(post.ad && xPostRedirectorApex(post));
}

/** The token X's embed script sends with a syndication request (react-tweet's derivation). */
export function syndicationToken(postId: string): string {
	return ((Number(postId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

const SYNDICATION_URL = "https://cdn.syndication.twimg.com/tweet-result";
export const SYNDICATION_ORIGIN = "https://platform.twitter.com";

/**
 * Extra query parameters X's embed script derives from the post ID for a
 * syndication request (matching `vercel/react-tweet#229`). Without these and
 * the embed's `Origin` header, `cdn.syndication.twimg.com/tweet-result`
 * answers HTTP 403.
 */
export function syndicationSignature(postId: string): Record<string, string> {
	let seed = 9;
	for (const char of postId) seed = Math.imul(seed ^ char.charCodeAt(0), 9 ** 9);
	seed ^= seed >>> 9;
	const rand = () => {
		let h = (seed += 0x6d2b79f5);
		h = Math.imul(h ^ (h >>> 15), h | 1);
		h ^= h + Math.imul(h ^ (h >>> 7), h | 61);
		return ((h ^ (h >>> 14)) >>> 0) / 2 ** 32;
	};
	const byte = () => Math.floor(rand() * 256);
	const range = (lo: number, hi: number) => Number(((byte() * (hi - lo)) / 255 + lo).toFixed(2));
	const params: Record<string, string> = {};
	// `range(4, 10)` runs on every iteration, advancing the PRNG in lockstep with X's embed script.
	for (let i = 0; i < range(4, 10); i++) {
		const name = rand().toString(36).slice(2, 8);
		const digits = String(Number(postId) * byte()).slice(-range(7, 15)).split("e")[0] || "-1";
		const reversed = [...digits].reverse().join("").replace(/0/g, "");
		params[name] = (Number(reversed) * Math.PI).toString(36).replace(".", "8");
	}
	return params;
}

/** The syndication request URL for one post: `id`, `token`, and X's embed signature parameters. */
export function syndicationUrl(postId: string): string {
	const url = new URL(SYNDICATION_URL);
	url.searchParams.set("id", postId);
	url.searchParams.set("token", syndicationToken(postId));
	for (const [name, value] of Object.entries(syndicationSignature(postId))) {
		url.searchParams.set(name, value);
	}
	return url.toString();
}

/** Why a post cannot open a case; the reporter reads it. */
export class XPostUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "XPostUnavailableError";
	}
}

function isXUrl(url: string): boolean {
	try {
		const host = new URL(url).hostname.toLowerCase();
		return X_HOSTS.has(host) || host === "t.co";
	} catch {
		return false;
	}
}

function httpUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const parsed = new URL(value);
		return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : undefined;
	} catch {
		return undefined;
	}
}

/** The browser destinations of an X Ads website card (`unified_card`), with the domain each shows. */
function unifiedCardDestinations(card: Record<string, unknown> | undefined): Array<{ url: string; vanity?: string }> {
	const bindings = asRecord(card?.binding_values);
	const raw = asRecord(bindings?.unified_card)?.string_value;
	const unified = typeof raw === "string" ? asRecord(parseJson(raw)) : undefined;
	const destinations = asRecord(unified?.destination_objects) ?? {};
	return Object.values(destinations).flatMap((destination) => {
		const data = asRecord(asRecord(asRecord(destination)?.data)?.url_data);
		const url = httpUrl(data?.url);
		return url ? [{ url, ...(typeof data?.vanity === "string" && data.vanity ? { vanity: data.vanity } : {}) }] : [];
	});
}

/** Read X's syndication answer for one post: undefined when it is no post (removed, withheld, private). */
export function parseSyndicatedPost(answer: unknown, observedAt: Date): XPost | undefined {
	const post = asRecord(answer);
	if (post?.__typename !== "Tweet") return undefined;
	const user = asRecord(post.user);
	const postId = post.id_str;
	const handle = user?.screen_name;
	if (typeof postId !== "string" || !/^\d{1,20}$/.test(postId) || typeof handle !== "string" || !HANDLE.test(handle) || typeof user?.id_str !== "string") return undefined;
	const card = asRecord(post.card);
	const [carded] = card?.name === "unified_card" ? unifiedCardDestinations(card) : [];
	const linked = (Array.isArray(asRecord(post.entities)?.urls) ? asRecord(post.entities)!.urls as unknown[] : [])
		.map((entity) => httpUrl(asRecord(entity)?.expanded_url))
		.find((url): url is string => Boolean(url && !isXUrl(url)));
	const cardUrl = httpUrl(asRecord(asRecord(card?.binding_values)?.card_url)?.string_value);
	const destinationUrl = carded?.url ?? linked ?? (cardUrl && !isXUrl(cardUrl) ? cardUrl : undefined);
	if (!destinationUrl) return undefined;
	return {
		url: xPostUrl(handle, postId),
		postId,
		handle,
		userId: user.id_str,
		name: typeof user.name === "string" ? user.name : handle,
		text: typeof post.text === "string" ? post.text : "",
		createdAt: typeof post.created_at === "string" ? post.created_at : observedAt.toISOString(),
		destinationUrl,
		...(carded?.vanity ? { displayedDomain: carded.vanity } : {}),
		ad: Boolean(carded),
		observedAt: observedAt.toISOString(),
	};
}

export type XPostDependencies = { fetch?: FetchLike; now?: () => Date };

/**
 * Read a post through X's embed (syndication) endpoint: public, no account,
 * and it returns promoted-only posts as well. A post without a link opens no
 * case: there is no site to visit.
 */
export async function fetchXPost(postId: string, dependencies: XPostDependencies = {}): Promise<XPost> {
	if (!/^\d{1,20}$/.test(postId) || BigInt(postId) <= 0n) {
		throw new XPostUnavailableError("X has no post with this ID, or it was removed.");
	}
	let answer: unknown;
	try {
		answer = await fetchJson<unknown>(
			syndicationUrl(postId),
			{ headers: { origin: SYNDICATION_ORIGIN } },
			{ ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}), timeoutMs: 10_000 },
		);
	} catch (error) {
		if (error instanceof RequestStatusError && error.status === 400) {
			throw new XPostUnavailableError("X has no post with this ID, or it was removed.");
		}
		throw error;
	}
	if (answer === undefined) throw new XPostUnavailableError("X has no post with this ID, or it was removed.");
	const typename = asRecord(answer)?.__typename;
	if (typename !== "Tweet") throw new XPostUnavailableError(`X does not show this post (${typeof typename === "string" ? typename : "no post"}): it was removed, withheld or is private.`);
	const post = parseSyndicatedPost(answer, (dependencies.now ?? (() => new Date()))());
	if (!post) throw new XPostUnavailableError("This X post links to no website to analyze.");
	return post;
}
