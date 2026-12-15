import { describe, expect, test } from "bun:test";

import { accessGateNotice, accessGateOf, accessGateStatements, bareVisitFailed, bareVisitLeftSite, checkBareVisit } from "./access_gate";
import { buildWebsiteReportEvidence } from "../analysis/classification";
import type { WebsiteNavigationHop } from "../types";
import { navigationHop } from "../test_helpers";

// Production case 381727464776274088: the link handed out is a workers.dev entry behind
// Cloudflare Turnstile; it issues a JWT valid for 120 seconds, which sets lbbvw.com's
// session; lbbvw.com/ without it goes to href.li and on to example.com.
const ENTRY = "https://f24ac216.37b963ba383fc01de7edcef8.workers.dev/";
const TICKET = "https://lbbvw.com/?dataXX0=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1cmwiOiJodHRwczovL2xiYnZ3LmNvbS8iLCJkb21haW4iOiJsYmJ2dy5jb20iLCJrZXkiOiJTUlZ3UWJuZjAzb2QiLCJxcmMiOm51bGwsImlhdCI6MTc5NTA3ODA2MCwiZXhwIjoxNzk1MDc4MTgwfQ.qAQe7AM6yZdPpNWwd5ao1NTlafcHGAFeYM_Ue6L02qA";
const PAGE = "https://lbbvw.com/";
const ROOT_HOPS = [
	navigationHop(0, ENTRY, { status: 200, redirectTo: ENTRY, visitorStep: { submitted: [] } }),
	navigationHop(1, ENTRY, { status: 302, redirectTo: TICKET }),
	navigationHop(2, TICKET, { status: 302, redirectTo: PAGE }),
	navigationHop(3, PAGE, { status: 200, contentCaptured: true }),
];
const CASE_HOPS = [navigationHop(0, TICKET, { status: 302, redirectTo: PAGE }), navigationHop(1, PAGE, { status: 200, contentCaptured: true })];

/** lbbvw.com as observed: without a session, two redirects to href.li, which shows its own page. */
const decoyingSite = (async (input: URL | RequestInfo) => {
	const url = new URL(String(input instanceof Request ? input.url : input));
	if (url.href === PAGE) return new Response(null, { status: 302, headers: { location: "/?bkwujcdn" } });
	if (url.href === "https://lbbvw.com/?bkwujcdn") return new Response(null, { status: 302, headers: { location: "https://href.li/?https://example.com" } });
	return new Response("<html>redirecting</html>", { status: 200, headers: { "content-type": "text/html" } });
}) as typeof fetch;

