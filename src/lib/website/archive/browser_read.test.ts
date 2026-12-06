import { afterAll, describe, expect, test } from "bun:test";

import { chromiumAvailable, launchTestChromium } from "../../browser/task/test_helpers";
import { readInBrowser } from "./browser_read";

/** Cloudflare's managed challenge as a plain request and a browser first meet it; `pass` lets the page's script ask again with its token. */
const challengePage = (pass: boolean) => `<html><head><title>Just a moment...</title></head><body><div id="challenge-running">Performing security verification</div>
${pass ? `<script>setTimeout(() => { location.href = "/?__cf_chl_tk=t0k3n"; }, 400);</script>` : ""}</body></html>`;
const challenged = (pass: boolean) => new Response(challengePage(pass), { status: 403, headers: { "content-type": "text/html", server: "cloudflare", "cf-mitigated": "challenge" } });

const mirror = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(`<html><head><title>Rolling Slots</title></head><body><h1>Willkommen</h1></body></html>`, { headers: { "content-type": "text/html" } }) });
/** The brand's site: behind the challenge until it passed, then redirecting to its mirror. */
const official = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch: (request) => {
		const url = new URL(request.url);
		if (url.pathname === "/stuck") return challenged(false);
		if (url.searchParams.has("__cf_chl_tk")) return new Response(null, { status: 302, headers: { location: "/", "set-cookie": "cf_clearance=1; Path=/" } });
		if (!request.headers.get("cookie")?.includes("cf_clearance=1")) return challenged(true);
		return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${mirror.port}/de` } });
	},
});
afterAll(() => {
	official.stop(true);
	mirror.stop(true);
});

const options = (settleMs: number) => ({ signal: AbortSignal.timeout(60_000), egress: "residential" as const, maxBytes: 1024 * 1024, settleMs });

describe.skipIf(!chromiumAvailable)("an official site read in a browser past its bot check, in a real browser", () => {
	test("a challenge that passes: the page it redirects to, through the site's own redirect, without the challenge's request", async () => {
		const start = `http://127.0.0.1:${official.port}/`;
		const page = await readInBrowser(start, options(15_000), { getBrowser: () => launchTestChromium() });
		expect(page).toMatchObject({ url: `http://127.0.0.1:${mirror.port}/de`, hops: [start, `http://127.0.0.1:${mirror.port}/de`], status: 200 });
		expect(page!.body.toString()).toContain("Willkommen");
	}, 60_000);

	test("a challenge that never passes is no page", async () => {
		expect(await readInBrowser(`http://127.0.0.1:${official.port}/stuck`, options(1_500), { getBrowser: () => launchTestChromium() })).toBeUndefined();
	}, 60_000);
});
