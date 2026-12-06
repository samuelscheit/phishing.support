import { describe, expect, test } from "bun:test";

import { createExfiltrationCanaries } from "../exfiltration/canaries";
import { publicUrl } from "./public_url";

const b64 = (text: string) => Buffer.from(text).toString("base64");
const b64url = (text: string) => Buffer.from(text).toString("base64url");

describe("publicUrl", () => {
	test("production: a kit's GET collector keeps its path and parameter names, never our canary", () => {
		expect(publicUrl("https://trip80.at/api/v2/account/login/check?login=probe.31e86a0721610507@probe-canary.invalid")).toBe("https://trip80.at/api/v2/account/login/check?login=redacted");
	});

	test("production: a personalised lure link keeps its parameter names, never the victim's address, plain, encoded or in Base64", () => {
		expect(publicUrl("https://entry-msftportal.com/gmail.html?email=svitek.pavel%40gmail.com&sessionId=8f1c2e&hint=c3ZpdGVrLnBhdmVsQGdtYWlsLmNvbQ")).toBe("https://entry-msftportal.com/gmail.html?email=redacted&sessionId=redacted&hint=redacted");
		const shown = publicUrl("https://entry-msftportal.com/c3ZpdGVrLnBhdmVsQGdtYWlsLmNvbQ/gmail.html?email=svitek.pavel%40gmail.com#svitek.pavel@gmail.com");
		expect(shown).toBe("https://entry-msftportal.com/redacted/gmail.html?email=redacted");
		expect(shown).not.toContain("svitek");
	});

	test("every query value goes, an empty one stays empty, a bare flag stays, a key naming a person goes", () => {
		expect(publicUrl("https://kit-test.com/a?x=1&empty=&flag&x=2")).toBe("https://kit-test.com/a?x=redacted&empty=&flag&x=redacted");
		expect(publicUrl("https://kit-test.com/a?victim@mail.example")).toBe("https://kit-test.com/a?redacted");
		expect(publicUrl("https://kit-test.com/a?victim%40mail.example=1")).toBe("https://kit-test.com/a?redacted=redacted");
		expect(publicUrl("https://kit-test.com/a?")).toBe("https://kit-test.com/a");
	});

	test("a path segment naming a person goes: an address as written, once or twice percent-encoded, in Base64 or Base64url, our canaries", () => {
		const canaries = createExfiltrationCanaries();
		for (const segment of [
			"jane.doe@mail.example",
			"jane.doe%40mail.example",
			"jane.doe%2540mail.example",
			b64("jane.doe@mail.example"),
			b64url("jane.doe+tag@mail.example?"),
			b64(JSON.stringify({ user: "jane.doe@mail.example", step: 2 })),
			canaries.email,
			encodeURIComponent(canaries.email),
			canaries.marker,
			encodeURIComponent(canaries.password),
			b64(canaries.email),
		]) {
			expect(publicUrl(`https://kit-test.com/u/${segment}/login.php`)).toBe("https://kit-test.com/u/redacted/login.php");
		}
	});

	test("an ordinary path stays as it is, long random segments and hashes too", () => {
		for (const url of [
			"https://kit-test.com/",
			"https://kit-test.com/wp-content/plugins/xyz/login.php",
			"https://kit-test.com/a1b2c3d4e5f60718293a4b5c6d7e8f90/index.html",
			"https://kit-test.com/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
			"https://kit-test.com/%E2%82%AC/price",
			"http://203.0.113.7:8080/post",
		]) expect(publicUrl(url)).toBe(url);
	});

	test("the fragment and any user info go; scheme, host and port stay", () => {
		expect(publicUrl("https://jane%40mail.example:pw@kit-test.com:8443/x#token")).toBe("https://kit-test.com:8443/x");
		expect(publicUrl("http://kit-test.com/x#/login?email=jane@mail.example")).toBe("http://kit-test.com/x");
	});

	test("an IDN host is shown in its ASCII form, which a homograph cannot hide behind", () => {
		// The "а" is Cyrillic.
		expect(publicUrl("https://pаypal-test.com/login?u=1")).toBe("https://xn--pypal-test-zqi.com/login?u=redacted");
		expect(publicUrl("https://bücher-test.de/konto")).toBe("https://xn--bcher-test-9db.de/konto");
	});

	test("an address that is no URL is still cut at its query and fragment and its segments checked", () => {
		expect(publicUrl("kit-test.com/jane@mail.example/x?a=1#f")).toBe("kit-test.com/redacted/x?a=redacted");
		expect(publicUrl("mailto:jane@mail.example")).toBe("mailto:redacted");
	});
});
