import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import sharp from "sharp";

import type { AnalysisClient } from "../analysis/run";
import { AbuseRepository } from "../abuse/repository";
import { resolveAbuseTarget } from "../abuse/resolver";
import { abuseReports } from "../abuse/schema";
import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import type { CapturedNetworkRequest } from "../exfiltration/types";
import { createRegulatorSealHostVerifier } from "../license_verification/seal_host_verifier";
import { analyzeWebsite } from "../website/analysis/ai";
import { capturedDocumentContent } from "../website/archive/text";
import type { SiteVisitOptions, WebsiteArchiveResult } from "../website/archive/types";
import { websiteSubmission } from "../website/test_helpers";
import { PAYMENT_ONRAMP_EVIDENCE_NAME } from "./reporting";

useTemporaryDatabase();
process.env.ABUSE_TRACKING_TOKEN_SECRET ??= "0123456789abcdef0123456789abcdef";

const PNG = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#ffffff" } })
	.composite([{ input: { create: { width: 16, height: 8, channels: 3, background: "#202124" } }, top: 8, left: 8 }])
	.png()
	.toBuffer();

function makeStream(outputText: string, outputParsed?: unknown) {
	return {
		async *[Symbol.asyncIterator]() {
			yield {
				type: "response.completed",
				response: {
					id: "resp_test",
					status: "completed",
					output: [
						{
							type: "message",
							id: "msg_test",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: outputText, annotations: [] }],
						},
					],
					output_text: outputText,
					...(outputParsed !== undefined ? { output_parsed: outputParsed } : {}),
				},
			};
		},
	};
}

function createFakeAnalysisClient(handlers: {
	onLicenseExtract?: () => Record<string, unknown>;
	onClassify?: () => Record<string, unknown>;
} = {}): AnalysisClient {
	return {
		responses: {
			create: async (params: { text?: { format?: { name?: string } } }) => {
				if (params.text?.format?.name === "license_claim_extraction") {
					const parsed = handlers.onLicenseExtract?.() ?? { claimedEntities: [], claimedRegulators: [] };
					return makeStream(JSON.stringify(parsed), parsed);
				}
				if (params.text) {
					const parsed = handlers.onClassify?.() ?? {
						finding: "benign",
						phishingBasis: "none",
						evidenceQuote: "",
						collectionFieldRefs: [],
						lureKind: "none",
						hiddenFrameRef: "",
						mobileHandoff: false,
						impersonatedBrand: "",
						brandOfficialUrl: "",
						brandEvidenceSource: "none",
						brandEvidenceQuote: "",
					};
					return makeStream(JSON.stringify(parsed), parsed);
				}
				return makeStream("## Verdict\nVerified test narrative.");
			},
		},
	} as unknown as AnalysisClient;
}

