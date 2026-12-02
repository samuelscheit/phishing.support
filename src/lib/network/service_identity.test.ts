import { describe, expect, test } from "bun:test";

import {
	isOwnServiceHost,
	isOwnServiceUrl,
	ownServiceBlockedUrlPatterns,
	ownServiceDomains,
} from "./service_identity";

describe("own-service domain guard", () => {
	test("always protects phishing.support and its subdomains across case, trailing dots, ports, and blob URLs", () => {
		expect(ownServiceDomains({})).toEqual(["phishing.support"]);

		for (const host of ["phishing.support", "PHISHING.SUPPORT.", "mail.phishing.support", "a.b.phishing.support."]) {
			expect(isOwnServiceHost(host, {}), host).toBeTrue();
		}
		for (const host of ["notphishing.support", "phishing.support.evil.com", "example.com", "104.21.74.178", ""]) {
			expect(isOwnServiceHost(host, {}), host).toBeFalse();
		}

		for (const url of [
			"https://phishing.support/abuse-reporting",
			"http://PHISHING.SUPPORT:8080/api/submissions/website",
			"https://www.phishing.support/",
			"blob:https://phishing.support/1234-5678",
			"blob:https://sub.phishing.support/1234-5678",
		]) {
			expect(isOwnServiceUrl(url, {}), url).toBeTrue();
		}
		for (const url of [
			"https://evil-phishing.support/",
			"https://phishing.support.attacker.example/login",
			"https://example.com/?next=https://phishing.support/",
			"mailto:support@phishing.support",
			"data:text/html,phishing.support",
			"not a url",
		]) {
			expect(isOwnServiceUrl(url, {}), url).toBeFalse();
		}
	});

	test("also protects deployment-configured NEXT_PUBLIC_SITE_URL and REPLY_DOMAIN", () => {
		const env = {
			NEXT_PUBLIC_SITE_URL: "https://staging.example.org/app",
			REPLY_DOMAIN: "reply.example.net.",
		};

		expect(ownServiceDomains(env)).toEqual(["phishing.support", "staging.example.org", "reply.example.net"]);
		expect(isOwnServiceHost("api.staging.example.org", env)).toBeTrue();
		expect(isOwnServiceUrl("https://reply.example.net/hook", env)).toBeTrue();
		expect(isOwnServiceHost("other.example.org", env)).toBeFalse();
		expect(ownServiceBlockedUrlPatterns(env)).toEqual([
			"*://phishing.support/*",
			"*://phishing.support:*/*",
			"*://*.phishing.support/*",
			"*://*.phishing.support:*/*",
			"*://staging.example.org/*",
			"*://staging.example.org:*/*",
			"*://*.staging.example.org/*",
			"*://*.staging.example.org:*/*",
			"*://reply.example.net/*",
			"*://reply.example.net:*/*",
			"*://*.reply.example.net/*",
			"*://*.reply.example.net:*/*",
		]);
	});
});
