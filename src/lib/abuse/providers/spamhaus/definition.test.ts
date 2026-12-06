import { expect, test } from "bun:test";

import { SPAMHAUS_PROVIDER, spamhausThreatType } from "./definition";
import threatTypes from "./threat_types.fixture.json";

/**
 * `threat_types.fixture.json` is Spamhaus's public `GET
 * https://submit.spamhaus.org/portal/api/v1/lookup/threats-types` answer as
 * read on 2026-12-06. Re-read it when Spamhaus refuses a pinned code (the
 * route goes to a person); a pin this test no longer finds there must be
 * changed together with the definition's version.
 */
test("every pinned threat type is a code Spamhaus lists for that submission kind", () => {
	for (const [kind, codes] of Object.entries(SPAMHAUS_PROVIDER.threatTypes)) {
		for (const code of Object.values<string>(codes)) {
			expect(threatTypes.some((entry) => entry.code === code && (entry.type === kind || entry.type === "*")), `${kind}: ${code}`).toBe(true);
		}
	}
});

test("a phishing report is a phish everywhere, a fraud a scam on the web, and nothing else is submitted", () => {
	expect([spamhausThreatType("domain", "phishing"), spamhausThreatType("url", "impersonation"), spamhausThreatType("email", "phishing")]).toEqual(["phish", "phish", "phish"]);
	expect([spamhausThreatType("domain", "fraud"), spamhausThreatType("url", "fraud")]).toEqual(["scam", "scam"]);
	// Spamhaus lists no scam code for raw email, and no code for malware, copyright or anything else.
	for (const [kind, allegation] of [["email", "fraud"], ["url", "malware"], ["domain", "copyright"], ["url", "other"], ["url", undefined], ["url", "toString"]] as const) {
		expect(spamhausThreatType(kind, allegation), `${kind} ${allegation}`).toBeUndefined();
	}
});