function fakeVisitSite(params: { url: string; html: string; requests: CapturedNetworkRequest[] }) {
	const { html, text } = capturedDocumentContent(params.html);
	const archive: WebsiteArchiveResult = {
		requestedUrl: params.url,
		url: params.url,
		hostname: new URL(params.url).hostname,
		navigationHops: [
			{
				index: 0,
				url: params.url,
				hostname: new URL(params.url).hostname,
				status: 200,
				contentType: "text/html",
				contentCaptured: true,
			},
		],
		archivedAt: new Date("2026-12-10T18:30:00.000Z"),
		route: "Tor exit",
		screenshotPng: PNG,
		mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${params.url}\r\n\r\n${params.html}`, "utf8"),
		html: Buffer.from(html, "utf8"),
		text: Buffer.from(text, "utf8"),
		documentHtml: params.html,
		userAgent: "Mozilla/5.0 Test",
	};
	return async (options: SiteVisitOptions) => {
		if (options.walk) await options.walk(archive);
		return {
			initial: archive,
			recording: {
				startedAt: new Date("2026-12-10T18:30:00.000Z"),
				steps: [],
				requests: params.requests,
				downloads: [],
				downloadFailures: [],
				clipboardWrites: [],
				agent: {
					outcome: "completed" as const,
					report: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "Visited site and deposit flow." },
					actions: [],
				},
			},
		};
	};
}

const ONRAMP_REQUESTS: CapturedNetworkRequest[] = [
	{
		timestamp: "2026-12-10T18:30:05.000Z",
		method: "GET",
		url: "https://buy.onramper.com/?apiKey=pk_prod_01WHALEWINS&wallets=btc:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh&defaultFiat=EUR",
		requestHeaders: { referer: "https://whalewins.site/deposit" },
	},
	{
		timestamp: "2026-12-10T18:30:10.000Z",
		method: "GET",
		url: "https://or2.banxa.com/verification?coinType=BTC&walletAddress=bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
		requestHeaders: { referer: "https://buy.onramper.com/?apiKey=pk_prod_01WHALEWINS" },
	},
];

describe("Slice 3 end-to-end website analysis payment onramp gating", () => {
	test("clean site using Onramper + Banxa records paymentOnramps on route but creates ZERO abuse reports", async () => {
		const submissionId = await websiteSubmission(2001n, "https://legit-wallet.example/");
		const html = `<!doctype html><html><head><title>Legit Wallet</title></head><body><h1>Buy Crypto</h1><p>Purchase crypto directly via Onramper or Banxa.</p></body></html>`;

		await analyzeWebsite(
			{
				url: "https://legit-wallet.example/",
				submissionId,
				reporterIp: "198.51.100.1",
				reporterCountry: "DE",
				reporterHeaders: {},
			},
			{
				getInfo: async () => ({ ip_rdaps: [] }) as never,
				domainRegistration: async () => undefined,
				timestampEvidence: async () => undefined as never,
				visitSite: fakeVisitSite({
					url: "https://legit-wallet.example/",
					html,
					requests: ONRAMP_REQUESTS,
				}) as never,
				analysisClient: createFakeAnalysisClient(),
			},
		);

		const submission = await SubmissionsEntity.get(submissionId);
		expect(submission?.status).toBe("invalid");
		expect(submission?.data.kind).toBe("website");
		if (submission?.data.kind === "website") {
			expect(submission.data.website.routes?.[0]?.paymentOnramps?.map((d) => d.key)).toEqual([
				"onramper:pk_prod_01WHALEWINS",
				"banxa:or2",
			]);
		}

		const reports = await (await getDb())
			.select()
			.from(abuseReports)
			.where(eq(abuseReports.submissionId, submissionId));
		expect(reports).toHaveLength(0);
	});

	test("confirmed impersonation site (whalewins.site) files primary + secondary + Banxa & Onramper service_account reports", async () => {
		const submissionId = await websiteSubmission(2002n, "https://whalewins.site/");
		const html = `<!doctype html><html><head><title>WhaleWins Casino</title></head><body>
			<h1>WhaleWins Casino</h1>
			<p>Licensed by Curacao Gaming Control Board (OGL/2024/9999/0000).</p>
			<a href="https://cert.gcb.tw/certificate?id=whalewins-fake-seal">Verify License</a>
		</body></html>`;

		await analyzeWebsite(
			{
				url: "https://whalewins.site/",
				submissionId,
				reporterIp: "198.51.100.2",
				reporterCountry: "DE",
				reporterHeaders: {},
			},
			{
				getInfo: async () => ({ ip_rdaps: [] }) as never,
				domainRegistration: async () => undefined,
				timestampEvidence: async () => undefined as never,
				visitSite: fakeVisitSite({
					url: "https://whalewins.site/",
					html,
					requests: ONRAMP_REQUESTS,
				}) as never,
				analysisClient: createFakeAnalysisClient({
					onLicenseExtract: () => ({
						claimedEntities: [{ name: "Better World N.V.", registrationNumber: "160102", jurisdiction: "Curaçao", sourceUrl: "https://whalewins.site/", excerpt: "Better World N.V." }],
						claimedRegulators: [
							{
								regulator: "Curacao Gaming Control Board",
								licenseNumber: "OGL/2024/9999/0000",
								verifyUrl: "https://cert.gcb.tw/certificate?id=whalewins-fake-seal",
								sourceUrl: "https://whalewins.site/",
								excerpt: "Licensed by Curacao Gaming Control Board",
								claimKind: "licensed",
							},
						],
					}),
				}),
				licenseVerification: {
					verifiers: [createRegulatorSealHostVerifier()],
				},
			},
		);

		const submission = await SubmissionsEntity.get(submissionId);
		expect(submission?.status).toBe("reported");

		const reports = await (await getDb())
			.select()
			.from(abuseReports)
			.where(eq(abuseReports.submissionId, submissionId));
		const targetEntries = (await Promise.all(reports.map(async (r) => ({
			report: r,
			targets: await AbuseRepository.listTargets(r.id),
			artifacts: await AbuseRepository.listArtifacts(r.id),
		}))));

		const allNormalizedTargets = targetEntries.flatMap((entry) => entry.targets.map((t) => `${t.targetType}:${t.normalizedTarget}`));
		expect(allNormalizedTargets).toContain("domain:whalewins.site");
		expect(allNormalizedTargets).toContain("domain:cert.gcb.tw");
		expect(allNormalizedTargets).toContain("service_account:banxa-merchant:or2");
		expect(allNormalizedTargets).toContain("service_account:onramper-merchant:pk_prod_01WHALEWINS");

		const banxaEntry = targetEntries.find((e) => e.targets.some((t) => t.normalizedTarget === "banxa-merchant:or2"))!;
		expect(banxaEntry.artifacts.some((a) => a.name === PAYMENT_ONRAMP_EVIDENCE_NAME)).toBe(true);
		const banxaResolved = await resolveAbuseTarget({
			normalizedTarget: "banxa-merchant:or2",
			targetType: "service_account",
			observedUrls: banxaEntry.targets[0]!.observedUrls,
		});
		expect(banxaResolved.routes[0]?.verifiedEmail).toBe("fraud@banxa.com");

		const onramperEntry = targetEntries.find((e) => e.targets.some((t) => t.normalizedTarget === "onramper-merchant:pk_prod_01WHALEWINS"))!;
		const onramperResolved = await resolveAbuseTarget({
			normalizedTarget: "onramper-merchant:pk_prod_01WHALEWINS",
			targetType: "service_account",
			observedUrls: onramperEntry.targets[0]!.observedUrls,
		});
		expect(onramperResolved.routes[0]?.verifiedEmail).toBe("support@onramper.com");
	});
});
