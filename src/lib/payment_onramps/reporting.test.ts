import { describe, expect, mock, test } from "bun:test";

import type { AbuseRepository, CreatedAbuseReport } from "../abuse/repository";
import { LICENSE_VERIFICATION_EVIDENCE_NAME } from "../license_verification/report";
import type { LicenseVerificationResult } from "../license_verification/types";
import { sha256Hex } from "../util/hash";
import { reportRoutePaymentOnramps } from "../website/analysis/payment_onramps";
import {
	buildPaymentOnrampRequest,
	PAYMENT_ONRAMP_EVIDENCE_NAME,
	paymentOnrampSubject,
	reportPaymentOnramp,
} from "./reporting";
import { REPORT_JOIN_WINDOW_MS } from "../abuse/persistence/reports";
import type { PaymentOnrampDrop } from "./types";

const OBSERVED_AT = new Date("2026-12-10T18:30:00.000Z");

const BANXA_DROP: PaymentOnrampDrop = {
	provider: "banxa",
	key: "banxa:or2",
	targetId: "or2",
	endpointUrl: "https://or2.banxa.com/verification?coinType=BTC",
	hostname: "or2.banxa.com",
	merchantId: "or2",
	walletAddresses: ["bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"],
	cryptoAsset: "BTC",
	fiatCurrency: "EUR",
	referrerUrl: "https://whalewins.site/deposit",
	observedAt: OBSERVED_AT.toISOString(),
};

const ONRAMPER_DROP: PaymentOnrampDrop = {
	provider: "onramper",
	key: "onramper:pk_prod_01HXYZ9876543210",
	targetId: "pk_prod_01HXYZ9876543210",
	endpointUrl: "https://buy.onramper.com/?apiKey=pk_prod_01HXYZ9876543210&wallets=btc:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
	hostname: "buy.onramper.com",
	merchantId: "pk_prod_01HXYZ9876543210",
	apiKey: "pk_prod_01HXYZ9876543210",
	walletAddresses: ["bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"],
	cryptoAsset: "BTC",
	fiatCurrency: "USD",
	referrerUrl: "https://whalewins.site/deposit",
	observedAt: OBSERVED_AT.toISOString(),
};

const CONFIRMED_LICENSE_RESULT: LicenseVerificationResult = {
	impersonationConfirmed: true,
	summary: "whalewins.site presents a forged Curaçao Gaming Authority seal on cert.gcb.tw.",
	secondaryReportDomains: ["cert.gcb.tw"],
	findings: [
		{
			kind: "forged_regulator_seal_host",
			confidence: "high",
			regulator: "Curaçao Gaming Authority",
			claimedHost: "cert.gcb.tw",
			officialHosts: ["cert.gcb.cw", "cert.cga.cw"],
			secondaryReportDomains: ["cert.gcb.tw"],
			evidence: {
				sourceUrl: "https://whalewins.site/api/f/footer",
				verifyUrl: "https://cert.gcb.tw/certificate?id=fake",
				detail: "cert.gcb.tw is a typosquatted lookalike of official host cert.gcb.cw.",
			},
		},
	],
};

const REPORTER = {
	reporterIp: "198.51.100.10",
	reporterCountry: "DE",
	reporterHeaders: {},
};

