import { describe, expect, test } from "bun:test";
import sharp from "sharp";

import type { AnalysisClient } from "../analysis/run";
import { createAbuseEmailDraft } from "../abuse/mail/draft";
import { AbuseRepository } from "../abuse/repository";
import { abuseReports } from "../abuse/schema";
import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { buildTechnicalEvidenceSections } from "../evidence/statement_render";
import type { CapturedNetworkRequest } from "../exfiltration/types";
import { caseReportedAs } from "../submissions/finding";
import { capturedDocumentContent } from "../website/archive/text";
import type { SiteVisitOptions, WebsiteArchiveResult } from "../website/archive/types";
import { analyzeWebsite } from "../website/analysis/ai";
import { websiteSubmission } from "../website/test_helpers";
import { createRegulatorSealHostVerifier } from "./seal_host_verifier";
import { extractCandidateLicenseSignals, extractLicenseClaims } from "./extract";
import {
	formatLicenseVerificationProof,
	isReportableSecondaryValidatorDomain,
	LICENSE_VERIFICATION_EVIDENCE_NAME,
	licenseVerificationEvidenceAttachment,
} from "./report";
import { verifyLicenseClaims } from "./verify";
import { eq } from "drizzle-orm";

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
	onLicenseExtract?: (inputText: string) => Record<string, unknown>;
	onClassify?: () => Record<string, unknown>;
	onNarrative?: (inputText: string) => string;
}): AnalysisClient {
	return {
		responses: {
			create: async (params: { text?: { format?: { name?: string } }; input?: unknown }) => {
				const formatName = params.text?.format?.name;
				const serializedInput = JSON.stringify(params.input ?? "");
				if (formatName === "license_claim_extraction") {
					const parsed = handlers.onLicenseExtract?.(serializedInput) ?? {
						claimedEntities: [],
						claimedRegulators: [],
					};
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
				const narrative = handlers.onNarrative?.(serializedInput) ?? "## Verdict\nVerified test narrative.";
				return makeStream(narrative);
			},
		},
	} as unknown as AnalysisClient;
}

const WHALEWINS_FOOTER_JSON = JSON.stringify({
	company: "Better World N.V.",
	registrationNumber: "160102",
	jurisdiction: "Curaçao",
	licenseNumber: "OGL/2024/9999/0000",
	licenseUrl: "https://cert.gcb.tw/certificate?id=whalewins-fake-seal",
	xnextUrl: "https://validator-xcm.certria.net/validate?token=whalewins-xcm",
	footerText: "whalewins.site is operated by Better World N.V. and licensed by the Curacao Gaming Control Board under OGL/2024/9999/0000.",
});

const WHALEWINS_HTML = `<!doctype html><html lang="en"><head><title>WhaleWins Crypto Casino</title></head><body>
<main><h1>WhaleWins Casino</h1><p>Deposit BTC, ETH, or USDT to play slots and live tables.</p></main>
<footer>
	<p>Operated by Better World N.V., registration 160102, licensed by Curacao Gaming Control Board (OGL/2024/9999/0000).</p>
	<a href="/licenses">Licenses</a>
	<a href="https://cert.gcb.tw/certificate?id=whalewins-fake-seal">Verify License</a>
</footer>
</body></html>`;

const WHALEWINS_REQUESTS: CapturedNetworkRequest[] = [
	{
		timestamp: "2026-12-10T10:00:01.000Z",
		url: "https://whalewins.site/api/f/footer",
		method: "GET",
		resourceType: "Fetch",
		documentUrl: "https://whalewins.site/",
		response: {
			status: 200,
			statusText: "OK",
			receivedAt: "2026-12-10T10:00:01.200Z",
			mimeType: "application/json",
			body: WHALEWINS_FOOTER_JSON,
		},
	},
];

describe("license verification claim extraction & guards", () => {
	test("extractCandidateLicenseSignals discovers forged validator URLs from /api/f/footer JSON", () => {
		const { html, text } = capturedDocumentContent(WHALEWINS_HTML);
		const signals = extractCandidateLicenseSignals({
			targetDomain: "whalewins.site",
			pages: [{ url: "https://whalewins.site/", title: "WhaleWins Crypto Casino", text, html }],
			requests: WHALEWINS_REQUESTS,
		});

		expect(signals.hasLicenseSignals).toBeTrue();
		expect(signals.relevantJsonResponses.map((r) => r.url)).toContain("https://whalewins.site/api/f/footer");
		const hosts = signals.candidateUrls.map((c) => c.host);
		expect(hosts).toContain("cert.gcb.tw");
		expect(hosts).toContain("validator-xcm.certria.net");
		const gcbCandidate = signals.candidateUrls.find((c) => c.host === "cert.gcb.tw");
		expect(gcbCandidate?.sourceUrl).toBe("https://whalewins.site/api/f/footer");
		expect(gcbCandidate?.contextKey).toBe("licenseUrl");
		expect(gcbCandidate?.matchKind).toBe("lookalike_regulator");
	});

	test("extractLicenseClaims skips LLM when no corporate or license signals are present", async () => {
		const submissionId = await websiteSubmission(1001n, "https://plain-blog.example/");
		let llmCalled = false;
		const client = createFakeAnalysisClient({
			onLicenseExtract: () => {
				llmCalled = true;
				return { claimedEntities: [], claimedRegulators: [] };
			},
		});

		const extracted = await extractLicenseClaims(
			{
				submissionId,
				targetDomain: "plain-blog.example",
				pages: [{ url: "https://plain-blog.example/", text: "Welcome to my cooking recipes blog.", html: "<h1>Recipes</h1>" }],
				requests: [],
			},
			{ client },
		);

		expect(llmCalled).toBeFalse();
		expect(extracted.claimedEntities).toEqual([]);
		expect(extracted.claimedRegulators).toEqual([]);
	});

	test("does not flag Google Funding Choices / IAB TCF CMP vendor privacy link (www.celtra.com) as Certria typosquat", async () => {
		// Regression test for prod submissions 390819281983510335 (crypto.g16g.com)
		// and 390480507835520174 (money.coloring-gamess.com).
		const cmpHtml = `<!doctype html><html lang="en"><head><title>Crypto Blog</title></head><body>
<main><h1>Daily Crypto News</h1><p>Market commentary and ad-supported articles.</p></main>
<div class="fc-dialog-container">
	<a class="fc-vendor-policy-link" aria-label="Celtra Inc, Privacy policy" tabindex="0" data-policy-link="https://www.celtra.com/privacy" href="#">Privacy policy</a>
	<a class="fc-vendor-policy-link" aria-label="Certia Ads, Privacy policy" tabindex="0" data-policy-link="https://www.certia.com/privacy" href="#">Privacy policy</a>
</div>
</body></html>`;
		const { html, text } = capturedDocumentContent(cmpHtml);

		const signals = extractCandidateLicenseSignals({
			targetDomain: "crypto.g16g.com",
			pages: [{ url: "https://crypto.g16g.com/", title: "Crypto Blog", text, html }],
			requests: [],
		});
		expect(signals.candidateUrls).toEqual([]);
		expect(signals.hasLicenseSignals).toBeFalse();

		const submissionId = await websiteSubmission(1005n, "https://crypto.g16g.com/");
		let llmCalled = false;
		const client = createFakeAnalysisClient({
			onLicenseExtract: () => {
				llmCalled = true;
				return { claimedEntities: [], claimedRegulators: [] };
			},
		});
		const extracted = await extractLicenseClaims(
			{
				submissionId,
				targetDomain: "crypto.g16g.com",
				pages: [{ url: "https://crypto.g16g.com/", title: "Crypto Blog", text, html }],
				requests: [],
			},
			{ client },
		);
		expect(llmCalled).toBeFalse();
		expect(extracted.claimedRegulators).toEqual([]);

		const result = await verifyLicenseClaims(extracted, {
			verifiers: [createRegulatorSealHostVerifier()],
		});
		expect(result.impersonationConfirmed).toBeFalse();
		expect(result.findings).toEqual([]);
	});

	test("extractLicenseClaims merges deterministic lookalike URLs even when the LLM call fails", async () => {
		const submissionId = await websiteSubmission(1002n, "https://whalewins.site/");
		const failingClient = {
			responses: {
				create: async () => {
					throw new Error("simulated LLM outage");
				},
			},
		} as unknown as AnalysisClient;

		const extracted = await extractLicenseClaims(
			{
				submissionId,
				targetDomain: "whalewins.site",
				pages: [{ url: "https://whalewins.site/", text: "WhaleWins Crypto Casino", html: WHALEWINS_HTML }],
				requests: WHALEWINS_REQUESTS,
			},
			{ client: failingClient },
		);

		const result = await verifyLicenseClaims(extracted, {
			verifiers: [createRegulatorSealHostVerifier()],
		});
		expect(result.impersonationConfirmed).toBeTrue();
		expect(result.secondaryReportDomains).toEqual(["cert.gcb.tw", "validator-xcm.certria.net"]);
	});

	test("isReportableSecondaryValidatorDomain refuses official regulators, third-party services, own service, and same site", () => {
		expect(isReportableSecondaryValidatorDomain("cert.cga.cw", "https://whalewins.site/").allowed).toBeFalse();
		expect(isReportableSecondaryValidatorDomain("cert.gcb.cw", "https://whalewins.site/").allowed).toBeFalse();
		expect(isReportableSecondaryValidatorDomain("gamblingcommission.gov.uk", "https://whalewins.site/").allowed).toBeFalse();
		expect(isReportableSecondaryValidatorDomain("google-analytics.com", "https://whalewins.site/").allowed).toBeFalse();
		expect(isReportableSecondaryValidatorDomain("stripe.com", "https://whalewins.site/").allowed).toBeFalse();
		expect(isReportableSecondaryValidatorDomain("phishing.support", "https://whalewins.site/").allowed).toBeFalse();
		expect(isReportableSecondaryValidatorDomain("whalewins.site", "https://whalewins.site/").allowed).toBeFalse();

		expect(isReportableSecondaryValidatorDomain("cert.gcb.tw", "https://whalewins.site/")).toEqual({
			allowed: true,
			normalizedHost: "cert.gcb.tw",
		});
		expect(isReportableSecondaryValidatorDomain("validator-xcm.certria.net", "https://whalewins.site/")).toEqual({
			allowed: true,
			normalizedHost: "validator-xcm.certria.net",
		});
	});
});

describe("Slice 2 end-to-end website analysis, reporting, mail drafting & evidence", () => {
	function fakeVisitSite(pageUrl: string, htmlDoc: string, requests: CapturedNetworkRequest[]) {
		const { html, text } = capturedDocumentContent(htmlDoc);
		const archive: WebsiteArchiveResult = {
			requestedUrl: pageUrl,
			url: pageUrl,
			hostname: new URL(pageUrl).hostname,
			navigationHops: [{ index: 0, url: pageUrl, hostname: new URL(pageUrl).hostname, status: 200, contentType: "text/html", contentCaptured: true }],
			archivedAt: new Date("2026-12-10T10:00:00.000Z"),
			route: "Tor exit",
			screenshotPng: PNG,
			mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${pageUrl}\r\n\r\n${htmlDoc}`, "utf8"),
			html: Buffer.from(html, "utf8"),
			text: Buffer.from(text, "utf8"),
			documentHtml: htmlDoc,
		};
		return async (options: SiteVisitOptions) => {
			if (options.walk) await options.walk(archive);
			return {
				initial: archive,
				recording: {
					startedAt: new Date("2026-12-10T10:00:00.000Z"),
					steps: [],
					requests,
					downloads: [],
					downloadFailures: [],
					clipboardWrites: [],
					agent: {
						outcome: "completed" as const,
						report: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "Visited main page and footer license section." },
						actions: [],
					},
				},
			};
		};
	}

	test("whalewins.site fixture: confirms impersonation, marks reportable, creates primary + secondary validator reports, drafts mail & statement proof", async () => {
		const submissionId = await websiteSubmission(1003n, "https://whalewins.site/");
		let narrativePrompt = "";
		const analysisClient = createFakeAnalysisClient({
			onLicenseExtract: () => ({
				claimedEntities: [
					{
						name: "Better World N.V.",
						registrationNumber: "160102",
						jurisdiction: "Curaçao",
						sourceUrl: "https://whalewins.site/api/f/footer",
						excerpt: "Operated by Better World N.V., registration 160102",
					},
				],
				claimedRegulators: [
					{
						regulator: "Curacao Gaming Control Board",
						licenseNumber: "OGL/2024/9999/0000",
						verifyUrl: "https://cert.gcb.tw/certificate?id=whalewins-fake-seal",
						sourceUrl: "https://whalewins.site/api/f/footer",
						excerpt: "licenseUrl: https://cert.gcb.tw/certificate?id=whalewins-fake-seal",
						claimKind: "licensed",
					},
					{
						regulator: "Certria Validator",
						licenseNumber: null,
						verifyUrl: "https://validator-xcm.certria.net/validate?token=whalewins-xcm",
						sourceUrl: "https://whalewins.site/api/f/footer",
						excerpt: "xnextUrl: https://validator-xcm.certria.net/validate?token=whalewins-xcm",
						claimKind: "licensed",
					},
				],
			}),
			onNarrative: (prompt) => {
				narrativePrompt = prompt;
				return "## Verdict\nConfirmed regulator impersonation via forged validator hosts cert.gcb.tw and validator-xcm.certria.net.";
			},
		});

		await analyzeWebsite(
			{ url: "https://whalewins.site/", submissionId },
			{
				visitSite: fakeVisitSite("https://whalewins.site/", WHALEWINS_HTML, WHALEWINS_REQUESTS),
				analysisClient,
				getInfo: async () => ({ ip_rdaps: [] } as never),
				domainRegistration: async () => undefined,
				licenseVerification: {
					verifiers: [createRegulatorSealHostVerifier()],
				},
			},
		);

		const submission = await SubmissionsEntity.get(submissionId);
		expect(submission?.status).toBe("reported");
		expect(caseReportedAs(submission!.data)).toBe("impersonation");
		const route0 = submission!.data.kind === "website" ? submission!.data.website.routes?.[0] : undefined;
		expect(route0?.licenseVerification?.impersonationConfirmed).toBeTrue();
		expect(route0?.licenseVerification?.secondaryReportDomains).toEqual(["cert.gcb.tw", "validator-xcm.certria.net"]);
		expect(narrativePrompt).toContain("CONFIRMED impersonation");
		expect(narrativePrompt).toContain("cert.gcb.tw");

		// Verify primary + secondary abuse reports in DB.
		const db = await getDb();
		const reports = await db.select().from(abuseReports).where(eq(abuseReports.submissionId, submissionId)).all();
		expect(reports.length).toBe(3);

		const inputs = await Promise.all(reports.map((r) => AbuseRepository.getReportInput(r.id)));
		const byTarget = new Map(inputs.map((inp) => [inp!.targets[0]!.normalizedTarget, inp!]));

		const primaryReport = byTarget.get("whalewins.site");
		expect(primaryReport).toBeDefined();
		expect(primaryReport!.report.allegationCategory).toBe("impersonation");
		expect(primaryReport!.report.description).toContain("cert.gcb.tw");
		expect(primaryReport!.report.description).toContain("https://whalewins.site/api/f/footer");
		expect(primaryReport!.evidenceArtifacts.some((a) => a.name === LICENSE_VERIFICATION_EVIDENCE_NAME)).toBeTrue();

		const gcbFakeReport = byTarget.get("cert.gcb.tw");
		expect(gcbFakeReport).toBeDefined();
		expect(gcbFakeReport!.report.allegationCategory).toBe("impersonation");
		expect(gcbFakeReport!.report.description).toContain("typosquatted/forged regulator verification host");
		expect(gcbFakeReport!.report.description).toContain("cert.gcb.cw");
		expect(gcbFakeReport!.report.idempotencyKey).toMatch(/^forged-regulator-validator:/);

		const certriaFakeReport = byTarget.get("validator-xcm.certria.net");
		expect(certriaFakeReport).toBeDefined();
		expect(certriaFakeReport!.report.allegationCategory).toBe("impersonation");
		expect(certriaFakeReport!.report.description).toContain("typosquatted/forged regulator verification host");
		expect(certriaFakeReport!.report.idempotencyKey).toMatch(/^forged-regulator-validator:/);

		// Verify abuse mail drafting includes reproducible regulator impersonation proof.
		const licenseArtifact = primaryReport!.evidenceArtifacts.find((a) => a.name === LICENSE_VERIFICATION_EVIDENCE_NAME)!;
		const draft = await createAbuseEmailDraft(
			{
				report: primaryReport!.report,
				target: primaryReport!.targets[0]!,
				route: {
					providerDisplayName: "Example Registrar",
					resolverProvenance: { contact: { source: "registrar_rdap", organization: "Example Registrar" } },
					resolutionSnapshot: {},
					createdAt: new Date("2026-12-10T10:05:00.000Z"),
				},
				recipient: "abuse@registrar.example",
				attachmentNames: [LICENSE_VERIFICATION_EVIDENCE_NAME],
				evidence: [
					{
						filename: licenseArtifact.name,
						mimeType: licenseArtifact.mimeType,
						content: licenseArtifact.blob,
					},
				],
			},
			{
				generateSummary: async () =>
					"whalewins.site displays forged regulator verification seals pointing to cert.gcb.tw and validator-xcm.certria.net (served via https://whalewins.site/api/f/footer) instead of official Curaçao hosts.",
			},
		);

		expect(draft.body).toContain("Verified regulator / corporate license impersonation:");
		expect(draft.body).toContain("cert.gcb.tw");
		expect(draft.body).toContain("cert.gcb.cw");
		expect(draft.body).toContain("validator-xcm.certria.net");
		expect(draft.body).toContain("https://whalewins.site/api/f/footer");

		// Verify PDF/PNG technical evidence statement rendering includes the verification section.
		const sections = buildTechnicalEvidenceSections({
			target: "whalewins.site",
			observedUrls: ["https://whalewins.site/"],
			attachments: [
				{
					filename: licenseArtifact.name,
					mimeType: licenseArtifact.mimeType,
					content: licenseArtifact.blob,
				},
			],
		});
		const verificationSection = sections.find((s) => s.heading === "Regulator & Corporate License Impersonation Verification");
		expect(verificationSection).toBeDefined();
		expect(verificationSection!.text).toContain("cert.gcb.tw");
		expect(verificationSection!.text).toContain("https://whalewins.site/api/f/footer");
	});

	test("legitimate casino negative case: official cert.cga.cw seal produces impersonationConfirmed=false and zero abuse reports", async () => {
		const legitUrl = "https://legit-casino.example/";
		const submissionId = await websiteSubmission(1004n, legitUrl);
		const legitHtml = `<!doctype html><html lang="en"><head><title>Legit Casino</title></head><body>
<footer>
	<p>Operated by Real Gaming N.V., licensed by Curaçao Gaming Authority.</p>
	<a href="https://cert.cga.cw/certificate?id=legit-123">Verify License</a>
</footer>
</body></html>`;
		const legitRequests: CapturedNetworkRequest[] = [
			{
				timestamp: "2026-12-10T10:00:01.000Z",
				url: "https://legit-casino.example/api/f/footer",
				method: "GET",
				resourceType: "Fetch",
				documentUrl: legitUrl,
				response: {
					status: 200,
					statusText: "OK",
					receivedAt: "2026-12-10T10:00:01.100Z",
					mimeType: "application/json",
					body: JSON.stringify({
						company: "Real Gaming N.V.",
						licenseUrl: "https://cert.cga.cw/certificate?id=legit-123",
					}),
				},
			},
		];

		let narrativePrompt = "";
		const analysisClient = createFakeAnalysisClient({
			onLicenseExtract: () => ({
				claimedEntities: [{ name: "Real Gaming N.V.", registrationNumber: null, jurisdiction: "Curaçao", sourceUrl: legitUrl, excerpt: "Operated by Real Gaming N.V." }],
				claimedRegulators: [
					{
						regulator: "Curaçao Gaming Authority",
						licenseNumber: null,
						verifyUrl: "https://cert.cga.cw/certificate?id=legit-123",
						sourceUrl: "https://legit-casino.example/api/f/footer",
						excerpt: "licenseUrl: https://cert.cga.cw/certificate?id=legit-123",
						claimKind: "licensed",
					},
				],
			}),
			onNarrative: (prompt) => {
				narrativePrompt = prompt;
				return "## Verdict\nNo threat found.";
			},
		});

		await analyzeWebsite(
			{ url: legitUrl, submissionId },
			{
				visitSite: fakeVisitSite(legitUrl, legitHtml, legitRequests),
				analysisClient,
				getInfo: async () => ({ ip_rdaps: [] } as never),
				domainRegistration: async () => undefined,
				licenseVerification: {
					verifiers: [createRegulatorSealHostVerifier()],
				},
			},
		);

		const submission = await SubmissionsEntity.get(submissionId);
		expect(submission?.status).toBe("invalid");
		const route0 = submission!.data.kind === "website" ? submission!.data.website.routes?.[0] : undefined;
		expect(route0?.licenseVerification?.impersonationConfirmed).toBeFalse();
		expect(route0?.licenseVerification?.findings).toEqual([]);
		expect(route0?.licenseVerification?.secondaryReportDomains).toEqual([]);
		expect(narrativePrompt).toContain("impersonation NOT confirmed");

		const db = await getDb();
		const reports = await db.select().from(abuseReports).where(eq(abuseReports.submissionId, submissionId)).all();
		expect(reports.length).toBe(0);
	});

	test("formatLicenseVerificationProof + licenseVerificationEvidenceAttachment stay silent when impersonationConfirmed is false", () => {
		const unconfirmed = {
			impersonationConfirmed: false,
			findings: [],
			secondaryReportDomains: [],
			checkedAt: "2026-12-10T10:00:00.000Z",
			summary: "No indicators found.",
		};
		expect(formatLicenseVerificationProof(unconfirmed)).toBe("");
		const attachment = licenseVerificationEvidenceAttachment({
			targetDomain: "legit-casino.example",
			result: unconfirmed,
		});
		expect(attachment.filename).toBe(LICENSE_VERIFICATION_EVIDENCE_NAME);
	});
});
