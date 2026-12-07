import { describe, expect, test } from "bun:test";

import { isPlatformOwnUrl, isSameWebsite, websiteSite, websiteSiteName } from "./site";

describe("website site identity", () => {
	test("an ordinary host is one site whatever the path", () => {
		expect(websiteSite("https://login-netflix.example.com/signin?x=1")).toBe("login-netflix.example.com");
		expect(isSameWebsite("http://kit.example.com/", "https://kit.example.com/login")).toBe(true);
		expect(isSameWebsite("https://kit.example.com/", "https://www.kit.example.com/")).toBe(false);
	});

	test("each Google Sites site is its own site", () => {
		expect(websiteSite("https://sites.google.com/view/revert-change")).toBe("sites.google.com/view/revert-change");
		expect(websiteSite("https://sites.google.com/view/Revert-Change/home?authuser=0")).toBe("sites.google.com/view/revert-change");
		expect(websiteSite("https://sites.google.com/example.org/intranet/page")).toBe("sites.google.com/example.org/intranet");
		expect(isSameWebsite("https://sites.google.com/view/revert-change", "https://sites.google.com/view/start-trezor-suite")).toBe(false);
		expect(isSameWebsite("https://sites.google.com/view/revert-change", "https://sites.google.com/view/revert-change/login")).toBe(true);
	});

	test("the platform's own pages without a tenant path stay the bare host", () => {
		expect(websiteSite("https://sites.google.com/")).toBe("sites.google.com");
		expect(websiteSite("https://bit.ly")).toBe("bit.ly");
	});

	test("Google's own frontend files on a path-tenant host are no tenant's, whatever their path's depth (production: Apps Script's runtime linked 9 unrelated apps)", () => {
		const runtime = "https://script.google.com/static/macros/client/js/2047141887-warden_bin_i18n_warden.js";
		expect(websiteSite(runtime)).toBe("script.google.com");
		expect(isPlatformOwnUrl(runtime)).toBe(true);
		expect(isPlatformOwnUrl("https://script.google.com/static/macros/client/css/2208734863-mae_html_css_ltr.css")).toBe(true);
		expect(isPlatformOwnUrl("https://docs.google.com/static/forms/client/js/1234-formviewer_prod.js")).toBe(true);
		expect(isPlatformOwnUrl("https://drive.google.com/_/drive_fe/_/js/k=x")).toBe(true);
		expect(isPlatformOwnUrl("https://sites.google.com/_/atari/_/js/k=y")).toBe(true);
		expect(isPlatformOwnUrl("https://script.google.com/")).toBe(true);
		// A tenant's pages and files stay its own, also a path merely containing the platform's prefix.
		expect(isPlatformOwnUrl("https://script.google.com/macros/s/AKfy/exec")).toBe(false);
		expect(isPlatformOwnUrl("https://script.google.com/macros/s/static/exec")).toBe(false);
		expect(isPlatformOwnUrl("https://sites.google.com/view/static/kit.js")).toBe(false);
		expect(isPlatformOwnUrl("https://storage.googleapis.com/static/kit.js")).toBe(false);
		expect(isPlatformOwnUrl("https://storage.googleapis.com/_/kit.js")).toBe(false);
		// A host without path tenants is its own site: its files are judged elsewhere.
		expect(isPlatformOwnUrl("https://kit.pages.dev/static/kit.js")).toBe(false);
		expect(isPlatformOwnUrl("https://kit-test.com/static/js/app.js")).toBe(false);
	});

	test("Docs, Drive and Apps Script documents are told apart by their IDs", () => {
		expect(websiteSite("https://docs.google.com/forms/d/e/1FAIpQL-abc/viewform")).toBe("docs.google.com/forms/d/e/1FAIpQL-abc");
		expect(websiteSite("https://docs.google.com/forms/d/1AbC/edit")).toBe("docs.google.com/forms/d/1AbC");
		expect(websiteSite("https://docs.google.com/presentation/d/1XyZ/pub")).toBe("docs.google.com/presentation/d/1XyZ");
		expect(websiteSite("https://drive.google.com/file/d/1Qr/view")).toBe("drive.google.com/file/d/1Qr");
		expect(websiteSite("https://script.google.com/macros/s/AKfy/exec")).toBe("script.google.com/macros/s/AKfy");
	});

	test("short links and buckets keep their case-sensitive codes", () => {
		expect(websiteSite("https://bit.ly/AbC")).toBe("bit.ly/AbC");
		expect(isSameWebsite("https://bit.ly/AbC", "https://bit.ly/abc")).toBe(false);
		// Submission 375160822747370869 linked one share.google code; an earlier, unrelated code had taken the whole host.
		expect(websiteSite("https://share.google/xnf72t40tx4fzvKM2")).toBe("share.google/xnf72t40tx4fzvKM2");
		expect(isSameWebsite("https://share.google/xnf72t40tx4fzvKM2", "https://share.google/ZAq2FghpGquJH6ShL")).toBe(false);
		expect(websiteSite("https://storage.googleapis.com/savelinge/clearpath.html#frag")).toBe("storage.googleapis.com/savelinge");
		expect(websiteSite("https://github.com/Evil/repo/blob/main/x")).toBe("github.com/evil");
		expect(websiteSite("https://formsubmit.co/abc123token")).toBe("formsubmit.co/abc123token");
		expect(websiteSite("https://getform.io/f/xyz789")).toBe("getform.io/f/xyz789");
		expect(websiteSite("https://usebasin.com/f/qwe456")).toBe("usebasin.com/f/qwe456");
		expect(websiteSite("https://hooks.zapier.com/hooks/catch/12345/abcdef/")).toBe("hooks.zapier.com/hooks/catch/12345/abcdef");
	});

	test("display names never throw on stored garbage", () => {
		expect(websiteSiteName(undefined)).toBeNull();
		expect(websiteSiteName("not a url")).toBeNull();
		expect(websiteSiteName("https://sites.google.com/view/x")).toBe("sites.google.com/view/x");
	});
});
