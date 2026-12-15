import { describe, expect, test } from "bun:test";

import { hostRegistration, isPlatformHost, siteGroupOf, siteOf } from "./registered_domain";

describe("siteOf", () => {
	test("hosts of one registered domain are one site, each platform tenant a site of its own", () => {
		expect(siteOf("login.Example.com.")).toEqual({ site: "example.com" });
		expect(siteOf("trustwallet.com-info.vip")).toEqual({ site: "com-info.vip" });
		expect(siteOf("kit.pages.dev")).toEqual({ site: "kit.pages.dev", platform: "pages.dev" });
		expect(siteOf("a.kit.pages.dev").site).not.toBe(siteOf("other.pages.dev").site);
		expect(siteOf("203.0.113.7")).toEqual({ site: "203.0.113.7" });
		expect(siteOf("localhost")).toEqual({ site: "localhost" });
	});

	test("platforms the public suffix list leaves out still make their customers' hosts tenants", () => {
		expect(siteOf("xfinityy111.weebly.com")).toEqual({ site: "xfinityy111.weebly.com", platform: "weebly.com" });
		expect(siteOf("www.kit.Flazio.online")).toEqual({ site: "kit.flazio.online", platform: "flazio.online" });
		expect(siteOf("u20055169.ct.sendgrid.net")).toEqual({ site: "u20055169.ct.sendgrid.net", platform: "ct.sendgrid.net" });
		expect(siteOf("usc1.contabostorage.com")).toEqual({ site: "usc1.contabostorage.com", platform: "contabostorage.com" });
		expect(siteOf("vmi3845022.contaboserver.net")).toEqual({ site: "vmi3845022.contaboserver.net", platform: "contaboserver.net" });
		expect(siteOf("wordpress-12345.cloudwaysapps.com")).toEqual({ site: "wordpress-12345.cloudwaysapps.com", platform: "cloudwaysapps.com" });
		expect(siteOf("notchy.s.gy")).toEqual({ site: "notchy.s.gy", platform: "s.gy" });
		expect(siteOf("notchy.short.gy")).toEqual({ site: "notchy.short.gy", platform: "short.gy" });
		// The platform's own hosts are its own site, and a lookalike domain is no tenant.
		expect(siteOf("weebly.com")).toEqual({ site: "weebly.com" });
		expect(siteOf("www.sendgrid.net")).toEqual({ site: "sendgrid.net" });
		expect(siteOf("login.notweebly.com")).toEqual({ site: "notweebly.com" });
	});
});

describe("hostRegistration", () => {
	test("a host is looked up by the domain its registry holds", () => {
		expect(hostRegistration("trustwallet.com-info.vip")).toEqual({ domain: "com-info.vip" });
		expect(hostRegistration("eu-north-1.signin.aws.kippertranslation.com")).toEqual({ domain: "kippertranslation.com" });
		expect(hostRegistration("pay.bdpay.com.bd")).toEqual({ domain: "bdpay.com.bd" });
		expect(hostRegistration("Example.COM.")).toEqual({ domain: "example.com" });
	});

	test("platform tenants are told from a brand's own hosts", () => {
		expect(hostRegistration("x.blogspot.com")).toEqual({ platformTenant: "x.blogspot.com" });
		expect(hostRegistration("KIT.web.app.")).toEqual({ platformTenant: "kit.web.app" });
		expect(hostRegistration("deep.kit.github.io")).toEqual({ platformTenant: "kit.github.io" });
		expect(hostRegistration("bucket.s3.amazonaws.com")).toEqual({ platformTenant: "bucket.s3.amazonaws.com" });
		expect(hostRegistration("sites.google.com")).toEqual({ platformTenant: "sites.google.com" });
		expect(hostRegistration("xfinityy111.weebly.com")).toEqual({ platformTenant: "xfinityy111.weebly.com" });
		expect(hostRegistration("contoso.sharepoint.com")).toEqual({ platformTenant: "contoso.sharepoint.com" });
		expect(hostRegistration("signin.amazonaws-us-gov.com")).toEqual({ domain: "amazonaws-us-gov.com" });
		expect(hostRegistration("forms.office.com")).toEqual({ domain: "office.com" });
		expect(hostRegistration("www.youtube.com")).toEqual({ domain: "youtube.com" });
	});

	test("a platform host itself is never an operator's domain, whether the public suffix list names it or not", () => {
		for (const host of ["onrender.com", "up.railway.app", "trycloudflare.com", "pages.dev", "weebly.com", "webnode.page", "flazio.online", "surge.sh", "canva.site", "my.canva.site", "sites.google.com"]) {
			expect(hostRegistration(host), host).toEqual({ platformTenant: host });
			expect(isPlatformHost(host), host).toBe(true);
			expect(siteGroupOf(`https://${host}/x`).domain, host).toBeUndefined();
		}
		// Its tenants are tenants, and a lookalike or a brand's own domain stays an operator's domain.
		expect(hostRegistration("app.up.railway.app")).toEqual({ platformTenant: "app.up.railway.app" });
		expect(hostRegistration("kit.surge.sh")).toEqual({ platformTenant: "kit.surge.sh" });
		expect(hostRegistration("www.kit.surge.sh")).toEqual({ platformTenant: "kit.surge.sh" });
		expect(hostRegistration("kit.my.canva.site")).toEqual({ platformTenant: "kit.my.canva.site" });
		expect(hostRegistration("kit.canva.site")).toEqual({ platformTenant: "kit.canva.site" });
		for (const host of ["kit.onrender.com", "kit.surge.sh", "kit.weebly.com", "x.trycloudflare.com"]) expect(isPlatformHost(host), host).toBe(false);
		expect(hostRegistration("login.notsurge.sh")).toEqual({ domain: "notsurge.sh" });
		expect(hostRegistration("railway.app")).toEqual({ domain: "railway.app" });
		expect(isPlatformHost("railway.app")).toBe(false);
	});

	test("an IP or a bare public suffix has no registration", () => {
		expect(hostRegistration("203.0.113.7")).toBeUndefined();
		expect(hostRegistration("2001:db8::1")).toBeUndefined();
		expect(hostRegistration("co.uk")).toBeUndefined();
	});
});

