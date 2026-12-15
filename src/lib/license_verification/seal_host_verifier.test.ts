import { describe, expect, test } from "bun:test";

import {
	createRegulatorSealHostVerifier,
	detectLookalikeRegulatorHost,
	matchRegulatorByName,
	verifyLicenseClaims,
} from "./index";

const FIXED_NOW = () => new Date("2026-04-10T12:00:00.000Z");

describe("Regulator alias & lookalike matching", () => {
	test("matches curated regulator aliases across verticals with longest-alias precedence", () => {
		expect(matchRegulatorByName("Curaçao Gaming Authority")?.id).toBe("curacao_cga");
		expect(matchRegulatorByName("Curaçao GCB")?.id).toBe("curacao_cga");
		expect(matchRegulatorByName("Gaming Control Board")?.id).toBe("curacao_cga");
		expect(matchRegulatorByName("Government of Curacao")?.id).toBe("curacao_cga");
		expect(matchRegulatorByName("Gaming Curaçao")?.id).toBe("gaming_curacao");
		expect(matchRegulatorByName("XNext/Certria")?.id).toBe("certria");
		expect(matchRegulatorByName("UKGC Standards")?.id).toBe("ukgc");
		expect(matchRegulatorByName("UK Gambling Commission")?.id).toBe("ukgc");
		expect(matchRegulatorByName("Malta Gaming Authority")?.id).toBe("mga");
		expect(matchRegulatorByName("Financial Conduct Authority (FCA)")?.id).toBe("fca");
		expect(matchRegulatorByName("FINRA BrokerCheck")?.id).toBe("finra");
		expect(matchRegulatorByName("BaFin")?.id).toBe("bafin");
		expect(matchRegulatorByName("eCOGRA")).toBeUndefined();
	});

	test("detects typosquatted and TLD-swapped validator hosts without false positives", () => {
		expect(detectLookalikeRegulatorHost("cert.gcb.tw")?.regulator.id).toBe("curacao_cga");
		expect(detectLookalikeRegulatorHost("cert.cga.tw")?.regulator.id).toBe("curacao_cga");
		expect(detectLookalikeRegulatorHost("validator-xcm.certria.net")?.regulator.id).toBe("certria");
		expect(detectLookalikeRegulatorHost("validator.certr1a.com")?.regulator.id).toBe("certria");
		expect(detectLookalikeRegulatorHost("validator.antillephone.org")?.regulator.id).toBe("antillephone");
		expect(detectLookalikeRegulatorHost("authorisation.mga.com")?.regulator.id).toBe("mga");

		// Official hosts must never be flagged as lookalikes.
		expect(detectLookalikeRegulatorHost("cert.gcb.cw")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("cert.cga.cw")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("validator-xcm.certria.com")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("authorisation.mga.org.mt")).toBeUndefined();

		// Unrelated domains and bare short SLDs without validator subdomains must not false-positive.
		expect(detectLookalikeRegulatorHost("google.com")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("ecogra.org")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("www.celtra.com")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("celtra.com")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("gcb.com")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("mga.net")).toBeUndefined();
		expect(detectLookalikeRegulatorHost("fca.org")).toBeUndefined();
	});
});

