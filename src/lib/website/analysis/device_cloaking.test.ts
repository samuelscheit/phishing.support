import { describe, expect, test } from "bun:test";
import sharp from "sharp";

import type { AnalysisClient } from "../../analysis/run";
import { AbuseRepository } from "../../abuse/repository";
import { IPHONE_USER_AGENT } from "../../browser/page";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { websiteSubmissionDedupeKey } from "../../submissions/website";
import { analyzeWebsite } from "./ai";
import { buildWebsiteReportEvidence } from "./classification";
import { scriptedSiteVisit, type ScriptedPage, type ScriptedVisit } from "../../site_visit/test_helpers";
import type { SiteVisitOptions, SiteWalk } from "../archive/types";
import type { WebsiteNavigationHop } from "../types";

useTemporaryDatabase();

/**
 * Issue #7: a kit that cloaks by device shows a desktop browser a harmless
 * page, or sends it off to a legitimate site, and serves its phishing page
 * only to phones.
 */
const PAGE = "https://secure-parcel-update.top/track";
const ELSEWHERE = "https://www.dhl.com/";
const KIT_TEXT = "DHL Express\nYour parcel is on hold\nSign in to release it\nEmail\nPassword\nContinue";
const KIT_HTML = `<html><head><title>DHL Express</title></head><body><h1>Your parcel is on hold</h1><p>Sign in to release it</p><form><input type="email" id="email" placeholder="Email"><input type="password" id="password" placeholder="Password"><button>Continue</button></form></body></html>`;
const DECOY_TEXT = "Welcome to our blog\nRecipes for every season";
const DECOY_HTML = "<html><head><title>Seasonal recipes</title></head><body><h1>Welcome to our blog</h1><p>Recipes for every season</p></body></html>";
const LEGIT_TEXT = "DHL - Global Logistics\nTrack a shipment";
const LEGIT_HTML = "<html><head><title>DHL - Global Logistics</title></head><body><h1>DHL - Global Logistics</h1><p>Track a shipment</p></body></html>";

const PNG = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#ffffff" } }).png().toBuffer();

const MAC_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15";
const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36";
const IPAD_SAFARI = "Mozilla/5.0 (iPad; CPU OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";

type Shown = "kit" | "decoy" | "offsite";

/** A page as the capture records it, after the hops that led to it. */
function page(shown: Shown, options: SiteVisitOptions, walk: ScriptedVisit = {}): ScriptedPage {
	const host = new URL(options.url).hostname;
	const offsite = shown === "offsite";
	const url = offsite ? ELSEWHERE : options.url;
	const text = shown === "kit" ? KIT_TEXT : offsite ? LEGIT_TEXT : DECOY_TEXT;
	const html = shown === "kit" ? KIT_HTML : offsite ? LEGIT_HTML : DECOY_HTML;
	const navigationHops: WebsiteNavigationHop[] = offsite
		? [
			{ index: 0, url: options.url, hostname: host, status: 302, redirectTo: ELSEWHERE, contentCaptured: false },
			{ index: 1, url: ELSEWHERE, hostname: "www.dhl.com", status: 200, contentType: "text/html", contentCaptured: true },
		]
		: [{ index: 0, url: options.url, hostname: host, status: 200, contentType: "text/html", contentCaptured: true }];
	return {
		requestedUrl: options.url,
		url,
		hostname: new URL(url).hostname,
		navigationHops,
		archivedAt: new Date("2026-11-20T09:00:00Z"),
		route: "Tor exit",
		screenshotPng: PNG,
		mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${url}\r\n\r\n${html}`, "utf8"),
		html: Buffer.from(html, "utf8"),
		text: Buffer.from(text, "utf8"),
		userAgent: options.device === "iphone"
			? IPHONE_USER_AGENT
			: options.device === "macos"
				? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
				: options.visitor?.override.userAgent ?? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/141.0.0.0 Safari/537.36",
		...(options.device && options.device !== "desktop" ? { device: options.device } : {}),
		walk,
	};
}

/** A page reached from the submitted link through `hops`, the last of which is shown. */
function redirected(options: SiteVisitOptions, hops: Array<{ url: string; status: number }>, text: string, html: string): ScriptedPage {
	const shown = page("decoy", options);
	const all = [{ url: options.url, status: 302 }, ...hops];
	const url = all.at(-1)!.url;
	return {
		...shown,
		url,
		hostname: new URL(url).hostname,
		navigationHops: all.map((hop, index) => ({
			index,
			url: hop.url,
			hostname: new URL(hop.url).hostname,
			status: hop.status,
			...(all[index + 1] ? { redirectTo: all[index + 1]!.url } : { contentType: "text/html" }),
			contentCaptured: !all[index + 1],
		})),
		mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${url}\r\n\r\n${html}`, "utf8"),
		html: Buffer.from(html, "utf8"),
		text: Buffer.from(text, "utf8"),
	};
}

