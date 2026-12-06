import { describe, expect, test } from "bun:test";

import { SPAMHAUS_PROVIDER } from "./definition";
import { buildSpamhausSubmissionPayload, spamhausReason, spamhausSameObject, spamhausSourceKey, spamhausWebSource, storedSpamhausSubmissionPayload } from "./payload";
import { sha256Hex } from "../../../util/hash";

const DESCRIPTION = "The page asks visitors for a password, sign-in details, a verification code, or identity details.";

describe("what a web target is submitted as", () => {
	test("an attacker-registered host goes as its registrable domain, whatever subdomain the kit sits on", () => {
		expect(spamhausWebSource("secure-login.examplebank-verify.com", ["https://secure-login.examplebank-verify.com/signin?x=1"], false))
			.toEqual({ kind: "domain", object: "examplebank-verify.com" });
		expect(spamhausWebSource("examplebank-verify.co.uk", ["https://examplebank-verify.co.uk/"], false))
			.toEqual({ kind: "domain", object: "examplebank-verify.co.uk" });
		// A punycode host is submitted as the registry holds it.
		expect(spamhausWebSource("xn--pypal-4ve.com", ["https://xn--pypal-4ve.com/login"], false)).toEqual({ kind: "domain", object: "xn--pypal-4ve.com" });
	});

	test("a platform's tenant goes as its URL: submitting the platform's domain would list every other tenant", () => {
		for (const [host, url] of [
			["kit.onrender.com", "https://kit.onrender.com/login"],
			["kit-abc.vercel.app", "https://kit-abc.vercel.app/"],
			["kit.workers.dev", "https://kit.workers.dev/verify"],
			["kit.pages.dev", "https://kit.pages.dev/"],
			["kit.netlify.app", "https://kit.netlify.app/a"],
			["kit.github.io", "https://kit.github.io/wallet/"],
			["kit.weebly.com", "https://kit.weebly.com/"],
			["kit-default-rtdb.firebaseio.com", "https://kit-default-rtdb.firebaseio.com/x"],
			["sites.google.com", "https://sites.google.com/view/kit-login"],
			// The platform host itself is no party either.
			["pages.dev", "https://pages.dev/kit"],
		] as const) {
			expect(spamhausWebSource(host, [url], false), host).toEqual({ kind: "url", object: url });
		}
	});

	test("a popular site and an IP go as the URL", () => {
		expect(spamhausWebSource("docs.example-popular.com", ["https://docs.example-popular.com/forms/d/x"], true))
			.toEqual({ kind: "url", object: "https://docs.example-popular.com/forms/d/x" });
		expect(spamhausWebSource("45.33.32.156", ["http://45.33.32.156/wp/login.php"], false)).toEqual({ kind: "url", object: "http://45.33.32.156/wp/login.php" });
		expect(spamhausWebSource("2606:4700:4700::1111", ["http://[2606:4700:4700::1111]/x"], false)).toEqual({ kind: "url", object: "http://[2606:4700:4700::1111]/x" });
		// A private or documentation address is never a public target.
		expect(spamhausWebSource("203.0.113.7", ["http://203.0.113.7/x"], false)).toBeUndefined();
	});

	test("the first observed URL that belongs to the target is sent; none is no submission", () => {
		expect(spamhausWebSource("kit.onrender.com", ["https://other.example/a", "https://kit.onrender.com/b", "https://kit.onrender.com/c"], false))
			.toEqual({ kind: "url", object: "https://kit.onrender.com/b" });
		expect(spamhausWebSource("kit.onrender.com", ["https://other.example/a"], false)).toBeUndefined();
		expect(spamhausWebSource("kit.onrender.com", [], false)).toBeUndefined();
		// A URL beyond the stored field's length is skipped, not cut.
		const long = `https://kit.onrender.com/${"a".repeat(2_100)}`;
		expect(spamhausWebSource("kit.onrender.com", [long, "https://kit.onrender.com/short"], false)).toEqual({ kind: "url", object: "https://kit.onrender.com/short" });
		// Even a domain submission needs a URL that proves the site was seen.
		expect(spamhausWebSource("examplebank-verify.com", [], false)).toBeUndefined();
	});
});

describe("the reason", () => {
	test("stays within Spamhaus's 3,999 characters however long the evidence is, and names the case page", () => {
		const urls = Array.from({ length: 200 }, (_, index) => `https://kit.onrender.com/${"segment".repeat(20)}/${index}`);
		const reason = spamhausReason({
			target: "kit.onrender.com",
			observedUrls: urls,
			description: `${DESCRIPTION} ${"It also shows a fake invoice. ".repeat(500)}`,
			allegationCategory: "phishing",
			legalBrandUrl: "https://www.examplebank.com/",
			caseUrl: "https://phishing.support/c/123",
			source: "page",
		});
		expect(reason).toBeDefined();
		expect(reason!.length).toBeLessThanOrEqual(SPAMHAUS_PROVIDER.maximumReasonLength);
		expect(reason).toContain("Spamhaus Threat Intel Community");
		expect(reason!.endsWith("Case details and screenshots: https://phishing.support/c/123")).toBe(true);
		// The URL list is bounded so the narrative keeps its room.
		expect(reason!.startsWith(`Reported URLs:\n- ${urls[0]}\n`)).toBe(true);
		expect(reason!.split("\n").filter((line) => line.startsWith("- https://")).length).toBeLessThanOrEqual(20);
		// A blocklist holds no account: no ask to suspend one or to keep its records.
		expect(reason).not.toMatch(/suspend|retain|keep account/i);
	});

	test("an email's reason reads as an email report", () => {
		const reason = spamhausReason({ target: "phishing-email", observedUrls: [], description: "A phishing email impersonating a bank.", allegationCategory: "phishing", source: "email" });
		expect(reason).toContain("email is being submitted");
	});
});

