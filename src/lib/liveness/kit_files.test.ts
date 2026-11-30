import { describe, expect, test } from "bun:test";

import { sha256Hex } from "../util/hash";
import type { WebsiteKitResource } from "../website/types";
import { distinctiveKitFiles, isDistinctiveKitCandidate, isPublicKitHost } from "./kit_files";

const body = (label: string) => `/* ${label} */${"x".repeat(2_000)}`;
const script = (url: string, label = url): WebsiteKitResource => {
	const source = body(label);
	return { url, mimeType: "application/javascript", size: Buffer.byteLength(source), sha256: sha256Hex(source) };
};

const noShared = async () => false;
const noPopular = async () => new Set<string>();

describe("distinctiveKitFiles", () => {
	test("excludes Google gstatic OneGoogle script (regression for bharathelectrochem.com 404 false positive)", async () => {
		const gstatic = script(
			"https://www.gstatic.com/og/_/js/k=og.qtm.en_US.abc123.es5.O/rt=j/m=qabr,q_dnp,qapid/exm=qaaw,qadd,qaid,qein/d=1/ed=1/rs=AA2YrTv123456",
			"gstatic-og",
		);
		const own = script("https://bharathelectrochem.com/assets/login-kit.js", "own-kit");
		const files = await distinctiveKitFiles({ kitResources: [gstatic, own] }, 1n, { isShared: noShared, loadPopularDomains: noPopular });
		expect(files.map((file) => file.url)).toEqual([own.url]);
	});

	test("excludes scripts served from well-known public, CDN, analytics and widget hosts", async () => {
		const thirdParty = [
			"https://ajax.googleapis.com/ajax/libs/webfont/1.6.26/webfont.js",
			"https://www.google.com/js/bg/abc123.js",
			"https://www.googletagmanager.com/gtag/js?id=G-12345",
			"https://www.google-analytics.com/analytics.js",
			"https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js",
			"https://securepubads.g.doubleclick.net/tag/js/gpt.js",
			"https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.0.6/purify.min.js",
			"https://challenges.cloudflare.com/turnstile/v0/api.js",
			"https://static.cloudflareinsights.com/beacon.min.js",
			"https://cdn.jsdelivr.net/npm/htmx.org@1.9.10/dist/htmx.min.js",
			"https://unpkg.com/alpinejs@3.13.3/dist/cdn.min.js",
			"https://maxcdn.bootstrapcdn.com/bootstrap/3.4.1/js/bootstrap.min.js",
			"https://kit.fontawesome.com/1234567890.js",
			"https://use.typekit.net/abc123.js",
			"https://player.vimeo.com/api/player.js",
			"https://www.youtube.com/iframe_api",
			"https://s.ytimg.com/yts/jsbin/www-widgetapi.js",
			"https://connect.facebook.net/en_US/sdk.js",
			"https://static.xx.fbcdn.net/rsrc.php/v3/y1/r/abc.js",
			"https://platform.twitter.com/widgets.js",
			"https://abs.twimg.com/responsive-web/client-web/main.js",
			"https://ajax.aspnetcdn.com/ajax/jQuery/custom-loader.js",
			"https://az416426.vo.msecnd.net/scripts/b/ai.2.min.js",
			"https://a.akamaihd.net/assets/player.js",
			"https://js.hcaptcha.com/1/api.js",
			"https://js.stripe.com/v3/",
		].map((url) => script(url));
		const files = await distinctiveKitFiles({ kitResources: thirdParty }, 1n, { isShared: noShared, loadPopularDomains: noPopular });
		expect(files).toEqual([]);
	});

	test("excludes scripts from top-ranked Tranco domains while preserving attacker backends and multi-tenant platforms", async () => {
		const brand = script("https://static.brand-example.com/bundle.js", "brand");
		const attackerBackend = script("https://cdn.kit-backend.net/x/loader.js", "backend");
		const workerTenant = script("https://phish-kit.workers.dev/app.js", "worker");
		const cloudfrontTenant = script("https://d1234abcdef.cloudfront.net/kit.js", "cloudfront");
		const gcsBucket = script("https://storage.googleapis.com/attacker-bucket/kit.js", "gcs");

		const files = await distinctiveKitFiles(
			{ kitResources: [brand, attackerBackend, workerTenant, cloudfrontTenant, gcsBucket] },
			1n,
			{ isShared: noShared, loadPopularDomains: async () => new Set(["brand-example.com", "workers.dev", "cloudfront.net", "googleapis.com"]) },
		);
		expect(files.map((file) => file.url).sort()).toEqual([
			attackerBackend.url,
			cloudfrontTenant.url,
			gcsBucket.url,
			workerTenant.url,
		].sort());
	});

	test("falls back to built-in public domains when Tranco fails to load", async () => {
		const gstatic = script("https://www.gstatic.com/og/_/js/k=og.qtm.en_US.x/rt=j", "gstatic");
		const own = script("https://evil-kit.net/app.js", "own");
		const files = await distinctiveKitFiles(
			{ kitResources: [gstatic, own] },
			1n,
			{ isShared: noShared, loadPopularDomains: async () => { throw new Error("Tranco unavailable"); } },
		);
		expect(files.map((file) => file.url)).toEqual([own.url]);
	});

	test("excludes a site's framework and bundler chunks, by name or by the content its capture read: the same bytes on every app built alike", async () => {
		const framework = script("https://indemnity-insurance.pages.dev/_next/static/chunks/framework-a070cbfff3c750c5.js", "framework");
		const runtime = script("https://kit-test.com/_next/static/chunks/turbopack-80da49f704d6686a.js", "runtime");
		const renamed = { ...script("https://kit-test.com/static/app-shell.js", "react"), thirdParty: "react, react-dom, scheduler" };
		const own = script("https://kit-test.com/_next/static/chunks/pages/index-5964dacf692a3075.js", "own");
		const jquery = script("https://kit-test.com/js/jquery-3.7.1.min.js", "jquery");
		const files = await distinctiveKitFiles({ kitResources: [framework, runtime, renamed, jquery, own] }, 1n, { isShared: noShared, loadPopularDomains: noPopular });
		expect(files.map((file) => file.url)).toEqual([own.url]);
	});

	test("keeps a page chunk whose content the capture judged the app's own, and a kit file merely named after a library word", async () => {
		// Next.js's `pages/_app` holds the app's code (a Telegram call is common there); its content verdict is final.
		const app = { ...script("https://kit-test.com/_next/static/chunks/pages/_app-b110beaf8232503c.js", "app"), thirdParty: null };
		const named = script("https://kit-test.com/js/react-login.js", "login");
		const files = await distinctiveKitFiles({ kitResources: [app, named] }, 1n, { isShared: noShared, loadPopularDomains: noPopular });
		expect(files.map((file) => file.url).sort()).toEqual([app.url, named.url].sort());
	});

	test("isPublicKitHost and isDistinctiveKitCandidate agree on stylesheets, library paths and hosts", () => {
		expect(isPublicKitHost("www.gstatic.com")).toBe(true);
		expect(isPublicKitHost("storage.googleapis.com")).toBe(false);
		expect(isPublicKitHost("cdn.kit-backend.net")).toBe(false);
		expect(isPublicKitHost("cdn.brand-example.com", new Set(["brand-example.com"]))).toBe(true);

		expect(isDistinctiveKitCandidate({ sha256: "a".repeat(64), kind: "stylesheet", url: "https://evil.example/a.css", size: 2_000 })).toBe(false);
		expect(isDistinctiveKitCandidate({ sha256: "a".repeat(64), kind: "script", url: "https://evil.example/js/jquery.min.js", size: 2_000, thirdParty: "jquery library file" })).toBe(false);
		expect(isDistinctiveKitCandidate({ sha256: "a".repeat(64), kind: "script", url: "https://www.gstatic.com/og/_/js/foo", size: 2_000 })).toBe(false);
		expect(isDistinctiveKitCandidate({ sha256: "a".repeat(64), kind: "script", url: "https://evil.example/js/kit.js", size: 2_000 })).toBe(true);
	});
});