describe("access gate of a reported page", () => {
	test("reads the entry, its own page and the ticket's lifetime from the token's claims", () => {
		expect(accessGateOf(ROOT_HOPS, PAGE)).toEqual({
			entryUrl: ENTRY,
			entryStep: true,
			ticket: { url: TICKET, issuedAt: "2026-11-19T08:47:40.000Z", expiresAt: "2026-11-19T08:49:40.000Z", lifetimeSeconds: 120 },
		});
		// Without the entry the ticket alone is the gate.
		expect(accessGateOf(CASE_HOPS, PAGE)).toEqual({ ticket: expect.objectContaining({ lifetimeSeconds: 120 }) });
	});

	test("an open page has no gate: a direct visit, an ordinary query, a token-looking value that is no JWT", () => {
		expect(accessGateOf([navigationHop(0, PAGE, { status: 200, contentCaptured: true })], PAGE)).toBeUndefined();
		expect(accessGateOf([navigationHop(0, "https://kit.example/?utm_source=mail&id=42", { status: 302, redirectTo: "https://kit.example/login" }), navigationHop(1, "https://kit.example/login", { status: 200, contentCaptured: true })], "https://kit.example/login")).toBeUndefined();
		expect(accessGateOf([navigationHop(0, "https://kit.example/?t=abc.def.ghi", { status: 302, redirectTo: "https://kit.example/login" }), navigationHop(1, "https://kit.example/login", { status: 200, contentCaptured: true })], "https://kit.example/login")).toBeUndefined();
		// The captured page is the token URL itself: nothing moved on from it.
		expect(accessGateOf([navigationHop(0, TICKET, { status: 200, contentCaptured: true })], TICKET)).toBeUndefined();
	});

	test("a request without the session follows the site's redirects to its decoy; no answer is no check", async () => {
		const now = () => new Date("2026-11-19T08:51:00Z");
		const bareVisit = await checkBareVisit(PAGE, "Mozilla/5.0 Chrome/157", { fetch: decoyingSite, assertPublicHost: async () => {}, now });
		expect(bareVisit).toEqual({ url: PAGE, reachedUrl: "https://href.li/?https://example.com", status: 200, checkedAt: "2026-11-19T08:51:00.000Z" });
		expect(bareVisitLeftSite({ bareVisit: bareVisit! })).toBe(true);
		expect(bareVisitFailed({ bareVisit: bareVisit! })).toBe(false);
		const open = async () => new Response("<html>login</html>", { status: 200 });
		expect(bareVisitLeftSite({ bareVisit: (await checkBareVisit(PAGE, undefined, { fetch: open as unknown as typeof fetch, assertPublicHost: async () => {}, now }))! })).toBe(false);
		const notFound = async () => new Response("Not Found", { status: 404 });
		const failedVisit = await checkBareVisit(PAGE, undefined, { fetch: notFound as unknown as typeof fetch, assertPublicHost: async () => {}, now });
		expect(failedVisit).toEqual({ url: PAGE, reachedUrl: PAGE, status: 404, checkedAt: "2026-11-19T08:51:00.000Z" });
		expect(bareVisitLeftSite({ bareVisit: failedVisit! })).toBe(false);
		expect(bareVisitFailed({ bareVisit: failedVisit! })).toBe(true);
		const down = async () => { throw new TypeError("fetch failed"); };
		expect(await checkBareVisit(PAGE, undefined, { fetch: down as unknown as typeof fetch, assertPublicHost: async () => {}, now })).toBeUndefined();
	});

	test("the report says how victims reach the page, what a direct visit gets, and how to see it, before anything a provider may cut", () => {
		const gate = { ...accessGateOf(ROOT_HOPS, PAGE)!, bareVisit: { url: PAGE, reachedUrl: "https://href.li/?https://example.com", checkedAt: "2026-11-19T08:51:00.000Z" } };
		const statements = accessGateStatements(gate, PAGE, "https://phishing.support/submissions/2");
		expect(statements).toEqual([
			`Victims are sent to ${ENTRY}, a link on another site, which first has them pass a check page of its own and then forwards each of them to lbbvw.com.`,
			`Each visitor arrives with a one-time link whose token is valid for only 2 minutes (ours: ${TICKET.slice(0, 157)}...); it sets a session and moves on to ${PAGE}, which shows the page only with that session.`,
			`Opened without that session, ${PAGE} sends visitors to https://href.li/?https://example.com (checked 2026-11-19T08:51:00.000Z): that is the kit hiding from reviewers and scanners, not the page being gone.`,
			`To see the page, follow ${ENTRY} in a browser and continue straight through; our capture of what victims see, with screenshots, is at https://phishing.support/submissions/2.`,
		]);
		const evidence = buildWebsiteReportEvidence(
			{ finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "3. Sign in with your Microsoft account", impersonatedBrand: { name: "Microsoft OneDrive", officialUrl: "https://www.microsoft.com/" } } as never,
			{ navigationHops: CASE_HOPS, reporterUserAgent: "Mozilla/5.0 Chrome/157", accessGate: gate, caseUrl: "https://phishing.support/submissions/2" },
		);
		expect(evidence.indexOf("Victims are sent to")).toBeGreaterThan(evidence.indexOf("official website"));
		expect(evidence.indexOf("Victims are sent to")).toBeLessThan(evidence.indexOf("User-Agent"));
		for (const statement of statements) expect(evidence).toContain(statement);

		// An entry that only forwards (a link shortener) to a page open to anyone: one plain sentence.
		expect(accessGateStatements({ entryUrl: "https://bit.ly/x", entryStep: false, bareVisit: { url: PAGE, reachedUrl: PAGE, checkedAt: "2026-11-19T08:51:00.000Z" } }, PAGE)).toEqual([
			"Victims are sent to https://bit.ly/x, a link on another site, which forwards each of them to lbbvw.com.",
		]);
		// A site that turns direct visits away with no entry or token we saw.
		expect(accessGateStatements({ bareVisit: gate.bareVisit }, PAGE)).toEqual([
			`Opened directly, ${PAGE} sends visitors to https://href.li/?https://example.com (checked 2026-11-19T08:51:00.000Z): that is the kit hiding from reviewers and scanners, not the page being gone.`,
			"To see the page, follow the link a victim received.",
		]);
		expect(accessGateStatements(undefined, PAGE)).toEqual([]);

		// A same-host HTTP 404 on a gated second-stage endpoint warns reviewers to start from the doorway.
		const gated404 = {
			entryUrl: "https://jluxecspa.com/invite.html",
			entryStep: true,
			bareVisit: { url: "https://gold.bigelephant009.com/e", reachedUrl: "https://gold.bigelephant009.com/e", status: 404, checkedAt: "2026-12-14T07:45:00.000Z" },
		};
		expect(accessGateStatements(gated404, "https://gold.bigelephant009.com/e", "https://phishing.support/submissions/390845978531338690")).toEqual([
			"Victims are sent to https://jluxecspa.com/invite.html, a link on another site, which first has them pass a check page of its own and then forwards each of them to gold.bigelephant009.com.",
			"Opened directly, https://gold.bigelephant009.com/e returns HTTP 404 (checked 2026-12-14T07:45:00.000Z): that is the kit gating access behind the entry flow, not the page being gone.",
			"To see the page, follow https://jluxecspa.com/invite.html in a browser and continue straight through; our capture of what victims see, with screenshots, is at https://phishing.support/submissions/390845978531338690.",
		]);
		expect(accessGateNotice(gated404, "https://gold.bigelephant009.com/e")).toBe(
			"Note: Opening https://gold.bigelephant009.com/e directly returns HTTP 404 instead of showing the reported page; follow https://jluxecspa.com/invite.html first.",
		);
		expect(accessGateNotice({ entryUrl: "https://jluxecspa.com/invite.html" }, "https://gold.bigelephant009.com/e")).toBe(
			"Note: https://gold.bigelephant009.com/e is reached via https://jluxecspa.com/invite.html on another site and may not render when opened directly.",
		);
		expect(accessGateNotice(undefined, PAGE)).toBeUndefined();
	});
});