describe("the stored payload", () => {
	const web = () => buildSpamhausSubmissionPayload({
		target: "secure-login.examplebank-verify.com",
		observedUrls: ["https://secure-login.examplebank-verify.com/signin"],
		description: DESCRIPTION,
		allegationCategory: "phishing",
		source: "page",
		popular: false,
	})!;

	test("reads back exactly what the builder wrote, and nothing else", () => {
		const payload = web();
		expect(payload.source).toEqual({ kind: "domain", object: "examplebank-verify.com" });
		expect(storedSpamhausSubmissionPayload(JSON.parse(JSON.stringify(payload)))).toEqual(payload);
		expect(storedSpamhausSubmissionPayload({ ...payload, source: { kind: "domain", object: "Examplebank-Verify.com" } })).toBeUndefined();
		expect(storedSpamhausSubmissionPayload({ ...payload, source: { kind: "ip", object: "203.0.113.7" } })).toBeUndefined();
		expect(storedSpamhausSubmissionPayload({ ...payload, source: { kind: "url", object: "javascript:alert(1)" } })).toBeUndefined();
		expect(storedSpamhausSubmissionPayload({ ...payload, report: { ...payload.report, reason: "x".repeat(4_000) } })).toBeUndefined();
		// No secret ever enters the stored draft.
		expect(JSON.stringify(payload)).not.toMatch(/bearer|api[_-]?key/i);
	});

	test("the threat type follows the allegation; one Spamhaus has no code for is no submission", () => {
		const build = (allegationCategory: string, target = "kit.onrender.com") => buildSpamhausSubmissionPayload({ target, observedUrls: [`https://${target}/x`], description: DESCRIPTION, allegationCategory, source: "page", popular: false });
		expect(web().report.threatType).toBe("phish");
		expect(build("fraud")?.report.threatType).toBe("scam");
		expect(build("fraud", "shop-fraud-kit.com")?.source).toEqual({ kind: "domain", object: "shop-fraud-kit.com" });
		expect(build("malware")).toBeUndefined();
		expect(build("copyright")).toBeUndefined();
		const email = { target: "phishing-email", observedUrls: [], description: "A fraud email.", source: "email" as const, message: { artifactId: "7", sha256: "a".repeat(64), bytes: 10 } };
		expect(buildSpamhausSubmissionPayload({ ...email, allegationCategory: "fraud" })).toBeUndefined();
		// A stored threat type that is not a pinned code for its kind is refused.
		expect(storedSpamhausSubmissionPayload({ ...web(), report: { ...web().report, threatType: "scam-ish" } })).toBeUndefined();
		expect(storedSpamhausSubmissionPayload({ ...build("fraud")!, source: { kind: "email", artifactId: "7", sha256: "a".repeat(64), bytes: 10 } })).toBeUndefined();
	});

	test("an email above 150 KB is no submission", () => {
		const base = { target: "phishing-email", observedUrls: [], description: "A phishing email.", allegationCategory: "phishing", source: "email" as const };
		expect(buildSpamhausSubmissionPayload({ ...base, message: { artifactId: "7", sha256: "a".repeat(64), bytes: 150_000 } })?.source).toEqual({ kind: "email", artifactId: "7", sha256: "a".repeat(64), bytes: 150_000 });
		expect(buildSpamhausSubmissionPayload({ ...base, message: { artifactId: "7", sha256: "a".repeat(64), bytes: 150_001 } })).toBeUndefined();
		expect(buildSpamhausSubmissionPayload({ ...base, message: undefined })).toBeUndefined();
	});
});

describe("matching a listed submission to what was sent", () => {
	test("a domain case-insensitively, a URL with or without its scheme, a message with either line ends", () => {
		expect(spamhausSameObject({ kind: "domain", object: "evil-login.com" }, "EVIL-login.com")).toBe(true);
		expect(spamhausSameObject({ kind: "domain", object: "evil-login.com" }, "other-login.com")).toBe(false);
		expect(spamhausSameObject({ kind: "url", object: "https://kit.onrender.com/login" }, "kit.onrender.com/login")).toBe(true);
		expect(spamhausSameObject({ kind: "url", object: "https://kit.onrender.com/login" }, "https://kit.onrender.com/login/")).toBe(true);
		expect(spamhausSameObject({ kind: "url", object: "https://kit.onrender.com/login" }, "https://kit.onrender.com/logout")).toBe(false);
		const crlf = "From: a@example.com\r\nSubject: x\r\n\r\nbody";
		const source = { kind: "email" as const, artifactId: "1", sha256: sha256Hex(crlf), bytes: crlf.length };
		expect(spamhausSameObject(source, crlf)).toBe(true);
		expect(spamhausSameObject(source, crlf.replace(/\r\n/g, "\n"))).toBe(true);
		expect(spamhausSameObject(source, `${crlf}!`)).toBe(false);
		expect(spamhausSourceKey(source)).toBe(`email:sha256:${source.sha256}`);
	});
});
