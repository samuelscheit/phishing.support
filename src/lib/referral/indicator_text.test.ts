import { expect, test } from "bun:test";
import { INDICATOR_DETAIL_LABEL } from "../campaign/display";
import type { CampaignIndicatorKind } from "../campaign/schema";
import { describeIndicatorEnglish } from "./archive_text";
import { indicatorCategoryLabel } from "./pdf/types";
import { describeIndicator } from "./render";

const descriptions = {
	operator_server: ["host:files.example", "Server", "Server"],
	payment_receiver: ["iban:example", "Zahlungsempfänger", "Payment account"],
	delivery_command: ["command-hash", "Befehl", "command"],
	kit_fingerprint: ["file-hash", "Kit-Datei", "kit file"],
	ad_pixel: ["x-pixel:abc", "Tracking-Pixel", "Tracking pixel"],
	ad_account: ["x-account:123", "Werbekonto", "Advertiser account"],
	registered_domain: ["example.org", "Registrierte Domain", "Registered domain"],
	origin_ip: ["192.0.2.1", "Server-IP", "Server IP"],
} satisfies Record<CampaignIndicatorKind, [string, string, string]>;

test("a single-site kit finding does not claim that a second site shared it", () => {
	for (const fileKind of ["stylesheet", "page_structure", "page_document"]) {
		const indicator = {
			kind: "kit_fingerprint" as const, value: "abcd", sites: ["https://first.example"],
			links: true, evidence: { fileKind, size: 1432, tags: 27 },
		};
		expect(describeIndicator(indicator)).not.toMatch(/identisch|dieselben/i);
		expect(describeIndicatorEnglish(indicator)).not.toMatch(/identical|the same/i);
		expect(describeIndicatorEnglish(indicator)).toContain("abcd");
	}
});

for (const kind of Object.keys(descriptions) as CampaignIndicatorKind[]) {
	test(`German filings and English records identify ${kind} by its actual kind and value`, () => {
		const [value, german, english] = descriptions[kind];
		const indicator = { kind, value, sites: ["https://first.example", "https://second.example"], links: kind !== "origin_ip", evidence: {} };
		const shortValue = value.replace(/^host:/, "");
		for (const [description, label, expected] of [
			[describeIndicator(indicator), indicatorCategoryLabel(kind), german],
			[describeIndicatorEnglish(indicator), INDICATOR_DETAIL_LABEL[kind], english],
		] as const) {
			expect(description.toLowerCase()).toContain(expected.toLowerCase());
			expect(label.toLowerCase()).toContain(expected.toLowerCase());
			expect(description).toContain(shortValue);
		}
	});
}