type Answer = Record<string, unknown>;
const NOTHING: Answer = { finding: "insufficient_evidence", phishingBasis: "none", evidenceQuote: "", collectionFieldRefs: [], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false };
const BENIGN: Answer = { ...NOTHING, finding: "benign" };
const PHISHING: Answer = { ...NOTHING, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to release it", collectionFieldRefs: ["f1", "f2"] };

/** Answers each page by what it shows: the kit, the decoy on the kit's own host, or the legitimate site. */
function model(answers: Record<Shown, Answer>, prompts: string[]): AnalysisClient {
	let call = 0;
	return {
		responses: {
			create: async (options: { input: unknown; text?: unknown }) => {
				const prompt = JSON.stringify(options.input);
				prompts.push(prompt);
				const answer = prompt.includes("Sign in to release it") ? answers.kit : prompt.includes("Global Logistics") ? answers.offsite : answers.decoy;
				const text = options.text ? JSON.stringify(answer) : "The page asks for the visitor's email and password to release a parcel.";
				call++;
				return (async function* () {
					yield { type: "response.completed", response: { id: `response-${call}`, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { total_tokens: 10 } } };
				})();
			},
		},
	} as unknown as AnalysisClient;
}

type Scenario = {
	/** What a desktop (or non-Windows reporter) and an iPhone are shown. */
	desktop: Shown;
	/** Optional override for what a Windows desktop (`device: "desktop"` or default) is shown when different from `desktop`. */
	windows?: Shown;
	/** Optional override for what a macOS desktop (`device: "macos"` or macOS reporter) is shown when different from `desktop`. */
	macos?: Shown;
	iphone: Shown;
	answers?: Partial<Record<Shown, Answer>>;
	reporterUserAgent?: string;
	/** Submission source (defaults to `PAGE`); pass `email:<id>` to test email-linked submissions. */
	source?: string;
	/** The first walk's script: its agent's report or failure. */
	desktopWalk?: ScriptedVisit;
	/** The macOS browser fails to open the page. */
	macosFails?: boolean;
	/** The iPhone's browser fails to open the page. */
	iphoneFails?: boolean;
	/** What each browser is shown, instead of the scenario's kinds of page. */
	pageFor?: (options: SiteVisitOptions) => ScriptedPage;
};

let nextId = 389_000_000_000_000_000n;

async function analyze(scenario: Scenario) {
	const id = nextId++;
	const calls: SiteVisitOptions[] = [];
	const walks: SiteWalk[] = [];
	const prompts: string[] = [];
	const classifyPrompts: string[] = [];
	const client = model({ kit: PHISHING, decoy: NOTHING, offsite: BENIGN, ...scenario.answers }, prompts);
	const analysisClient = {
		responses: {
			create: async (options: { input: unknown; text?: unknown }) => {
				if (options.text) classifyPrompts.push(JSON.stringify(options.input));
				return client.responses.create(options as never);
			},
		},
	} as unknown as AnalysisClient;
	await SubmissionsEntity.create({ id, kind: "website", data: { kind: "website", website: { url: PAGE } }, dedupeKey: websiteSubmissionDedupeKey(`${PAGE}#${id}`), status: "running", source: scenario.source ?? PAGE });
	await analyzeWebsite({ submissionId: id, url: PAGE, ...(scenario.reporterUserAgent ? { reporterHeaders: { "user-agent": scenario.reporterUserAgent } } : {}) }, {
		getInfo: async () => ({ ip_rdaps: [] }),
		analysisClient,
		domainRegistration: async () => undefined,
		brandAffiliation: async () => undefined,
		timestampEvidence: async () => undefined,
		browserBackoffMs: [1],
		bareVisit: { fetch: (async () => new Response("ok")) as unknown as typeof fetch, assertPublicHost: async () => {} },
		visitSite: scriptedSiteVisit((options) => {
			if (scenario.pageFor) return scenario.pageFor(options);
			if (options.device === "iphone") {
				if (scenario.iphoneFails) throw new Error("The iPhone's browser lease was refused.");
				return page(scenario.iphone, options);
			}
			const isMac = options.device === "macos" || (!options.device && Boolean(options.visitor && /\bMacintosh\b/i.test(options.visitor.override.userAgent)));
			if (isMac) {
				if (options.device === "macos" && scenario.macosFails) throw new Error("The macOS browser lease was refused.");
				return page(scenario.macos ?? scenario.desktop, options, calls.length === 1 ? scenario.desktopWalk : undefined);
			}
			const isWindows = options.device === "desktop" || !options.visitor || /\bWindows\b/i.test(options.visitor.override.userAgent);
			if (isWindows && scenario.windows !== undefined) {
				return page(scenario.windows, options, calls.length === 1 ? scenario.desktopWalk : undefined);
			}
			return page(scenario.desktop, options, calls.length === 1 ? scenario.desktopWalk : undefined);
		}, { calls, walks }),
	});
	const submission = await SubmissionsEntity.get(id);
	const website = submission?.data.kind === "website" ? submission.data.website : undefined;
	const hops = website?.routes?.[0]?.hops?.map(({ index, url, status, redirectTo, revisit, contentCaptured }) => ({ index, url, status, redirectTo, revisit, contentCaptured }));
	return { calls, walks, prompts, classifyPrompts, submission, website, hops };
}

const devices = (calls: SiteVisitOptions[]) => calls.map(({ device }) => device);

describe("a site that serves its phishing page only to phones (device cloaking, issue #7)", () => {
	test("a desktop shown a harmless page on the kit's host falls back through macOS and iPhone, whose phishing page decides the case and its report", async () => {
		const { calls, prompts, submission, website, hops } = await analyze({ desktop: "decoy", iphone: "kit" });

		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(calls.map(({ url }) => url)).toEqual([PAGE, PAGE, PAGE]);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("iphone");
		expect(hops).toEqual([
			{ index: 0, url: PAGE, status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "macos", shown: PAGE }, contentCaptured: false },
			{ index: 1, url: PAGE, status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "iphone", shown: PAGE }, contentCaptured: false },
			{ index: 2, url: PAGE, status: 200, redirectTo: undefined, revisit: undefined, contentCaptured: true },
		]);
		expect(website?.routes?.[0]?.analyzedHopIndex).toBe(2);

		// The classifier is told how the iPhone reached the page.
		const iphonePrompt = prompts.find((prompt) => prompt.includes("Sign in to release it"))!;
		expect(iphonePrompt).toContain(`it was opened again as Safari on an iPhone (iOS 18.6.2)`);
		expect(iphonePrompt).toContain("a desktop browser opening it was shown nothing reportable");
		// Device cloaking is no hand-off: the phone was not sent there by the page.
		expect(iphonePrompt).toContain("The page was opened as Safari on an iPhone (iOS 18.6.2); everything below is what that phone was shown.");
		expect(iphonePrompt).not.toContain("turned desktop visitors away to a phone");

		// The report rests on the phone's capture and says why a desktop reviewer sees nothing.
		const report = await AbuseRepository.getReportForSubmission(submission!.id);
		expect(report?.allegationCategory).toBe("phishing");
		expect(report?.description).toContain(`The site serves this page only to phones (device cloaking): a desktop browser opening ${PAGE} was shown ${PAGE}, nothing reportable, so it was captured as Safari on an iPhone (iOS 18.6.2); open it with that device's User-Agent to see what we saw.`);
		expect(report?.description).not.toContain("turns desktop visitors away");
		expect(report?.description).not.toContain("browser of the person who reported it");
		const evidence = (await AbuseRepository.getReportInput(report!.id))!.evidenceArtifacts.map(({ name }) => name);
		expect(evidence[0]).toBe("website-step3.png");
	});

	test("a macOS-only cloaked site (production case 392843986957508554) sending Windows offsite is caught on the macOS revisit without an iPhone walk", async () => {
		const { calls, prompts, submission, website, hops } = await analyze({ desktop: "offsite", macos: "kit", iphone: "offsite" });

		expect(calls.map(({ url, device, visitor }) => ({ url, device, hasVisitor: Boolean(visitor) }))).toEqual([
			{ url: PAGE, device: undefined, hasVisitor: false },
			{ url: PAGE, device: "macos", hasVisitor: false },
		]);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("macos");
		expect(hops).toEqual([
			{ index: 0, url: PAGE, status: 302, redirectTo: ELSEWHERE, revisit: undefined, contentCaptured: false },
			{ index: 1, url: ELSEWHERE, status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "macos", shown: ELSEWHERE }, contentCaptured: false },
			{ index: 2, url: PAGE, status: 200, redirectTo: undefined, revisit: undefined, contentCaptured: true },
		]);
		const macPrompt = prompts.find((prompt) => prompt.includes("Sign in to release it"))!;
		expect(macPrompt).toContain("The page was opened as Google Chrome on macOS");
		expect(macPrompt).not.toContain("turned desktop visitors away to a phone");
		expect(macPrompt).toContain("serve their page only to macOS desktops");

		const report = await AbuseRepository.getReportForSubmission(submission!.id);
		expect(report?.description).toContain(`The site serves this page only to macOS desktops (device cloaking): a browser opening ${PAGE} was shown ${ELSEWHERE}, nothing reportable, so it was captured as Google Chrome on macOS; open it with that device's User-Agent to see what we saw.`);
		expect(report?.description).not.toContain("dhl.com/ is reported");
	});

	test("a page that says it only works on a Mac (asksForMac) revisits as macOS Chrome and skips iPhone", async () => {
		const { calls, submission, website, hops } = await analyze({
			desktop: "decoy",
			macos: "kit",
			iphone: "decoy",
			desktopWalk: { agent: { report: { asksForPhone: false, asksForMac: true, blockedByChallenge: false, stoppedReason: "MacMorrow is made for Mac." } } },
		});
		expect(devices(calls)).toEqual([undefined, "macos"]);
		expect(hops?.[0]?.revisit).toEqual({ reason: "macos", device: "macos" });
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("macos");
		const report = await AbuseRepository.getReportForSubmission(submission!.id);
		expect(report?.description).toContain("The page turns non-macOS visitors away to a Mac; it was captured as Google Chrome on macOS.");
	});

	test("a desktop sent off to the legitimate brand's site and a phone shown the kit: all chains are kept, the phone's page is reported", async () => {
		const { calls, submission, website, hops } = await analyze({ desktop: "offsite", iphone: "kit" });

		// The revisits open the reported link, not the legitimate site the desktop landed on.
		expect(calls.map(({ url, device }) => ({ url, device }))).toEqual([
			{ url: PAGE, device: undefined },
			{ url: PAGE, device: "macos" },
			{ url: PAGE, device: "iphone" },
		]);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("iphone");
		// Windows redirect -> macOS redirect -> iPhone kit.
		expect(hops).toEqual([
			{ index: 0, url: PAGE, status: 302, redirectTo: ELSEWHERE, revisit: undefined, contentCaptured: false },
			{ index: 1, url: ELSEWHERE, status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "macos", shown: ELSEWHERE }, contentCaptured: false },
			{ index: 2, url: PAGE, status: 302, redirectTo: ELSEWHERE, revisit: undefined, contentCaptured: false },
			{ index: 3, url: ELSEWHERE, status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "iphone", shown: ELSEWHERE }, contentCaptured: false },
			{ index: 4, url: PAGE, status: 200, redirectTo: undefined, revisit: undefined, contentCaptured: true },
		]);
		const assessments = website?.routes?.[0]?.siteAssessments;
		expect(assessments?.map(({ finding }) => finding)).toEqual(["phishing", "benign", "phishing", "benign", "phishing"]);

		const report = await AbuseRepository.getReportForSubmission(submission!.id);
		expect(report?.description).toContain(`a desktop browser opening ${PAGE} was shown ${ELSEWHERE}, nothing reportable`);
		// The legitimate site is not reported.
		expect(report?.description).not.toContain("dhl.com/ is reported");
	});

	test("every profile shown the same harmless page leaves the case unreported, after macOS and iPhone walks", async () => {
		const { calls, submission, website, hops } = await analyze({ desktop: "decoy", iphone: "decoy" });

		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("invalid");
		expect(website?.device).toBe("iphone");
		expect(hops?.[0]?.revisit).toEqual({ reason: "device_cloaked", device: "macos", shown: PAGE });
		expect(hops?.[1]?.revisit).toEqual({ reason: "device_cloaked", device: "iphone", shown: PAGE });
		expect(await AbuseRepository.getReportForSubmission(submission!.id)).toBeUndefined();
	});

	test("every profile sent off to the legitimate site: macOS and iPhone walks, nothing reported", async () => {
		const { calls, submission } = await analyze({ desktop: "offsite", iphone: "offsite" });
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("invalid");
	});

	test("a desktop already shown the phishing page is reported as captured, without a phone walk", async () => {
		const { calls, submission, website, hops } = await analyze({ desktop: "kit", iphone: "decoy" });
		expect(devices(calls)).toEqual([undefined]);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBeUndefined();
		expect(hops?.some(({ revisit }) => revisit)).toBe(false);
	});

	test("a macOS reporter's browser is walked first, then Windows Chrome and iPhone; explicit device revisits drop the reporter's browser", async () => {
		const { calls, submission } = await analyze({ desktop: "decoy", iphone: "kit", reporterUserAgent: MAC_SAFARI });
		expect(calls.map(({ device, visitor }) => ({ device, screen: visitor?.screen }))).toEqual([
			{ device: undefined, screen: "desktop" },
			{ device: "desktop", screen: undefined },
			{ device: "iphone", screen: undefined },
		]);
		expect(submission?.status).toBe("reported");
		const report = await AbuseRepository.getReportForSubmission(submission!.id);
		// The capture is the phone's: the reporter's User-Agent is not what a reviewer must present.
		expect(report?.description).not.toContain(MAC_SAFARI);
	});

	test("a Windows-only cloaked site reported from macOS is caught on the Windows revisit without an extra iPhone walk", async () => {
		const { calls, submission, hops } = await analyze({ desktop: "decoy", windows: "kit", iphone: "decoy", reporterUserAgent: MAC_SAFARI });
		expect(calls.map(({ device, visitor }) => ({ device, hasVisitor: Boolean(visitor) }))).toEqual([
			{ device: undefined, hasVisitor: true },
			{ device: "desktop", hasVisitor: false },
		]);
		expect(submission?.status).toBe("reported");
		expect(hops).toEqual([
			{ index: 0, url: PAGE, status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "desktop", shown: PAGE }, contentCaptured: false },
			{ index: 1, url: PAGE, status: 200, redirectTo: undefined, revisit: undefined, contentCaptured: true },
		]);
		const report = await AbuseRepository.getReportForSubmission(submission!.id);
		expect(report?.description).toContain("The site serves this page only to Windows desktops (device cloaking)");
		expect(report?.description).not.toContain(MAC_SAFARI);
	});

	test("a page that says it only works on desktop computers (asksForDesktop) revisits as Windows Chrome and skips iPhone", async () => {
		const { calls, submission, hops } = await analyze({
			desktop: "decoy",
			windows: "decoy",
			iphone: "kit",
			reporterUserAgent: MAC_SAFARI,
			desktopWalk: { agent: { report: { asksForPhone: false, asksForDesktop: true, blockedByChallenge: false, stoppedReason: "Not supported — Only on desktop computers." } } },
		});
		expect(devices(calls)).toEqual([undefined, "desktop"]);
		expect(hops?.[0]?.revisit).toEqual({ reason: "desktop", device: "desktop" });
		expect(submission?.status).toBe("invalid");
	});

	test("a reporter on an iPhone falls back to Windows Chrome once when Windows shows the kit (never repeating iPhone)", async () => {
		const { calls, submission } = await analyze({ desktop: "decoy", windows: "kit", iphone: "decoy", reporterUserAgent: IPHONE_USER_AGENT });
		expect(devices(calls)).toEqual([undefined, "desktop"]);
		expect(calls[0]!.visitor?.override.userAgent).toBe(IPHONE_USER_AGENT);
		expect(calls[1]!.visitor).toBeUndefined();
		expect(submission?.status).toBe("reported");
	});

	test("a reporter on an iPhone falls back to Windows Chrome and then macOS Chrome (never repeating iPhone)", async () => {
		const { calls, submission, website } = await analyze({ desktop: "decoy", windows: "decoy", macos: "kit", iphone: "decoy", reporterUserAgent: IPHONE_USER_AGENT });
		expect(devices(calls)).toEqual([undefined, "desktop", "macos"]);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("macos");
	});

	test("a mobile reporter hitting asksForDesktop on a macOS-only site tries Windows then macOS without repeating iPhone", async () => {
		const { calls, submission } = await analyze({
			desktop: "decoy",
			windows: "decoy",
			macos: "kit",
			iphone: "decoy",
			reporterUserAgent: ANDROID_CHROME,
			desktopWalk: { agent: { report: { asksForPhone: false, asksForDesktop: true, blockedByChallenge: false, stoppedReason: "Only on desktop computers." } } },
		});
		expect(devices(calls)).toEqual([undefined, "desktop", "macos"]);
		expect(submission?.status).toBe("reported");
	});

	for (const [reporter, userAgent] of [["an Android phone", ANDROID_CHROME], ["an iPad", IPAD_SAFARI]] as const) {
		test(`a reporter on ${reporter} falls back to Windows Chrome, macOS Chrome, and then iPhone when benign`, async () => {
			const { calls, submission } = await analyze({ desktop: "decoy", windows: "decoy", macos: "decoy", iphone: "decoy", reporterUserAgent: userAgent });
			expect(devices(calls)).toEqual([undefined, "desktop", "macos", "iphone"]);
			expect(calls[0]!.visitor?.override.userAgent).toBe(userAgent);
			expect(submission?.status).toBe("invalid");
		});
	}

	test("an email-linked website submission ignores the uploader's macOS browser headers and starts as Windows Chrome", async () => {
		const { calls, submission } = await analyze({
			desktop: "decoy",
			windows: "kit",
			iphone: "decoy",
			reporterUserAgent: MAC_SAFARI,
			source: "email:391116378821627953",
		});
		expect(calls.map(({ device, visitor }) => ({ device, hasVisitor: Boolean(visitor) }))).toEqual([
			{ device: undefined, hasVisitor: false },
		]);
		expect(submission?.status).toBe("reported");
	});

	test("a page that tells desktops to use a phone keeps its own hand-off: one iPhone walk, worded as a hand-off", async () => {
		const { calls, submission, hops } = await analyze({ desktop: "decoy", iphone: "kit", answers: { decoy: { ...NOTHING, mobileHandoff: true } } });
		expect(devices(calls)).toEqual([undefined, "iphone"]);
		expect(hops?.[0]?.revisit).toEqual({ reason: "phone", device: "iphone" });
		const report = await AbuseRepository.getReportForSubmission(submission!.id);
		expect(report?.description).toContain("The page turns desktop visitors away to a phone; it was captured as Safari on an iPhone (iOS 18.6.2).");
		expect(report?.description).not.toContain("device cloaking");
	});

	test("a hand-off whose phone is shown nothing reportable is not walked a third time", async () => {
		const { calls, submission } = await analyze({ desktop: "decoy", iphone: "decoy", answers: { decoy: { ...NOTHING, mobileHandoff: true } } });
		expect(devices(calls)).toEqual([undefined, "iphone"]);
		expect(submission?.status).toBe("invalid");
	});

	test("a desktop walk that did not finish the site's flow is inconclusive, not a reason to walk as a phone", async () => {
		const { calls, submission } = await analyze({ desktop: "decoy", iphone: "kit", desktopWalk: { agent: { outcome: "failed", failure: "The browser stopped responding." } } });
		expect(devices(calls)).toEqual([undefined]);
		expect(submission?.status).not.toBe("reported");
		expect(submission?.info).toContain("Inconclusive");
	});

	test("a site that shows a macOS reporter its clone and sends Windows and iPhone to the brand's own site keeps the clone and says it cloaks (production case 393547719228002371)", async () => {
		const CLONE = "https://tryalcove.net/";
		const BRAND = "https://tryalcove.com/";
		const { calls, prompts, submission, website, hops } = await analyze({
			desktop: "decoy",
			iphone: "decoy",
			reporterUserAgent: MAC_SAFARI,
			answers: { decoy: BENIGN },
			pageFor: (options) => {
				const mac = !options.device && /\bMacintosh\b/.test(options.visitor?.override.userAgent ?? "");
				return mac
					? redirected(options, [{ url: CLONE, status: 200 }], DECOY_TEXT, DECOY_HTML)
					: redirected(options, [{ url: CLONE, status: 302 }, { url: BRAND, status: 200 }], LEGIT_TEXT, LEGIT_HTML);
			},
		});

		expect(devices(calls)).toEqual([undefined, "desktop", "iphone"]);
		expect(calls.map(({ url }) => url)).toEqual([PAGE, PAGE, PAGE]);
		// The clone, not the brand's site the other walks were sent to, is the case's page.
		expect(website?.archiveUrl).toBe(CLONE);
		expect(website?.device).toBeUndefined();
		expect(website?.routes?.[0]?.analyzedHopIndex).toBe(1);
		// Every walk's chain is kept.
		expect(hops).toEqual([
			{ index: 0, url: PAGE, status: 302, redirectTo: CLONE, revisit: undefined, contentCaptured: false },
			{ index: 1, url: CLONE, status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "desktop", shown: CLONE }, contentCaptured: false },
			{ index: 2, url: PAGE, status: 302, redirectTo: CLONE, revisit: undefined, contentCaptured: false },
			{ index: 3, url: CLONE, status: 302, redirectTo: BRAND, revisit: undefined, contentCaptured: false },
			{ index: 4, url: BRAND, status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "iphone", shown: BRAND }, contentCaptured: false },
			{ index: 5, url: PAGE, status: 302, redirectTo: CLONE, revisit: undefined, contentCaptured: false },
			{ index: 6, url: CLONE, status: 302, redirectTo: BRAND, revisit: undefined, contentCaptured: false },
			{ index: 7, url: BRAND, status: 200, redirectTo: undefined, revisit: undefined, contentCaptured: true },
		]);
		// The reporter's Mac, as the browser presented it.
		const detail = `tryalcove.net showed the browser with User-Agent "${calls[0]!.visitor!.override.userAgent}" its page ${CLONE} but sent Google Chrome on Windows and Safari on an iPhone (iOS 18.6.2) to ${BRAND} (OS/device cloaking), and that page shows nothing reportable by itself`;
		expect(website?.cloaking).toEqual({ outcome: "unresolved", detail });
		expect(submission?.status).toBe("failed");
		expect(submission?.info).toBe(`Cloaking suspected: ${detail}. No verdict or report was made; retry to visit the site again.`);
		expect(await AbuseRepository.getReportForSubmission(submission!.id)).toBeUndefined();
		// The written analysis is told the site cloaks.
		expect(prompts.at(-1)).toContain("Cloaking suspected: tryalcove.net showed");
	});

	test("a later walk that finds the kit decides the case even though an earlier one was sent elsewhere", async () => {
		const { calls, submission, website } = await analyze({ desktop: "decoy", macos: "offsite", iphone: "kit" });
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("iphone");
		expect(website?.cloaking).toBeUndefined();
	});

	test("a walk shown the site's page is kept when only the last walk is sent elsewhere, and the case names that device alone", async () => {
		const { calls, submission, website } = await analyze({ desktop: "decoy", iphone: "offsite" });
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(website?.archiveUrl).toBe(PAGE);
		expect(submission?.status).toBe("failed");
		expect(submission?.info).toContain(`secure-parcel-update.top showed Google Chrome on Windows its page ${PAGE} but sent Safari on an iPhone (iOS 18.6.2) to ${ELSEWHERE} (OS/device cloaking)`);
	});

	test("a walk sent to a page the site's own link shows is not cloaking: walks shown pages of another site leave the case invalid", async () => {
		const { submission, website } = await analyze({ desktop: "offsite", macos: "decoy", iphone: "decoy" });
		// The first walk's page is dhl.com: later walks shown the link's own page were not turned away from it.
		expect(submission?.status).toBe("invalid");
		expect(website?.cloaking).toBeUndefined();
	});

	test("a macOS walk that fails to open still tries iPhone", async () => {
		const { calls, submission } = await analyze({ desktop: "decoy", macos: "decoy", iphone: "kit", macosFails: true });
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("reported");
	});

	test("macOS and iPhone walks that both fail to open leave the desktop's result", async () => {
		const { calls, submission, website, hops } = await analyze({ desktop: "decoy", iphone: "kit", macosFails: true, iphoneFails: true });
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("invalid");
		expect(website?.device).toBeUndefined();
		expect(hops).toEqual([{ index: 0, url: PAGE, status: 200, redirectTo: undefined, revisit: undefined, contentCaptured: true }]);
	});

	test("identical benign landing snapshots across desktop, macOS, and iPhone run the agent once and classify once", async () => {
		const { calls, walks, classifyPrompts, submission } = await analyze({ desktop: "decoy", iphone: "decoy", answers: { decoy: BENIGN } });
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		// Only the initial desktop profile ran the interactive agent; unchanged macOS/iPhone revisits skipped walking and re-classifying.
		expect(walks).toHaveLength(1);
		expect(classifyPrompts).toHaveLength(1);
		expect(submission?.status).toBe("invalid");
	});

	for (const status of [404, 410] as const) {
		test(`a plain HTTP ${status} landing page on the submitted site skips macOS and iPhone fallback walks`, async () => {
			const notFoundHtml = `<html><head><title>${status} Not Found</title></head><body><h1>${status} Not Found</h1><p>The requested URL was not found on this server.</p></body></html>`;
			const { calls, walks, classifyPrompts, submission } = await analyze({
				desktop: "decoy",
				iphone: "kit",
				pageFor: (options) => ({
					...page("decoy", options),
					navigationHops: [{ index: 0, url: options.url, hostname: new URL(options.url).hostname, status, contentType: "text/html", contentCaptured: true }],
					mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${options.url}\r\n\r\n${notFoundHtml}`, "utf8"),
					html: Buffer.from(notFoundHtml, "utf8"),
					text: Buffer.from(`${status} Not Found\nThe requested URL was not found on this server.`, "utf8"),
				}),
			});
			expect(devices(calls)).toEqual([undefined]);
			expect(walks).toHaveLength(1);
			expect(classifyPrompts).toHaveLength(1);
			expect(submission?.status).toBe("invalid");
		});
	}

	test("a non-HTML 403 JSON response on an iPhone revisit (a.buvotz.com) does not emit a bogus rejectedClaim or overwrite the desktop's 200 HTML verdict", async () => {
		const jsonBody = '{"error":"Forbidden"}';
		const { calls, submission, website } = await analyze({
			desktop: "decoy",
			iphone: "decoy",
			answers: { decoy: BENIGN },
			pageFor: (options) => {
				if (options.device === "iphone") {
					return {
						...page("decoy", options),
						navigationHops: [{ index: 0, url: options.url, hostname: new URL(options.url).hostname, status: 403, contentType: "application/json", contentCaptured: true }],
						mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${options.url}\r\n\r\n${jsonBody}`, "utf8"),
						html: Buffer.from(`<html><body><pre>${jsonBody}</pre></body></html>`, "utf8"),
						text: Buffer.from(jsonBody, "utf8"),
					};
				}
				return page("decoy", options);
			},
		});
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("invalid");
		expect(submission?.info).not.toContain("was not corroborated");
		expect(website?.archiveUrl).toBe(PAGE);
		expect(website?.device).not.toBe("iphone");
		const assessments = website?.routes?.[0]?.siteAssessments ?? [];
		expect(assessments.every((entry) => entry.rejectedClaim === undefined)).toBe(true);
		expect(assessments.every((entry) => entry.finding === "benign")).toBe(true);
	});

	test("identical insufficient_evidence landing page with a button still runs the agent on iPhone and catches phishing behind the click", async () => {
		const gateHtml = '<html><body><h1>Continue to document</h1><button id="go">Continue</button></body></html>';
		const gateText = "Continue to document\nContinue";
		const { calls, walks, submission, website } = await analyze({
			desktop: "decoy",
			iphone: "kit",
			pageFor: (options) => {
				const base = {
					...page("decoy", options),
					mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${options.url}\r\n\r\n${gateHtml}`, "utf8"),
					html: Buffer.from(gateHtml, "utf8"),
					text: Buffer.from(gateText, "utf8"),
				};
				// Desktop and macOS click "Continue" and land on nothing reportable; iPhone click reaches the phishing kit.
				if (options.device === "iphone") {
					return { ...base, walk: { steps: [page("kit", { ...options, url: `${PAGE}/signin` })] } };
				}
				return base;
			},
		});
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(walks).toHaveLength(3);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("iphone");
	});

	test("a benign landing page with visually different screenshots across profiles classifies both screenshots", async () => {
		const altPng = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#ff0000" } }).png().toBuffer();
		const { classifyPrompts } = await analyze({
			desktop: "decoy",
			iphone: "decoy",
			answers: { decoy: BENIGN },
			pageFor: (options) => ({
				...page("decoy", options),
				screenshotPng: options.device === "iphone" ? altPng : PNG,
			}),
		});
		// Desktop + macOS shared `PNG` (1 classification), iPhone had distinct `altPng` (classified separately).
		expect(classifyPrompts).toHaveLength(2);
	});

	test("a benign landing page where desktop took interactive steps still runs the agent on macOS and iPhone", async () => {
		const { walks } = await analyze({
			desktop: "decoy",
			iphone: "decoy",
			answers: { decoy: BENIGN },
			desktopWalk: {
				agent: {
					actions: [{ id: "1.1", kind: "click", text: 'clicked button "Continue"', actor: "agent", selector: 'button "Continue"', page: PAGE, at: "2026-11-20T09:00:01.000Z" }],
				},
			},
		});
		expect(walks).toHaveLength(3);
	});

	test("an intermediate macOS 404 does NOT stop the iPhone fallback and catches iPhone phishing", async () => {
		const notFoundHtml = "<html><head><title>404 Not Found</title></head><body><h1>404 Not Found</h1></body></html>";
		const { calls, submission, website } = await analyze({
			desktop: "decoy",
			iphone: "kit",
			answers: { decoy: BENIGN },
			pageFor: (options) => {
				if (options.device === "macos") {
					return {
						...page("decoy", options),
						navigationHops: [{ index: 0, url: options.url, hostname: new URL(options.url).hostname, status: 404, contentType: "text/html", contentCaptured: true }],
						mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${options.url}\r\n\r\n${notFoundHtml}`, "utf8"),
						html: Buffer.from(notFoundHtml, "utf8"),
						text: Buffer.from("404 Not Found", "utf8"),
					};
				}
				return page(options.device === "iphone" ? "kit" : "decoy", options);
			},
		});
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("iphone");
	});

	test("an intermediate macOS 404 followed by a failing iPhone preserves the desktop 200 HTML capture and verdict", async () => {
		const notFoundHtml = "<html><head><title>404 Not Found</title></head><body><h1>404 Not Found</h1></body></html>";
		const { calls, submission, website } = await analyze({
			desktop: "decoy",
			iphone: "decoy",
			answers: { decoy: BENIGN },
			pageFor: (options) => {
				if (options.device === "iphone") throw new Error("iPhone browser unavailable");
				if (options.device === "macos") {
					return {
						...page("decoy", options),
						navigationHops: [{ index: 0, url: options.url, hostname: new URL(options.url).hostname, status: 404, contentType: "text/html", contentCaptured: true }],
						mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${options.url}\r\n\r\n${notFoundHtml}`, "utf8"),
						html: Buffer.from(notFoundHtml, "utf8"),
						text: Buffer.from("404 Not Found", "utf8"),
					};
				}
				return page("decoy", options);
			},
		});
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("invalid");
		expect(website?.device).toBeUndefined();
		expect(website?.routes?.[0]?.analyzedHopIndex).toBe(0);
		expect(website?.routes?.[0]?.siteAssessments?.every((entry) => entry.finding === "benign")).toBe(true);
	});

	test("an initial HTTP 404 page with an actionable button still runs macOS and iPhone fallback walks", async () => {
		const actionable404Html = '<html><head><title>404 Not Found</title></head><body><h1>404 Not Found</h1><button>Continue</button></body></html>';
		const { calls, submission, website } = await analyze({
			desktop: "decoy",
			iphone: "kit",
			pageFor: (options) => {
				if (options.device === "iphone") return page("kit", options);
				return {
					...page("decoy", options),
					navigationHops: [{ index: 0, url: options.url, hostname: new URL(options.url).hostname, status: 404, contentType: "text/html", contentCaptured: true }],
					mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${options.url}\r\n\r\n${actionable404Html}`, "utf8"),
					html: Buffer.from(actionable404Html, "utf8"),
					text: Buffer.from("404 Not Found\nContinue", "utf8"),
				};
			},
		});
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("reported");
		expect(website?.device).toBe("iphone");
	});

	test("explicit phone and macOS handoffs protect an earlier 200 HTML verdict from a non-HTML 403 JSON revisit", async () => {
		const jsonBody = '{"error":"Forbidden"}';
		const { submission, website } = await analyze({
			desktop: "decoy",
			iphone: "decoy",
			answers: { decoy: { ...BENIGN, mobileHandoff: true } },
			pageFor: (options) => {
				if (options.device === "iphone") {
					return {
						...page("decoy", options),
						navigationHops: [{ index: 0, url: options.url, hostname: new URL(options.url).hostname, status: 403, contentType: "application/json", contentCaptured: true }],
						mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${options.url}\r\n\r\n${jsonBody}`, "utf8"),
						html: Buffer.from(`<html><body><pre>${jsonBody}</pre></body></html>`, "utf8"),
						text: Buffer.from(jsonBody, "utf8"),
					};
				}
				return page("decoy", options);
			},
		});
		expect(submission?.status).toBe("invalid");
		expect(submission?.info).not.toContain("was not corroborated");
		expect(website?.device).toBeUndefined();
		expect(website?.routes?.[0]?.analyzedHopIndex).toBe(0);
		expect(website?.routes?.[0]?.siteAssessments?.every((entry) => entry.finding === "benign")).toBe(true);
	});

	test("a non-HTML 200 application/json revisit does not overwrite an earlier 200 text/html benign capture or verdict", async () => {
		const jsonBody = '{"ok":true,"status":"redirect"}';
		const { calls, submission, website } = await analyze({
			desktop: "decoy",
			iphone: "decoy",
			answers: { decoy: BENIGN },
			pageFor: (options) => {
				if (options.device === "iphone") {
					return {
						...page("decoy", options),
						navigationHops: [{ index: 0, url: options.url, hostname: new URL(options.url).hostname, status: 200, contentType: "application/json", contentCaptured: true }],
						mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${options.url}\r\n\r\n${jsonBody}`, "utf8"),
						html: Buffer.from(`<html><body><pre>${jsonBody}</pre></body></html>`, "utf8"),
						text: Buffer.from(jsonBody, "utf8"),
					};
				}
				return page("decoy", options);
			},
		});
		expect(devices(calls)).toEqual([undefined, "macos", "iphone"]);
		expect(submission?.status).toBe("invalid");
		expect(website?.device).not.toBe("iphone");
		expect(website?.routes?.[0]?.siteAssessments?.every((entry) => entry.finding === "benign")).toBe(true);
		expect(website?.routes?.[0]?.siteAssessments?.every((entry) => entry.rejectedClaim === undefined)).toBe(true);
	});
});

