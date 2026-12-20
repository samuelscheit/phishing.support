import { describe, expect, test } from "bun:test";

import type { AnalysisClient } from "../../analysis/run";
import { fabricEgressLabel, type FabricEgress } from "../../browser/fabric";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { scriptedSiteVisit, type ScriptedPage } from "../../site_visit/test_helpers";
import { websiteSubmissionDedupeKey } from "../../submissions/website";
import { targetCountryForGeoTor } from "../archive/cloaking";
import { WebsiteCaptureFailedError, WebsiteUnreachableError } from "../archive/errors";
import type { SiteVisitOptions } from "../archive/types";
import type { WebsiteCloaking, WebsiteNavigationHop } from "../types";
import { navigationHop } from "../test_helpers";
import { analyzeWebsite } from "./ai";

useTemporaryDatabase();

const TDS_URL = "https://clm6623813.autos/proceed2?r_countrycode=PL&exptoken=abc";
const PLAIN_LURE_URL = "https://clm6623813.autos/offer";
const DECOY_URL = "https://www.google.com/";
const PHISHING_URL = "https://f24ac216.bank-login-check.workers.dev/sign-in";

const NOTHING = {
	finding: "insufficient_evidence",
	phishingBasis: "none",
	evidenceQuote: "",
	collectionFieldRefs: [],
	lureKind: "none",
	hiddenFrameRef: "",
	mobileHandoff: false,
};

const PHISHING = {
	finding: "phishing",
	phishingBasis: "credential_theft",
	impersonatedBrand: "Microsoft",
	brandOfficialUrl: "https://www.microsoft.com",
	brandEvidenceSource: "page_text",
	brandEvidenceQuote: "Sign in to Example Bank",
	evidenceQuote: "Sign in to Example Bank",
	collectionFieldRefs: [],
	lureKind: "none",
	hiddenFrameRef: "",
	mobileHandoff: false,
};

