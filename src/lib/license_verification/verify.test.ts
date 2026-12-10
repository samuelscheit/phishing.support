import { describe, expect, test } from "bun:test";

import {
	createCgaRegistryVerifier,
	createMemoryRegistryCache,
	createRegulatorSealHostVerifier,
	createUkgcRegistryVerifier,
	type LicenseVerifier,
	UKGC_BUSINESSES_CSV_URL,
	UKGC_DOMAINS_CSV_URL,
	verifyLicenseClaims,
} from "./index";

const UKGC_DOMAINS_CSV = "Account Number,Domain Name,Status\r\n55148,www.bet365.com,Active\r\n";
const UKGC_BUSINESSES_CSV = 'Account Number,Account Name,Status\r\n55148,"Hillside (UK Gaming) ENC Limited",Active\r\n';

describe("verifyLicenseClaims orchestrator", () => {
	test("confirms impersonation on the full whalewins.site fixture with secondary report domains", async () => {
		const cache = createMemoryRegistryCache();
		const mockFetch = async (url: string | URL): Promise<Response> => {
			const href = String(url);
			if (href === UKGC_DOMAINS_CSV_URL) return new Response(UKGC_DOMAINS_CSV, { status: 200 });
			if (href === UKGC_BUSINESSES_CSV_URL) return new Response(UKGC_BUSINESSES_CSV, { status: 200 });
			return new Response("Not Found", { status: 404 });
		};

		const verifiers: LicenseVerifier[] = [
			createRegulatorSealHostVerifier(),
			createUkgcRegistryVerifier({ cache, fetch: mockFetch }),
			createCgaRegistryVerifier({
				entries: [
					{
						licenseNumber: "OGL/2024/836/0401",
						companyName: "Better World N.V.",
						registrationNumber: "132488",
					},
				],
			}),
		];

		const result = await verifyLicenseClaims(
			{
				targetDomain: "whalewins.site",
				claimedEntities: [
					{
						name: "Better World N.V.",
						registrationNumber: "132488",
						jurisdiction: "Curaçao",
						sourceUrl: "https://whalewins.site/api/f/terms",
						excerpt: "Operated by Better World N.V., registration number 132488",
					},
					{
						name: "Herpestidae Services Limited",
						registrationNumber: "HE 410029",
						jurisdiction: "Cyprus",
						sourceUrl: "https://whalewins.site/api/f/terms",
					},
				],
				claimedRegulators: [
					{
						regulator: "Curaçao Gaming Authority",
						licenseNumber: "OGL/2024/836/0401",
						verifyUrl: "https://cert.gcb.tw/certificate?id=bw-0401",
						sourceUrl: "https://whalewins.site/api/f/footer",
						claimKind: "licensed",
					},
					{
						regulator: "XNext/Certria",
						verifyUrl: "https://validator-xcm.certria.net/validate?domain=whalewins.site&sig=xyz",
						sourceUrl: "https://whalewins.site/api/f/footer",
						claimKind: "certified",
					},
					{
						regulator: "UKGC Standards",
						sourceUrl: "https://whalewins.site/api/f/terms",
						claimKind: "standards",
					},
					{
						regulator: "eCOGRA",
						sourceUrl: "https://whalewins.site/api/f/terms",
						claimKind: "certified",
					},
				],
			},
			{ verifiers, now: () => new Date("2026-04-10T12:00:00.000Z") },
		);

		expect(result.impersonationConfirmed).toBe(true);
		expect(result.checkedAt).toBe("2026-04-10T12:00:00.000Z");
		expect(result.secondaryReportDomains).toEqual(["cert.gcb.tw", "validator-xcm.certria.net"]);

		const highFindings = result.findings.filter((f) => f.confidence === "high");
		const mediumFindings = result.findings.filter((f) => f.confidence === "medium");
		expect(highFindings).toHaveLength(2);
		expect(highFindings.every((f) => f.kind === "forged_regulator_seal_host")).toBe(true);
		expect(mediumFindings).toHaveLength(2);
		expect(result.summary).toContain("Impersonation confirmed for whalewins.site");
		expect(result.summary).toContain("cert.gcb.tw");
		expect(result.summary).toContain("validator-xcm.certria.net");
	});

	test("isolates crashing verifier plugins so remaining plugins still produce findings", async () => {
		const crashingVerifier: LicenseVerifier = {
			id: "crashing_plugin",
			verify() {
				throw new Error("boom");
			},
		};

		const result = await verifyLicenseClaims(
			{
				targetDomain: "whalewins.site",
				claimedEntities: [],
				claimedRegulators: [
					{
						regulator: "Curaçao GCB",
						verifyUrl: "https://cert.gcb.tw/certificate?id=1",
					},
				],
			},
			{
				verifiers: [crashingVerifier, createRegulatorSealHostVerifier()],
				now: () => new Date("2026-04-10T12:00:00.000Z"),
			},
		);

		expect(result.impersonationConfirmed).toBe(true);
		expect(result.findings).toHaveLength(1);
		expect(result.secondaryReportDomains).toEqual(["cert.gcb.tw"]);
	});
});
