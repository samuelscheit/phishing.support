import { describe, expect, test } from "bun:test";

import { navigationHop as hop } from "../test_helpers";
import { detectHopBodyEvasionSignals, detectPageEvasionSignals, notableEvasionScriptUrls } from "./evasion";

describe("evasion signal detection", () => {
	test("detects disable-devtool, keyboard/contextmenu blocks, selection lock, bot meta tags, and decoy SEO metadata", () => {
		// Excerpt from production case 386571237746282512 (meusitehostgator.com.br/bota/).
		const html = `
			<meta name="robots" content="noindex, nofollow, noarchive">
			<meta name="googlebot" content="noindex, nofollow">
			<meta property="og:url" content="https://juns.store/" />
			<script disable-devtool-auto src='https://cdn.jsdelivr.net/npm/disable-devtool'></script>
			<script type="application/ld+json">{"@type":"Store","url":"https://juns.store/"}</script>
			<script>
				document.addEventListener('contextmenu', event => event.preventDefault());
				document.onkeydown = function (e) { if (e.keyCode == 123) { return false; } };
				document.onselectstart = function () { return false; };
			</script>
			<style>body { user-select: none; }</style>
		`;
		const signals = detectPageEvasionSignals({
			url: "https://kundservv1795721673490.2241429.meusitehostgator.com.br/bota/",
			html,
			kitResources: [{ url: "https://cdn.jsdelivr.net/npm/disable-devtool", mimeType: "application/javascript", size: 12000, sha256: "a".repeat(64) }],
		});
		expect(signals).toEqual([
			"loads anti-DevTools script (https://cdn.jsdelivr.net/npm/disable-devtool)",
			"blocks right-click context menu and DevTools/source keyboard shortcuts (e.g. F12 / Ctrl+Shift+I)",
			"disables text selection",
			"includes crawler-exclusion meta tags targeting search bots",
			"embeds decoy SEO/JSON-LD metadata referencing unrelated site(s): juns.store",
		]);
	});

	test("returns nothing for an ordinary page without evasion techniques", () => {
		const signals = detectPageEvasionSignals({
			url: "https://www.google.com/",
			html: `<html><head><meta property="og:url" content="https://www.google.com/"></head><body>Search</body></html>`,
		});
		expect(signals).toEqual([]);
	});

	test("detects no-referrer meta-refresh redirector hop bodies", () => {
		// Excerpt from production case 386572393528692764 (trk.port-type-previous-building.run/proceed2).
		const hops = [
			hop(0, "https://www.table-fire-plumb.autos/1k8rst2fu/l", { status: 302, redirectTo: "https://trk.port-type-previous-building.run/proceed2" }),
			hop(1, "https://trk.port-type-previous-building.run/proceed2", { status: 200, redirectTo: "https://trk.port-type-previous-building.run/gg/twyx", contentCaptured: false }),
			hop(2, "https://www.google.com/", { status: 200, contentCaptured: true }),
		];
		const detected = detectHopBodyEvasionSignals(hops, [
			{ hopIndex: 1, body: Buffer.from(`<html><meta name="referrer" content="no-referrer" /><meta http-equiv="refresh" content="0; url=/gg/twyx"></html>`) },
		]);
		expect(detected).toEqual([
			{ url: "https://trk.port-type-previous-building.run/proceed2", signals: ["uses a no-referrer meta-refresh redirector hop"] },
		]);
	});

	test("notableEvasionScriptUrls picks out anti-analysis scripts only", () => {
		expect(notableEvasionScriptUrls([
			{ url: "https://cdn.jsdelivr.net/npm/bootstrap@5/dist/js/bootstrap.min.js", mimeType: "application/javascript", size: 100, sha256: "a".repeat(64) },
			{ url: "https://cdn.jsdelivr.net/npm/disable-devtool", mimeType: "application/javascript", size: 100, sha256: "b".repeat(64) },
		])).toEqual(["https://cdn.jsdelivr.net/npm/disable-devtool"]);
	});

	test("detects inline outerWidth/innerWidth DevTools probes that wipe the DOM and selectstart listeners", () => {
		// Excerpt from production cases 386642078861365249 (macos-app.org) & 385908436119851012 (macorax.com).
		const html = `<!doctype html><html><body><script>
			document.addEventListener('contextmenu', function (e) { e.preventDefault(); });
			document.addEventListener('selectstart', function (e) { e.preventDefault(); });
			document.addEventListener('keydown', function (e) { if (e.key === 'F12') { e.preventDefault(); } });
			function checkDevTools() {
				const widthDifference = window.outerWidth - window.innerWidth;
				const heightDifference = window.outerHeight - window.innerHeight;
				if (widthDifference > 160 || heightDifference > 160) {
					document.documentElement.innerHTML = '';
					document.documentElement.style.display = 'none';
				}
			}
			setInterval(checkDevTools, 500);
		</script></body></html>`;
		expect(detectPageEvasionSignals({ url: "https://macos-app.org/", html })).toEqual([
			"blocks right-click context menu and DevTools/source keyboard shortcuts (e.g. F12 / Ctrl+Shift+I)",
			"probes outerWidth/innerWidth or outerHeight/innerHeight for DevTools and wipes/hides the DOM",
			"disables text selection",
		]);
		// Raw captured hop bodies >16 KB still surface inline anti-DevTools scripts even if the live DOM was wiped.
		const padded = `<html><body>${"<!-- pad -->".repeat(1600)}${html}</body></html>`;
		expect(padded.length).toBeGreaterThan(16_384);
		const hops = [hop(0, "https://macos-app.org/", { status: 200, contentCaptured: true })];
		expect(detectHopBodyEvasionSignals(hops, [{ hopIndex: 0, body: Buffer.from(padded) }])).toEqual([
			{
				url: "https://macos-app.org/",
				signals: [
					"blocks right-click context menu and DevTools/source keyboard shortcuts (e.g. F12 / Ctrl+Shift+I)",
					"probes outerWidth/innerWidth or outerHeight/innerHeight for DevTools and wipes/hides the DOM",
					"disables text selection",
				],
			},
		]);
	});
});