describe("RegulatorSealHostVerifier", () => {
	const verifier = createRegulatorSealHostVerifier();

	test("flags forged whalewins.site validator hosts (cert.gcb.tw and validator-xcm.certria.net)", async () => {
		const result = await verifyLicenseClaims(
			{
				targetDomain: "whalewins.site",
				claimedEntities: [
					{ name: "Better World N.V.", registrationNumber: "132488", jurisdiction: "Curaçao" },
				],
				claimedRegulators: [
					{
						regulator: "Curaçao Gaming Authority",
						licenseNumber: "OGL/2024/836/0401",
						verifyUrl: "https://cert.gcb.tw/certificate?id=12345",
						sourceUrl: "https://whalewins.site/api/f/footer",
						claimKind: "licensed",
					},
					{
						regulator: "XNext/Certria",
						verifyUrl: "https://validator-xcm.certria.net/validate?domain=whalewins.site&token=abc",
						sourceUrl: "https://whalewins.site/api/f/footer",
						claimKind: "certified",
					},
				],
			},
			{ verifiers: [verifier], now: FIXED_NOW },
		);

		expect(result.impersonationConfirmed).toBe(true);
		expect(result.findings).toHaveLength(2);
		expect(result.findings.every((f) => f.kind === "forged_regulator_seal_host" && f.confidence === "high")).toBe(true);
		expect(result.secondaryReportDomains).toEqual(["cert.gcb.tw", "validator-xcm.certria.net"]);
		expect(result.findings[0]!.officialHosts).toContain("cert.gcb.cw");
		expect(result.findings[1]!.officialHosts).toContain("certria.com");
	});

	test("detects lookalike seal URLs even when regulator name is generic or missing", async () => {
		const result = await verifyLicenseClaims(
			{
				targetDomain: "whalewins.site",
				claimedEntities: [],
				claimedRegulators: [
					{
						regulator: "Gaming License",
						verifyUrl: "https://cert.gcb.tw/certificate?id=999",
					},
					{
						regulator: "",
						verifyUrl: "https://validator-xcm.certria.net/validate?domain=whalewins.site",
					},
				],
			},
			{ verifiers: [verifier], now: FIXED_NOW },
		);

		expect(result.impersonationConfirmed).toBe(true);
		expect(result.findings).toHaveLength(2);
		expect(result.secondaryReportDomains).toEqual(["cert.gcb.tw", "validator-xcm.certria.net"]);
	});

	test("accepts legitimate official seal URLs and subdomains with zero findings", async () => {
		const result = await verifyLicenseClaims(
			{
				targetDomain: "legitcasino.com",
				claimedEntities: [],
				claimedRegulators: [
					{ regulator: "Curaçao Gaming Authority", verifyUrl: "https://cert.cga.cw/certificate?id=1" },
					{ regulator: "Curaçao GCB", verifyUrl: "https://cert.gcb.cw/certificate?id=2" },
					{ regulator: "Curaçao Gaming Authority", verifyUrl: "https://sub.cert.cga.cw/check" },
					{ regulator: "Certria", verifyUrl: "https://validator-xcm.certria.com/validate?domain=legitcasino.com" },
					{ regulator: "Malta Gaming Authority", verifyUrl: "https://authorisation.mga.org.mt/verification.aspx?lang=EN" },
					{ regulator: "Antillephone", verifyUrl: "https://validator.antillephone.com/validate?domain=legitcasino.com" },
					{ regulator: "UKGC", verifyUrl: "https://registers.gamblingcommission.gov.uk/12345" },
					{ regulator: "FCA", verifyUrl: "https://register.fca.org.uk/s/firm?id=001" },
					{ regulator: "FINRA", verifyUrl: "https://brokercheck.finra.org/firm/summary/123" },
					{ regulator: "BaFin", verifyUrl: "https://portal.bafin.de/database/InstInfo/" },
				],
			},
			{ verifiers: [verifier], now: FIXED_NOW },
		);

		expect(result.impersonationConfirmed).toBe(false);
		expect(result.findings).toEqual([]);
		expect(result.secondaryReportDomains).toEqual([]);
	});

	test("does not false-positive on unrelated links, target site own pages, or malformed URLs", async () => {
		const result = await verifyLicenseClaims(
			{
				targetDomain: "examplecasino.com",
				claimedEntities: [],
				claimedRegulators: [
					{ regulator: "eCOGRA", verifyUrl: "https://ecogra.org/verify/123" },
					{ regulator: "Responsible Gaming", verifyUrl: "https://www.begambleaware.org/" },
					{ regulator: "Curaçao Gaming Authority", verifyUrl: "https://examplecasino.com/terms" },
					{ regulator: "Curaçao Gaming Authority", verifyUrl: "not-a-valid-url" },
					{ regulator: "UKGC", verifyUrl: "javascript:alert(1)" },
					{ regulator: "MGA", verifyUrl: "mailto:support@examplecasino.com" },
				],
			},
			{ verifiers: [verifier], now: FIXED_NOW },
		);

		expect(result.impersonationConfirmed).toBe(false);
		expect(result.findings).toEqual([]);
	});
});
