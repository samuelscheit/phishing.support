import { describe, expect, test } from "bun:test";

import { enqueueHtmlRedirectSiblings, extractInlineRedirectSiblings, HTML_SIBLING_SOURCE } from "./html_siblings";

const ALCOVE_OS_GATE_HTML = `<!doctype html>
<html>
<head>
  <script>
    (() => {
      'use strict';
      const redirectEnabled = true;
      const windowsSiteUrl = 'https://alcovewin.com/';
      const ua = navigator.userAgent || '';
      const touchMac = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
      const isMacDesktop = !touchMac && !/iPad|iPhone|iPod|Android/i.test(ua) && /Macintosh|Mac OS X/i.test(ua);
      if (!redirectEnabled || isMacDesktop) return;
      const target = new URL(windowsSiteUrl);
      location.replace(target.toString());
    })();
  </script>
</head>
<body>Alcove</body>
</html>`;

describe("extractInlineRedirectSiblings", () => {
	test("extracts cross-origin OS-gate redirect targets like windowsSiteUrl", () => {
		expect(extractInlineRedirectSiblings(ALCOVE_OS_GATE_HTML, "https://alcovemac.net/?twclid=abc")).toEqual([
			"https://alcovewin.com/",
		]);
	});

	test("extracts direct location.replace / location.href targets inside UA-gated scripts", () => {
		const html = `<script>
			if (/Windows/i.test(navigator.userAgent)) {
				window.location.replace("https://win-drop.net/setup");
			} else if (/Linux/i.test(navigator.platform)) {
				location.href = 'https://linux-drop.net/';
			}
		</script>`;
		expect(extractInlineRedirectSiblings(html, "https://mac-drop.net/")).toEqual([
			"https://linux-drop.net/",
			"https://win-drop.net/setup",
		]);
	});

	test("ignores scripts without OS/UA gating, external scripts, same-site URLs, and non-public hosts", () => {
		const html = `
			<script src="https://cdn.other.net/app.js"></script>
			<script>
				const windowsSiteUrl = 'https://not-gated.net/';
			</script>
			<script>
				if (/Windows/i.test(navigator.userAgent)) {
					const windowsSiteUrl = 'https://sub.alcovemac.net/win';
					const fallbackUrl = 'http://127.0.0.1/local';
					location.href = 'https://alcovemac.net/other';
				}
			</script>
		`;
		expect(extractInlineRedirectSiblings(html, "https://alcovemac.net/")).toEqual([]);
	});
});

describe("enqueueHtmlRedirectSiblings", () => {
	test("submits new non-popular siblings and skips popular or already-submitted domains", async () => {
		const html = `<script>
			if (/Windows/i.test(navigator.userAgent)) {
				const windowsSiteUrl = 'https://alcovewin.com/';
				const fallbackUrl = 'https://popular.com/';
				location.replace('https://known-sibling.net/');
			}
		</script>`;
		const submitted: Array<{ url: string; source?: string; fairKey?: string }> = [];
		const result = await enqueueHtmlRedirectSiblings(
			{ submissionId: 390398027598139562n, pageUrl: "https://alcovemac.net/" },
			{
				loadHopHtmlBodies: async () => [html],
				loadPopularDomains: async () => new Set(["popular.com"]) as never,
				findSubmissionIdByDedupeKey: async (key) => (key.includes("known-sibling.net") ? 9n : undefined),
				submit: async (opts) => {
					submitted.push({ url: opts.url, source: opts.source, fairKey: opts.fairKey });
					return { id: 1n, status: "queued" };
				},
			},
		);

		expect(result).toEqual(["https://alcovewin.com/"]);
		expect(submitted).toEqual([{
			url: "https://alcovewin.com/",
			source: `${HTML_SIBLING_SOURCE}:390398027598139562`,
			fairKey: `source:${HTML_SIBLING_SOURCE}`,
		}]);
	});
});
