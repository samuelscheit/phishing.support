import { describe, expect, test } from "bun:test";

import notchyAd from "./fixtures/notchy_ad_post.json";
import { fetchXPost, isSpoofedVanityAd, isXPostUrlOf, parseSyndicatedPost, syndicationToken, xAccountTarget, xPostIdOf, xPostRedirectorApex, XPostUnavailableError } from "./post";

const OBSERVED = new Date("2026-12-11T22:30:00Z");

/** A syndication answer as X serves it, for `fetchXPost`'s fetch. */
function answering(body: unknown, status = 200) {
	const requests: string[] = [];
	const fetch = async (input: string | URL) => {
		requests.push(String(input));
		return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	};
	return { requests, fetch };
}

describe("X post URLs", () => {
	test("a status URL on any X host, with any query, names its post", () => {
		expect(xPostIdOf("https://x.com/joshraymond/status/2131440808431858085?s=20")).toBe("2131440808431858085");
		expect(xPostIdOf(" https://twitter.com/joshraymond/status/2131440808431858085/photo/1 ")).toBe("2131440808431858085");
		expect(xPostIdOf("https://mobile.twitter.com/a_b/statuses/20")).toBe("20");
		expect(xPostIdOf("http://www.x.com/a/status/20#reply")).toBe("20");
	});

	test("anything else is no post: a profile, another site's look-alike path, a handle X would not allow", () => {
		expect(xPostIdOf("https://x.com/joshraymond")).toBeUndefined();
		expect(xPostIdOf("https://x.com.evil.example/joshraymond/status/20")).toBeUndefined();
		expect(xPostIdOf("https://notx.com/joshraymond/status/20")).toBeUndefined();
		expect(xPostIdOf("https://x.com/this_handle_is_too_long/status/20")).toBeUndefined();
		expect(xPostIdOf("https://x.com/i/status/abc")).toBeUndefined();
		expect(xPostIdOf("ftp://x.com/a/status/20")).toBeUndefined();
		expect(xPostIdOf("not a url")).toBeUndefined();
	});

	test("a post URL belongs to the account it names, whatever its case", () => {
		expect(isXPostUrlOf("https://x.com/JoshRaymond/status/20", "joshraymond")).toBe(true);
		expect(isXPostUrlOf("https://x.com/someoneelse/status/20", "joshraymond")).toBe(false);
		expect(xAccountTarget("JoshRaymond")).toBe("x-account:joshraymond");
	});

	test("the syndication token is X's embed derivation of the post ID", () => {
		expect(syndicationToken("2131440808431858085")).toMatch(/^[0-9a-z]+$/);
		expect(syndicationToken("2131440808431858085")).toBe(syndicationToken("2131440808431858085"));
		expect(syndicationToken("20")).not.toBe(syndicationToken("2131440808431858085"));
	});
});