describe("the report of a page captured as a phone", () => {
	const classification = { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to release it" } as const;
	const captured: WebsiteNavigationHop = { index: 1, url: PAGE, hostname: "secure-parcel-update.top", status: 200, contentCaptured: true };

	test("a phone the case presented from the start (a sampled browser) is named, not explained as a hand-off or cloaking", () => {
		const text = buildWebsiteReportEvidence(classification, { navigationHops: [{ ...captured, index: 0 }], device: "iphone" });
		expect(text).toContain("It was captured as Safari on an iPhone (iOS 18.6.2).");
		expect(text).not.toContain("turns desktop visitors away");
		expect(text).not.toContain("device cloaking");
	});

	test("the revisit's step names the page opened again, not the off-site page the desktop ended on", () => {
		const hops: WebsiteNavigationHop[] = [
			{ index: 0, url: ELSEWHERE, hostname: "www.dhl.com", status: 200, redirectTo: PAGE, revisit: { reason: "device_cloaked", device: "iphone", shown: ELSEWHERE }, contentCaptured: false },
			captured,
		];
		const text = buildWebsiteReportEvidence(classification, { navigationHops: hops, device: "iphone" });
		expect(text).toContain(`opening ${PAGE} again as Safari on an iPhone (iOS 18.6.2), since a desktop browser opening it was shown nothing reportable (its visit ended on ${ELSEWHERE})`);
		expect(text).not.toContain(`opening ${ELSEWHERE} again`);
	});
});