describe("siteGroupOf", () => {
	const group = (url: string) => siteGroupOf(url);
	test("every subdomain of a registered domain is the domain's group", () => {
		expect(group("https://a.b.slon10.to/login")).toEqual({ key: "slon10.to", domain: "slon10.to" });
		expect(group("https://slon10.to/")).toEqual({ key: "slon10.to", domain: "slon10.to" });
		expect(group("https://WWW.Slon10.To./x")).toEqual({ key: "slon10.to", domain: "slon10.to" });
		expect(group("https://login.example.co.uk/")).toEqual({ key: "example.co.uk", domain: "example.co.uk" });
		expect(group("https://xn--80ak6aa92e.com/")).toEqual({ key: "xn--80ak6aa92e.com", domain: "xn--80ak6aa92e.com" });
		expect(group("https://пример.рф/")).toEqual({ key: "xn--e1afmkfd.xn--p1ai", domain: "xn--e1afmkfd.xn--p1ai" });
	});

	test("a platform's tenant is its own group, with its own subdomains, never the platform's domain", () => {
		expect(group("https://kit.pages.dev/")).toEqual({ key: "kit.pages.dev" });
		expect(group("https://preview.kit.pages.dev/")).toEqual({ key: "kit.pages.dev" });
		expect(group("https://foo.bar.workers.dev/")).toEqual({ key: "bar.workers.dev" });
		expect(group("https://user.github.io/repo")).toEqual({ key: "user.github.io" });
		expect(group("https://kit.weebly.com/")).toEqual({ key: "kit.weebly.com" });
		expect(group("https://x.y.flazio.online/")).toEqual({ key: "y.flazio.online" });
	});

	test("a path tenant of a shared host is its own group", () => {
		expect(group("https://sites.google.com/view/kit-one/home")).toEqual({ key: "sites.google.com/view/kit-one" });
		expect(group("https://sites.google.com/view/kit-two")).toEqual({ key: "sites.google.com/view/kit-two" });
		expect(group("https://uk.trustpilot.com/review/britsino.io")).toEqual({ key: "uk.trustpilot.com/review/britsino.io" });
		expect(group("https://www.trustpilot.com/review/other.example")).toEqual({ key: "www.trustpilot.com/review/other.example" });
	});

	test("Google open-redirectors are keyed by their destination rather than collapsing into google.com", () => {
		expect(group("https://apis.google.com/additnow/l?applicationid=6767777&__ls=ogb&__lu=https://gls-it-glsitaly.onrender.com/")).toEqual({
			key: "apis.google.com/additnow/l->gls-it-glsitaly.onrender.com",
		});
		expect(group("https://www.google.com/url?q=https://phish.example/login")).toEqual({
			key: "www.google.com/url->phish.example",
		});
		expect(group("https://google.com/share.google?q=https://app.trustwalletportal.icu/")).toEqual({
			key: "google.com/share.google->trustwalletportal.icu",
		});
		expect(group("https://google.com/share.google?q=opaqueToken123")).toEqual({
			key: "google.com/share.google?opaqueToken123",
		});
	});

	test("an address is its own group", () => {
		expect(group("http://85.215.226.225/Netflix/")).toEqual({ key: "85.215.226.225" });
		expect(group("http://[2001:db8::1]/")).toEqual({ key: "[2001:db8::1]" });
	});
});
