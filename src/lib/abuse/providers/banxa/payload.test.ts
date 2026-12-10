import { describe, expect, test } from "bun:test";

import { PAYMENT_ONRAMP_EVIDENCE_NAME } from "../../../payment_onramps/reporting";
import { sha256Hex } from "../../../util/hash";
import { PREVIEW_REFERENCE } from "../kit/provider";
import { pngArtifact, PNG } from "../kit/testing";
import { ProviderSubmissionRejectedError } from "../submission_contracts";
import { BANXA_PROVIDER as PROVIDER } from "./definition";
import {
	BANXA_EVIDENCE_CONTRACT,
	banxaDescriptionToHtml,
	banxaOrderReference,
	banxaPreview,
	banxaReportUrls,
	buildBanxaPayload,
	extractBanxaOnrampDetails,
	parseBanxaMerchantTarget,
	selectBanxaJsonEvidenceReference,
	storedBanxaSubmissionPayload,
} from "./payload";

const TRACKING_ID = "PS-0123456789ab-R7";

function validInput(overrides: Partial<Parameters<typeof buildBanxaPayload>[0]> = {}): Parameters<typeof buildBanxaPayload>[0] {
	return {
		target: "banxa-merchant:or2",
		observedUrls: ["https://or2.banxa.com/verification?coinType=BTC"],
		description: "Confirmed fraudulent casino https://whalewins.site/ funnels victims into Banxa checkout.",
		trackingId: TRACKING_ID,
		caseUrl: "https://phishing.support/submissions/42",
		...overrides,
	};
}