describe("payment onramp compliance reporting", () => {
	test("builds Banxa service_account request with evidence, idempotency key, and compliance-partner wording", () => {
		const request = buildPaymentOnrampRequest({
			submissionId: 42n,
			sourceReportId: 100n,
			drop: BANXA_DROP,
			pageUrl: "https://whalewins.site/",
			observedAt: OBSERVED_AT,
			reasonSummary: "verified corporate/regulator license impersonation",
		});

		expect(request.targets).toHaveLength(1);
		expect(request.targets[0]).toMatchObject({
			normalizedTarget: "banxa-merchant:or2",
			targetType: "service_account",
			observedUrls: ["https://or2.banxa.com/verification?coinType=BTC"],
		});
		expect(request.allegationCategory).toBe("fraud");
		expect(request.idempotencyKey).toBe(`onramp:42:${sha256Hex("banxa:or2").slice(0, 32)}`);
		expect(request.evidence.map((e) => e.filename)).toEqual([PAYMENT_ONRAMP_EVIDENCE_NAME]);
		expect(request.evidence[0]!.mimeType).toBe("application/json");

		expect(request.description).toContain("https://whalewins.site/");
		expect(request.description).toContain("verified corporate/regulator license impersonation");
		expect(request.description).toContain("Merchant / partner identifier: or2");
		expect(request.description).toContain("bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh");
		expect(request.description).toContain("third-party payment-rail compliance partner");
		expect(request.description).toContain("not accused of hosting or operating");
	});

	test("attaches license-verification.json and screenshot when present, and builds Onramper target cleanly", () => {
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
		const withExtras = buildPaymentOnrampRequest({
			submissionId: 42n,
			sourceReportId: 100n,
			drop: ONRAMPER_DROP,
			pageUrl: "https://whalewins.site/",
			observedAt: OBSERVED_AT,
			reasonSummary: "phishing and verified corporate/regulator license impersonation",
			licenseVerification: CONFIRMED_LICENSE_RESULT,
			pageScreenshot: { buffer: png, mimeType: "image/png" },
		});

		expect(withExtras.targets[0]).toMatchObject({
			normalizedTarget: "onramper-merchant:pk_prod_01HXYZ9876543210",
			targetType: "service_account",
		});
		expect(withExtras.evidence.map((e) => e.filename)).toEqual([
			PAYMENT_ONRAMP_EVIDENCE_NAME,
			LICENSE_VERIFICATION_EVIDENCE_NAME,
			"lure-page.png",
		]);
		expect(withExtras.description).toContain("cert.gcb.tw");
		expect(withExtras.description).toContain("pk_prod_01HXYZ9876543210");

		// Unconfirmed license result must NOT attach license-verification.json.
		const unconfirmed = buildPaymentOnrampRequest({
			submissionId: 42n,
			sourceReportId: 100n,
			drop: ONRAMPER_DROP,
			pageUrl: "https://whalewins.site/",
			observedAt: OBSERVED_AT,
			licenseVerification: {
				impersonationConfirmed: false,
				summary: "No impersonation confirmed.",
				secondaryReportDomains: [],
				findings: [],
			},
		});
		expect(unconfirmed.evidence.map((e) => e.filename)).toEqual([PAYMENT_ONRAMP_EVIDENCE_NAME]);
	});

	test("reportPaymentOnramp delegates to createReport with built request and submissionId", async () => {
		const createReport = mock<typeof AbuseRepository.createReport>(async () => ({ reportId: 501n, trackingToken: "tok-501", created: true } satisfies CreatedAbuseReport));
		const created = await reportPaymentOnramp(
			{
				submissionId: 42n,
				sourceReportId: 100n,
				drop: BANXA_DROP,
				pageUrl: "https://whalewins.site/",
				observedAt: OBSERVED_AT,
				reporter: REPORTER,
			},
			{ createReport },
		);

		expect(created.reportId).toBe(501n);
		expect(createReport).toHaveBeenCalledTimes(1);
		const call = createReport.mock.calls[0]![0]!;
		expect(call.submissionId).toBe(42n);
		expect(call.request.targets[0]!.normalizedTarget).toBe("banxa-merchant:or2");
		expect(call.subject).toEqual(paymentOnrampSubject(BANXA_DROP));
		expect(call.subject).toEqual({ target: "banxa-merchant:or2", windowMs: REPORT_JOIN_WINDOW_MS });
	});
});

describe("reportRoutePaymentOnramps strict gating", () => {
	test("NEVER files payment-onramp reports when sourceReportId is absent (clean or retracted site)", async () => {
		const createReport = mock(async () => ({ reportId: 999n, trackingToken: "tok-999", created: true } satisfies CreatedAbuseReport));
		const result = await reportRoutePaymentOnramps(
			{
				submissionId: 77n,
				sourceReportId: undefined,
				drops: [BANXA_DROP, ONRAMPER_DROP],
				pageUrl: "https://legitimate-exchange.example/",
				reasonSummary: "clean",
				reporter: REPORTER,
			},
			{ createReport },
		);

		expect(createReport).not.toHaveBeenCalled();
		expect(result).toEqual({ outcomes: [], reportedCount: 0 });
	});

	test("files compliance reports for all drops when a confirmed primary report exists", async () => {
		let nextId = 700n;
		const createReport = mock(async () => ({ reportId: nextId++, trackingToken: "tok", created: true } satisfies CreatedAbuseReport));

		const result = await reportRoutePaymentOnramps(
			{
				submissionId: 77n,
				sourceReportId: 123n,
				drops: [BANXA_DROP, ONRAMPER_DROP],
				pageUrl: "https://whalewins.site/",
				reasonSummary: "verified corporate/regulator license impersonation",
				licenseVerification: CONFIRMED_LICENSE_RESULT,
				reporter: REPORTER,
			},
			{ createReport },
		);

		expect(createReport).toHaveBeenCalledTimes(2);
		expect(result.reportedCount).toBe(2);
		expect(result.outcomes).toEqual([
			"Payment onramp compliance notice filed for Banxa (or2).",
			"Payment onramp compliance notice filed for Onramper (pk_prod_01HXYZ9876543210).",
		]);
	});

	test("isolates failures so one broken onramp report never breaks the primary report or other drops", async () => {
		let attempt = 0;
		const createReport = mock(async () => {
			attempt += 1;
			if (attempt === 1) throw new Error("simulated DB/network error");
			return { reportId: 801n, trackingToken: "tok-801", created: true } satisfies CreatedAbuseReport;
		});

		const result = await reportRoutePaymentOnramps(
			{
				submissionId: 77n,
				sourceReportId: 123n,
				drops: [BANXA_DROP, ONRAMPER_DROP],
				pageUrl: "https://whalewins.site/",
				reasonSummary: "phishing",
				reporter: REPORTER,
			},
			{ createReport },
		);

		expect(createReport).toHaveBeenCalledTimes(2);
		expect(result.reportedCount).toBe(1);
		expect(result.outcomes).toEqual([
			"Payment onramp compliance notice filed for Onramper (pk_prod_01HXYZ9876543210).",
		]);
	});
});
