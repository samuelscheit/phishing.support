import { describe, expect, test } from "bun:test";

import type { PublicCampaignVisitor } from "@/lib/campaign/public_view";
import { COPY } from "./copy";
import { exposureChoices, guidanceFor } from "./guidance";

const google: PublicCampaignVisitor["brand"] = {
	name: "Google",
	officialUrl: "https://www.google.com/",
	domain: "google.com",
	signInHost: "accounts.google.com",
	links: { recover: "https://accounts.google.com/signin/recovery", devices: "https://myaccount.google.com/device-activity", security: "https://myaccount.google.com/security", activity: "https://myaccount.google.com/notifications" },
};

describe("visitor help", () => {
	test("observed fields appear first without hiding less obvious or overlapping exposures", () => {
		const choices = exposureChoices({ brand: google, kinds: ["email", "password", "code", "phone"] });
		expect(choices.slice(0, 5)).toEqual(["opened", "email", "password", "code", "phone"]);
		expect(new Set(choices).size).toBe(choices.length);
		expect(exposureChoices({ kinds: [] })).toEqual(expect.arrayContaining(["opened", "downloaded", "ran", "access", "password", "payment", "unsure"]));
	});

	test("a sign-in code can expose the account and the brand's validated links are offered", () => {
		const { now } = guidanceFor("en", { brand: google, kinds: ["code"] }, "credentials", ["code"]);
		expect(now[0]?.text).toContain("sign in as you");
		expect(now.map((action) => action.url).filter(Boolean)).toEqual([google!.links.devices, google!.links.recover]);
	});

	test("a bank code gets payment advice in both languages and unrelated selections do not imply account access", () => {
		for (const locale of ["en", "de"] as const) {
			const { now, account } = guidanceFor(locale, { brand: google, kinds: ["password", "code", "phone", "card"] }, "payment", ["code"]);
			expect(account).toBe(false);
			expect(now[0]!.text).toMatch(locale === "en" ? /approve a payment/ : /Zahlung/);
			expect(now.some((action) => action.url)).toBe(false);
		}
	});

	test("unconfirmed cases give useful choices with no brand links or unsupported reassurance", () => {
		for (const locale of ["en", "de"] as const) {
			const visitor = { kinds: [] };
			for (const choice of exposureChoices(visitor)) {
				const { now, today } = guidanceFor(locale, visitor, "other", [choice]);
				expect(now.length).toBeGreaterThan(0);
				expect([...now, ...today].some((action) => action.url)).toBe(false);
				expect(JSON.stringify(now)).not.toMatch(/undefined|nothing has happened|nichts passiert/i);
			}
		}
	});
});

describe("follow-up actions", () => {
	const texts = (kinds: PublicCampaignVisitor["kinds"], basis: "credentials" | "payment" | "other") => {
		const { now, today } = guidanceFor("en", { brand: google, kinds }, basis, kinds);
		return [...now, ...today].map((action) => action.text).join(" | ");
	};

	test("account steps only where an account can be taken over", () => {
		expect(texts(["email", "password"], "credentials")).toContain("2-step verification");
		expect(texts(["card"], "payment")).not.toContain("2-step verification");
		expect(texts(["card"], "payment")).toContain("statements");
	});

	test("a code on a payment page is a bank code: money advice, no account advice", () => {
		const text = texts(["code"], "payment");
		expect(text).toContain("statements");
		expect(text).not.toContain("2-step verification");
		expect(text).not.toContain("Recent security activity");
	});

	test("the email item appears only when an email address was typed", () => {
		expect(texts(["password"], "credentials")).not.toContain("this email address");
		expect(texts(["email", "password"], "credentials")).toContain("this email address");
	});
});

describe("headline and lede", () => {
	test("say sign-in only for sign-in pages", () => {
		expect(COPY.en.lede(10, "Google", "credentials")).toContain("sign-in page");
		expect(COPY.en.lede(10, "DHL", "other")).not.toContain("sign-in");
		expect(COPY.de.lede(1, "DHL", "payment")).toMatch(/^Diese Seite kopiert DHL/);
		expect(COPY.de.headline(undefined, "other", "ignored")).toBe("Gefälschte Seiten");
		expect(COPY.en.headline(undefined, "other", "Fake parcel fee notice")).toBe("Fake parcel fee notice");
	});
});