describe("reading an X post", () => {
	test("a promoted-only ad's website card: where it sends readers, the domain it shows, and the account behind it", () => {
		expect(parseSyndicatedPost(notchyAd, OBSERVED)).toEqual({
			url: "https://x.com/joshraymond/status/2131440808431858085",
			postId: "2131440808431858085",
			handle: "joshraymond",
			userId: "643723",
			name: "Josh Raymond",
			text: "Change tracks, check a timer or find something you copied, right from your MacBook notch.\n\nNotchy brings everyday controls together in one native macOS app.\n\nDownload for macOS.",
			createdAt: "2026-12-11T17:27:43.000Z",
			destinationUrl: "https://notchy.s.gy/dev",
			displayedDomain: "notchy.dev",
			ad: true,
			observedAt: OBSERVED.toISOString(),
		});
	});

	test("an ordinary post sends readers to the first link of its text that leaves X", () => {
		const post = parseSyndicatedPost({
			__typename: "Tweet",
			id_str: "1900000000000000001",
			text: "see https://t.co/a and https://t.co/b",
			created_at: "2026-12-01T10:00:00.000Z",
			user: { id_str: "42", name: "Someone", screen_name: "someone" },
			entities: { urls: [{ expanded_url: "https://x.com/other/status/1" }, { expanded_url: "https://kit.example/login" }, { expanded_url: "https://second.example/" }] },
			card: { name: "summary_large_image", binding_values: { card_url: { string_value: "https://t.co/a" } } },
		}, OBSERVED);
		expect(post).toMatchObject({ destinationUrl: "https://kit.example/login", ad: false, handle: "someone" });
		expect(post).not.toHaveProperty("displayedDomain");
	});

	test("a post without a link out of X, or with a malformed author, is no post to report", () => {
		const base = { __typename: "Tweet", id_str: "20", text: "just setting up my twttr", user: { id_str: "12", name: "jack", screen_name: "jack" }, entities: {} };
		expect(parseSyndicatedPost(base, OBSERVED)).toBeUndefined();
		expect(parseSyndicatedPost({ ...base, entities: { urls: [{ expanded_url: "https://twitter.com/jack" }] } }, OBSERVED)).toBeUndefined();
		expect(parseSyndicatedPost({ ...notchyAd, user: { ...notchyAd.user, screen_name: "bad handle" } }, OBSERVED)).toBeUndefined();
		expect(parseSyndicatedPost({ ...notchyAd, card: { name: "unified_card", binding_values: { unified_card: { string_value: "{not json" } } } }, OBSERVED)).toBeUndefined();
		expect(parseSyndicatedPost({ __typename: "TweetTombstone" }, OBSERVED)).toBeUndefined();
		expect(parseSyndicatedPost(null, OBSERVED)).toBeUndefined();
	});

	test("the post is read from X's embed endpoint with its token", async () => {
		const x = answering(notchyAd);
		await expect(fetchXPost("2131440808431858085", { fetch: x.fetch, now: () => OBSERVED })).resolves.toMatchObject({ handle: "joshraymond", destinationUrl: "https://notchy.s.gy/dev" });
		expect(x.requests).toEqual([`https://cdn.syndication.twimg.com/tweet-result?id=2131440808431858085&token=${syndicationToken("2131440808431858085")}`]);
	});

	test("a removed, withheld or linkless post tells the reporter why; an outage is no answer about the post", async () => {
		await expect(fetchXPost("1", { fetch: answering("<html>", 404).fetch })).rejects.toThrow(new XPostUnavailableError("X has no post with this ID, or it was removed."));
		await expect(fetchXPost("1", { fetch: answering({ __typename: "TweetTombstone", tombstone: {} }).fetch })).rejects.toThrow("(TweetTombstone): it was removed, withheld or is private");
		await expect(fetchXPost("20", { fetch: answering({ __typename: "Tweet", id_str: "20", user: { id_str: "12", name: "jack", screen_name: "jack" }, entities: {} }).fetch })).rejects.toThrow("links to no website");
		const outage = fetchXPost("1", { fetch: answering("busy", 503).fetch });
		await expect(outage).rejects.toThrow();
		await expect(outage).rejects.not.toBeInstanceOf(XPostUnavailableError);
	});

	test("spoofed vanity cards expose their redirector apex; matching subdomains and non-ads do not", () => {
		expect(xPostRedirectorApex({ destinationUrl: "https://alcove.s.gy/mac", displayedDomain: "tryalcove.com" })).toBe("s.gy");
		expect(isSpoofedVanityAd({ ad: true, destinationUrl: "https://alcove.s.gy/mac", displayedDomain: "tryalcove.com" })).toBe(true);
		expect(xPostRedirectorApex({ destinationUrl: "https://app.sidepulse.io/pro", displayedDomain: "sidepulse.io" })).toBeUndefined();
		expect(isSpoofedVanityAd({ ad: true, destinationUrl: "https://app.sidepulse.io/pro", displayedDomain: "sidepulse.io" })).toBe(false);
		expect(isSpoofedVanityAd({ ad: false, destinationUrl: "https://alcove.s.gy/mac", displayedDomain: "tryalcove.com" })).toBe(false);
		expect(xPostRedirectorApex({ destinationUrl: "https://alcovemac.net/" })).toBeUndefined();
	});
});