describe("banxa definition & payload", () => {
	test("pins Banxa's Freshdesk portal contract and plain email fallback to fraud@banxa.com", () => {
		expect(PROVIDER).toMatchObject({
			key: "banxa",
			displayName: "Banxa Fraud & Scam Portal",
			exactMailboxes: ["fraud@banxa.com"],
			supplemental: false,
			emailFallback: { format: "plain" },
			reportUrl: "https://support.banxa.com/en/support/tickets/new",
			submitUrl: "https://support.banxa.com/en/support/tickets",
			ticketType: "Report a scam",
			formId: "1388",
		});
	});

	test("parses valid banxa-merchant:* targets and rejects malformed ones", () => {
		expect(parseBanxaMerchantTarget("banxa-merchant:or2")).toEqual({ normalizedTarget: "banxa-merchant:or2", merchantId: "or2" });
		expect(parseBanxaMerchantTarget("banxa-merchant:partner_123.abc-9")).toEqual({ normalizedTarget: "banxa-merchant:partner_123.abc-9", merchantId: "partner_123.abc-9" });
		for (const bad of ["", "banxa-merchant:", "banxa-merchant:a", "banxa-merchant:bad/id", "onramper-merchant:pk_123", "example.com"]) {
			expect(parseBanxaMerchantTarget(bad)).toBeUndefined();
		}
	});

	test("builds a valid, round-trippable payload with HTML description and reference lead", () => {
		const payload = buildBanxaPayload(validInput({
			onrampDetails: {
				pageUrl: "https://whalewins.site/",
				merchantId: "or2",
				walletAddresses: ["bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"],
				cryptoAsset: "BTC",
			},
		}));
		expect(payload).toMatchObject({
			adapter: "banxa_report_v1",
			definition: { version: PROVIDER.version, contentHash: PROVIDER.contentHash },
			target: { normalizedTarget: "banxa-merchant:or2", merchantId: "or2" },
			report: {
				trackingId: TRACKING_ID,
				ticketType: "Report a scam",
				orderReference: "N/A",
				country: "N/A Not Available",
				observedUrls: ["https://or2.banxa.com/verification?coinType=BTC"],
			},
			evidence: null,
			jsonEvidence: null,
		});
		expect(payload.report.descriptionText.startsWith(`Reference: ${TRACKING_ID}\n`)).toBe(true);
		expect(payload.report.descriptionText).toContain("Merchant / partner identifier: or2 (banxa-merchant:or2)");
		expect(payload.report.descriptionText).toContain("bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh");
		expect(payload.report.descriptionText).toContain("Case record: https://phishing.support/submissions/42");
		expect(payload.report.descriptionHtml).toContain("<p>Reference: PS-0123456789ab-R7<br>");
		expect(storedBanxaSubmissionPayload(payload)).toEqual(payload);
	});

	test("extracts numeric order references from evidence, URL query params, or description text", () => {
		expect(banxaOrderReference({ observedUrls: [], description: "No order", onrampDetails: { orderId: "9876543" } })).toBe("9876543");
		expect(banxaOrderReference({ observedUrls: ["https://checkout.banxa.com/order?orderId=12345678"], description: "Scam report" })).toBe("12345678");
		expect(banxaOrderReference({ observedUrls: ["https://or2.banxa.com/verification"], description: "Victim paid order reference: 55667788" })).toBe("55667788");
		expect(banxaOrderReference({ observedUrls: ["https://or2.banxa.com/verification"], description: "No order number known" })).toBe("N/A");
	});

	test("escapes HTML safely in descriptionHtml", () => {
		const html = banxaDescriptionToHtml(`Line 1 <script>alert("x")</script> & 'test'\nLine 2\n\nPara 2`);
		expect(html).toBe("<p>Line 1 &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;test&#39;<br>Line 2</p><p>Para 2</p>");
	});

	test("enforces descriptionMaximumLength by clipping long narratives while preserving header, URLs and case link", () => {
		const payload = buildBanxaPayload(validInput({
			description: "Fraud evidence detail. ".repeat(600),
		}));
		expect(payload.report.descriptionText.length).toBeLessThanOrEqual(PROVIDER.descriptionMaximumLength);
		expect(payload.report.descriptionText.startsWith(`Reference: ${TRACKING_ID}\n`)).toBe(true);
		expect(payload.report.descriptionText).toContain("https://or2.banxa.com/verification?coinType=BTC");
		expect(payload.report.descriptionText).toContain("https://phishing.support/submissions/42");
	});

	test("deduplicates and bounds observed URLs", () => {
		const urls = banxaReportUrls([
			"https://or2.banxa.com/verification",
			"https://or2.banxa.com/verification",
			"javascript:alert(1)",
			"http://127.0.0.1/local",
			"https://checkout.banxa.com/order?partner=or2",
		]);
		expect(urls).toEqual(["https://or2.banxa.com/verification", "https://checkout.banxa.com/order?partner=or2"]);
	});

	test("rejects malformed or empty inputs with ProviderSubmissionRejectedError", () => {
		expect(() => buildBanxaPayload(validInput({ target: "example.com" }))).toThrow(ProviderSubmissionRejectedError);
		expect(() => buildBanxaPayload(validInput({ trackingId: "not-a-ref" }))).toThrow(ProviderSubmissionRejectedError);
		expect(() => buildBanxaPayload(validInput({ observedUrls: [] }))).toThrow(ProviderSubmissionRejectedError);
		expect(() => buildBanxaPayload(validInput({ observedUrls: ["http://127.0.0.1/bad"] }))).toThrow(ProviderSubmissionRejectedError);
		expect(() => buildBanxaPayload(validInput({ description: "   \n  " }))).toThrow(ProviderSubmissionRejectedError);
	});

	test("selects intact JSON evidence and extracts structured onramp details", () => {
		const body = Buffer.from(JSON.stringify({
			kind: "payment_onramp_drop",
			pageUrl: "https://whalewins.site/",
			drop: {
				provider: "banxa",
				merchantId: "or2",
				walletAddresses: ["bc1q33333333333333333333333333333333333333"],
				cryptoAsset: "BTC",
				fiatCurrency: "EUR",
			},
		}));
		const artifact = {
			...pngArtifact(88n, PNG),
			name: PAYMENT_ONRAMP_EVIDENCE_NAME,
			mimeType: "application/json",
			blob: body,
			size: body.byteLength,
			sha256: sha256Hex(body),
		};
		const ref = selectBanxaJsonEvidenceReference([artifact]);
		expect(ref).toEqual({
			artifactId: "88",
			name: PAYMENT_ONRAMP_EVIDENCE_NAME,
			mimeType: "application/json",
			sha256: sha256Hex(body),
			size: body.byteLength,
		});
		expect(extractBanxaOnrampDetails([artifact])).toEqual({
			pageUrl: "https://whalewins.site/",
			merchantId: "or2",
			walletAddresses: ["bc1q33333333333333333333333333333333333333"],
			cryptoAsset: "BTC",
			fiatCurrency: "EUR",
		});
		// Tampered sha256 is ignored.
		expect(selectBanxaJsonEvidenceReference([{ ...artifact, sha256: "0".repeat(64) }])).toBeNull();
	});

	test("banxaPreview renders read-only operator draft preview and returns undefined for invalid targets", () => {
		const preview = banxaPreview({
			target: "banxa-merchant:or2",
			observedUrls: ["https://or2.banxa.com/verification"],
			description: "Confirmed scam site funneling victims to Banxa.",
			caseUrl: "https://phishing.support/submissions/9",
		});
		expect(preview).toContain(`Reference: ${PREVIEW_REFERENCE}`);
		expect(preview).toContain("Merchant / partner identifier: or2 (banxa-merchant:or2)");
		expect(banxaPreview({ target: "not-banxa", observedUrls: ["https://or2.banxa.com/"], description: "test" })).toBeUndefined();
	});

	test("accepts valid screenshot evidence contract", () => {
		expect(BANXA_EVIDENCE_CONTRACT.filenamePrefix).toBe("banxa_report");
		expect(BANXA_EVIDENCE_CONTRACT.acceptedMimeTypes).toEqual(["image/png", "image/jpeg", "image/gif"]);
	});
});