function makePage(params: {
	requestedUrl: string;
	url: string;
	text: string;
	hops: WebsiteNavigationHop[];
	egress: FabricEgress;
	egressCountry?: string;
	cloaking?: WebsiteCloaking;
}): ScriptedPage {
	const html = `<html><body><h1>${params.text}</h1></body></html>`;
	return {
		requestedUrl: params.requestedUrl,
		url: params.url,
		hostname: new URL(params.url).hostname,
		navigationHops: params.hops,
		archivedAt: new Date("2026-12-02T17:45:00Z"),
		route: fabricEgressLabel(params.egress, params.egressCountry),
		egress: params.egress,
		...(params.egressCountry ? { egressCountry: params.egressCountry } : {}),
		...(params.cloaking ? { cloaking: params.cloaking } : {}),
		mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${params.url}\r\n\r\n${html}`, "utf8"),
		html: Buffer.from(html, "utf8"),
		text: Buffer.from(params.text, "utf8"),
	};
}

function modelFor(classify: (inputText: string) => unknown): AnalysisClient {
	let call = 0;
	return {
		responses: {
			create: async (options: { text?: unknown; input?: unknown }) => {
				call++;
				const inputText = JSON.stringify(options.input ?? "");
				const text = options.text ? JSON.stringify(classify(inputText)) : "Analysis completed.";
				return (async function* () {
					yield {
						type: "response.completed",
						response: {
							id: `response-${call}`,
							status: "completed",
							output: [{ type: "message", content: [{ type: "output_text", text }] }],
							usage: { total_tokens: 10 },
						},
					};
				})();
			},
		},
	} as unknown as AnalysisClient;
}

describe("targetCountryForGeoTor", () => {
	test("prefers reporterCountry, falls back to URL geo query params, and skips the residential exit country", () => {
		expect(targetCountryForGeoTor(PLAIN_LURE_URL, "pl", "DE")).toBe("PL");
		expect(targetCountryForGeoTor(TDS_URL, undefined, "DE")).toBe("PL");
		expect(targetCountryForGeoTor("https://lure.example/?country=fr", undefined, "DE")).toBe("FR");
		expect(targetCountryForGeoTor("https://lure.example/?geo=us", "gb", "DE")).toBe("GB");
		expect(targetCountryForGeoTor(PLAIN_LURE_URL, "DE", "DE")).toBeUndefined();
		expect(targetCountryForGeoTor("https://lure.example/?r_countrycode=DE", undefined, "DE")).toBeUndefined();
		expect(targetCountryForGeoTor(PLAIN_LURE_URL, undefined, "DE")).toBeUndefined();
		expect(targetCountryForGeoTor(PLAIN_LURE_URL, "invalid", "DE")).toBeUndefined();
	});
});

describe("country-pinned Tor fallback after residential decoy", () => {
	async function runCase(params: {
		id: bigint;
		url: string;
		reporterCountry?: string;
		visit: (options: SiteVisitOptions) => ScriptedPage;
	}) {
		const calls: SiteVisitOptions[] = [];
		await SubmissionsEntity.create({
			id: params.id,
			kind: "website",
			data: { kind: "website", website: { url: params.url } },
			dedupeKey: websiteSubmissionDedupeKey(`${params.url}#${params.id}`),
			status: "running",
			source: params.url,
		});
		await analyzeWebsite(
			{ submissionId: params.id, url: params.url, ...(params.reporterCountry ? { reporterCountry: params.reporterCountry } : {}) },
			{
				getInfo: async () => ({ ip_rdaps: [] }),
				analysisClient: modelFor((input) => (input.includes("Sign in to Example Bank") ? PHISHING : NOTHING)),
				domainRegistration: async () => undefined,
				brandAffiliation: async () => undefined,
				timestampEvidence: async () => undefined,
				browserBackoffMs: [1],
				rotationBudgetMs: 0,
				visitSite: scriptedSiteVisit(params.visit, { calls }),
			},
		);
		const submission = await SubmissionsEntity.get(params.id);
		return { calls, submission, website: submission?.data.kind === "website" ? submission.data.website : undefined };
	}

	test("falls back to country-pinned Tor when DE residential exit hits a scripted decoy for a PL reporter", async () => {
		const { calls, submission, website } = await runCase({
			id: 9101n,
			url: PLAIN_LURE_URL,
			reporterCountry: "PL",
			visit: (options) => {
				if (options.egress === "phishing") {
					return makePage({
						requestedUrl: PLAIN_LURE_URL,
						url: PHISHING_URL,
						text: "Sign in to Example Bank",
						hops: [
							navigationHop(0, PLAIN_LURE_URL, { status: 200, redirectTo: PHISHING_URL }),
							navigationHop(1, PHISHING_URL, { status: 200, contentCaptured: true }),
						],
						egress: "phishing",
						egressCountry: options.egressCountry,
					});
				}
				return makePage({
					requestedUrl: PLAIN_LURE_URL,
					url: DECOY_URL,
					text: "Google Search",
					hops: [
						navigationHop(0, PLAIN_LURE_URL, { status: 200, redirectTo: DECOY_URL }),
						navigationHop(1, DECOY_URL, { status: 200, contentCaptured: true }),
					],
					egress: "residential",
					cloaking: { outcome: "scripted", detail: `${PLAIN_LURE_URL} sent the residential exit to google.com by script` },
				});
			},
		});

		// The decoy walk is benign on Windows, so it falls back through macOS and iPhone before the Tor retry.
		expect(calls.map(({ egress, egressCountry, device }) => ({ egress, egressCountry, device }))).toEqual([
			{ egress: undefined, egressCountry: "PL", device: undefined },
			{ egress: undefined, egressCountry: "PL", device: "macos" },
			{ egress: undefined, egressCountry: "PL", device: "iphone" },
			{ egress: "phishing", egressCountry: "PL", device: undefined },
		]);
		expect(submission?.status).toBe("reported");
		expect(website?.cloaking).toBeUndefined();
		expect(website?.analyzedRoute).toBe(1);
		expect(website?.routes?.map((r) => r.visitor?.network)).toEqual(["residential exit", "Tor exit (PL)"]);
		expect(website?.routes?.[1]?.hops?.at(-1)?.url).toBe(PHISHING_URL);
	});

	test("uses URL r_countrycode=PL when reporterCountry is absent and residential gets HTTP-redirected to a decoy", async () => {
		const { calls, submission, website } = await runCase({
			id: 9102n,
			url: TDS_URL,
			visit: (options) => {
				if (options.egress === "phishing") {
					return makePage({
						requestedUrl: TDS_URL,
						url: PHISHING_URL,
						text: "Sign in to Example Bank",
						hops: [
							navigationHop(0, TDS_URL, { status: 302, redirectTo: PHISHING_URL }),
							navigationHop(1, PHISHING_URL, { status: 200, contentCaptured: true }),
						],
						egress: "phishing",
						egressCountry: options.egressCountry,
					});
				}
				return makePage({
					requestedUrl: TDS_URL,
					url: DECOY_URL,
					text: "Google Search",
					hops: [
						navigationHop(0, TDS_URL, { status: 302, redirectTo: DECOY_URL }),
						navigationHop(1, DECOY_URL, { status: 200, contentCaptured: true }),
					],
					egress: "residential",
				});
			},
		});

		// The decoy walk is benign on Windows, so it falls back through macOS and iPhone before the Tor retry.
		expect(calls.map(({ egress, egressCountry, device }) => ({ egress, egressCountry, device }))).toEqual([
			{ egress: undefined, egressCountry: "PL", device: undefined },
			{ egress: undefined, egressCountry: "PL", device: "macos" },
			{ egress: undefined, egressCountry: "PL", device: "iphone" },
			{ egress: "phishing", egressCountry: "PL", device: undefined },
		]);
		expect(submission?.status).toBe("reported");
		expect(website?.analyzedRoute).toBe(1);
		expect(website?.routes?.[1]?.hops?.at(-1)?.url).toBe(PHISHING_URL);
	});

	test("does not retry over Tor when reporterCountry matches the residential exit country (DE)", async () => {
		const { calls, submission, website } = await runCase({
			id: 9103n,
			url: PLAIN_LURE_URL,
			reporterCountry: "DE",
			visit: () => makePage({
				requestedUrl: PLAIN_LURE_URL,
				url: DECOY_URL,
				text: "Google Search",
				hops: [
					navigationHop(0, PLAIN_LURE_URL, { status: 200, redirectTo: DECOY_URL }),
					navigationHop(1, DECOY_URL, { status: 200, contentCaptured: true }),
				],
				egress: "residential",
				cloaking: { outcome: "scripted", detail: `${PLAIN_LURE_URL} sent the residential exit to google.com by script` },
			}),
		});

		expect(calls.map(({ egress, egressCountry, device }) => ({ egress, egressCountry, device }))).toEqual([
			{ egress: undefined, egressCountry: undefined, device: undefined },
			{ egress: undefined, egressCountry: undefined, device: "macos" },
			{ egress: undefined, egressCountry: undefined, device: "iphone" },
		]);
		expect(submission?.status).toBe("failed");
		expect(website?.cloaking?.outcome).toBe("unresolved");
	});

	test("preserves the original suspected-cloaking failure when the country-pinned Tor fallback fails", async () => {
		const { calls, submission, website } = await runCase({
			id: 9104n,
			url: PLAIN_LURE_URL,
			reporterCountry: "PL",
			visit: (options) => {
				if (options.egress === "phishing") {
					throw new WebsiteCaptureFailedError([new WebsiteUnreachableError("phishing", "HTTP 403 via Tor")]);
				}
				return makePage({
					requestedUrl: PLAIN_LURE_URL,
					url: DECOY_URL,
					text: "Google Search",
					hops: [
						navigationHop(0, PLAIN_LURE_URL, { status: 200, redirectTo: DECOY_URL }),
						navigationHop(1, DECOY_URL, { status: 200, contentCaptured: true }),
					],
					egress: "residential",
					cloaking: { outcome: "scripted", detail: `${PLAIN_LURE_URL} sent the residential exit to google.com by script` },
				});
			},
		});

		expect(calls.map(({ egress, device }) => ({ egress, device }))).toEqual([
			{ egress: undefined, device: undefined },
			{ egress: undefined, device: "macos" },
			{ egress: undefined, device: "iphone" },
			{ egress: "phishing", device: undefined },
		]);
		expect(submission?.status).toBe("failed");
		expect(website?.cloaking?.outcome).toBe("unresolved");
		expect(website?.routes).toHaveLength(1);
	});

	test("does not retry over Tor for a normal same-site 200 benign page", async () => {
		const { calls, submission } = await runCase({
			id: 9105n,
			url: PLAIN_LURE_URL,
			reporterCountry: "PL",
			visit: () => makePage({
				requestedUrl: PLAIN_LURE_URL,
				url: PLAIN_LURE_URL,
				text: "Welcome to our blog",
				hops: [navigationHop(0, PLAIN_LURE_URL, { status: 200, contentCaptured: true })],
				egress: "residential",
			}),
		});

		expect(calls.map(({ egress, device }) => ({ egress, device }))).toEqual([
			{ egress: undefined, device: undefined },
			{ egress: undefined, device: "macos" },
			{ egress: undefined, device: "iphone" },
		]);
		expect(submission?.status).toBe("invalid");
	});
});
