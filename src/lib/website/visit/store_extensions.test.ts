import { describe, expect, test } from "bun:test";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";

import type { AnalysisClient } from "../../analysis/run";
import { AbuseRepository } from "../../abuse/repository";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { parseMalExtCsv, lookupMalExt } from "../../exfiltration/downloads/malext";
import { websiteSubmissionDedupeKey } from "../../submissions/website";
import { capturedDocumentContent } from "../archive/text";
import { analyzeWebsite } from "../analysis/ai";
import type { WebsiteAnalysisDependencies } from "../analysis/analysis_types";
import { scriptedSiteVisit, type ScriptedPage } from "../../site_visit/test_helpers";
import { inspectLinkedStoreExtensions } from "./store_extensions";

useTemporaryDatabase();

const MALICIOUS_EXT_ID = "hipkdjjjghdehndcaogbgfghkilnjcpm";
const SUSPICIOUS_EXT_ID = "mckdhkmfoljjhglpeohgdfkmcmgmjpei";
const POLICY_EXT_ID = "hbkabpokafbfdcfonbnbhmkdnfamgppj";
const CLEAN_EXT_ID = "bpohikihiogjgmebpnbgnloipjaddibe";

const SAMPLE_MALEXT = parseMalExtCsv([
	"extension_id,name,reason,source,insert_date_fmt,blocklist,store,version,sha256",
	`${MALICIOUS_EXT_ID},Roblox Cursors,Malware,Store Monitoring,2026-11-28,false,Google Chrome,1.0.12,9b34043da2322862441690191289f5423feac6836d9a7b8bee8df52021663a19`,
	`${SUSPICIOUS_EXT_ID},RoVision,Bundling Unwanted Software,Store Monitoring,2026-12-08,false,Google Chrome,2.1.9,7a4f39fbdebd739fee4482fc26f23db91658b6de1a2cc2690e489eab4f2d24b5`,
	`${POLICY_EXT_ID},Rosync Roblox Improved,Policy Violation,Store Monitoring,2026-08-08,false,Google Chrome,,ef779116a787989f763001a8607db1d83df0324611ac56adc06f791d748d25ef`,
].join("\n"));

const MANIFEST = await Bun.file(new URL("../../malware/fixtures/game_copier_manifest.json.txt", import.meta.url)).text();
const STEALER = await Bun.file(new URL("../../malware/fixtures/game_copier_background.js.txt", import.meta.url)).text();

async function buildCrx3(files: Record<string, string>): Promise<Buffer> {
	const writer = new ZipWriter(new Uint8ArrayWriter());
	for (const [name, content] of Object.entries(files)) {
		await writer.add(name, new Uint8ArrayReader(new TextEncoder().encode(content)));
	}
	const archive = Buffer.from(await writer.close());
	const header = Buffer.from("header");
	const prefix = Buffer.alloc(12);
	prefix.write("Cr24", 0, "latin1");
	prefix.writeUInt32LE(3, 4);
	prefix.writeUInt32LE(header.byteLength, 8);
	return Buffer.concat([prefix, header, archive]);
}

const STEALER_CRX = await buildCrx3({ "manifest.json": MANIFEST, "background.js": STEALER });
const mockLookupMalExt: typeof lookupMalExt = (params) => lookupMalExt({ ...params, loadIndex: async () => SAMPLE_MALEXT });

describe("inspectLinkedStoreExtensions", () => {
	test("fetches live CRX and inspects it for a Chrome Web Store URL, populating extensionId and MalExt verdict", async () => {
		const pageUrl = `https://chromewebstore.google.com/detail/roblox-cursors/${MALICIOUS_EXT_ID}`;
		const result = await inspectLinkedStoreExtensions({
			pageUrl,
			html: "<html><body><h1>Roblox Cursors</h1><button>Add to Chrome</button></body></html>",
			hasDirectDownload: false,
			dependencies: {
				lookupMalExt: mockLookupMalExt,
				downloadLookups: async (sha256, ctx) => [await mockLookupMalExt({ sha256, extensionId: ctx?.extensionId })],
				fetchStoreExtension: async (ref) => ({
					ref,
					url: `https://clients2.google.com/service/update2/crx?x=id%3D${ref.extensionId}`,
					finalUrl: `https://clients2.googleusercontent.com/crx/blobs/x/${ref.extensionId}.crx`,
					fileName: `${ref.extensionId}.crx`,
					contentType: "application/x-chrome-extension",
					bytes: STEALER_CRX,
				}),
			},
		});

		expect(result.offeredDownload?.storeUrl).toBe(`https://chromewebstore.google.com/detail/${MALICIOUS_EXT_ID}`);
		expect(result.offeredDownload?.inspection.format).toBe("browser_extension");
		expect(result.offeredDownload?.inspection.browserExtension?.extensionId).toBe(MALICIOUS_EXT_ID);
		expect(result.offeredDownload?.inspection.scannerVerdicts).toEqual([{ provider: "malext", verdict: "malicious" }]);
		expect(result.offeredDownload?.inspection.malExt).toMatchObject({
			extensionId: MALICIOUS_EXT_ID,
			reason: "Malware",
			verdict: "malicious",
		});
		expect(result.linkedExtensions).toEqual([
			expect.objectContaining({
				store: "chrome",
				extensionId: MALICIOUS_EXT_ID,
				crxFetched: true,
				malExt: expect.objectContaining({ verdict: "malicious", reason: "Malware" }),
			}),
		]);
	});

	test("still records MalExt intelligence when an extension has already been removed from the store (CRX unavailable)", async () => {
		const pageUrl = `https://evil-roblox.example/install`;
		const html = `<html><body><a href="https://chromewebstore.google.com/detail/roblox-cursors/${MALICIOUS_EXT_ID}">Install Roblox Cursors</a></body></html>`;
		const result = await inspectLinkedStoreExtensions({
			pageUrl,
			html,
			hasDirectDownload: false,
			dependencies: {
				lookupMalExt: mockLookupMalExt,
				fetchStoreExtension: async () => undefined,
			},
		});

		expect(result.offeredDownload).toBeUndefined();
		expect(result.linkedExtensions).toEqual([
			expect.objectContaining({
				store: "chrome",
				extensionId: MALICIOUS_EXT_ID,
				crxFetched: false,
				malExt: expect.objectContaining({
					extensionId: MALICIOUS_EXT_ID,
					reason: "Malware",
					verdict: "malicious",
					referenceUrl: `https://malext.io/?q=${MALICIOUS_EXT_ID}`,
				}),
			}),
		]);
	});

	test("does not auto-fetch CRX from a directory page linking more than 2 clean store extensions", async () => {
		let fetched = 0;
		const id1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const id2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
		const id3 = "cccccccccccccccccccccccccccccccc";
		const html = `<html><body>
			<a href="https://chromewebstore.google.com/detail/${id1}">Ext 1</a>
			<a href="https://chromewebstore.google.com/detail/${id2}">Ext 2</a>
			<a href="https://chromewebstore.google.com/detail/${id3}">Ext 3</a>
		</body></html>`;
		const result = await inspectLinkedStoreExtensions({
			pageUrl: "https://directory.example/top-extensions",
			html,
			hasDirectDownload: false,
			dependencies: {
				lookupMalExt: mockLookupMalExt,
				fetchStoreExtension: async () => {
					fetched++;
					return undefined;
				},
			},
		});

		expect(fetched).toBe(0);
		expect(result.linkedExtensions).toHaveLength(3);
		expect(result.linkedExtensions?.every((ext) => !ext.crxFetched && !ext.malExt)).toBeTrue();
	});

	test("keeps Policy Violation matches informational only without emitting a scanner verdict", async () => {
		const pageUrl = `https://chromewebstore.google.com/detail/rosync/${POLICY_EXT_ID}`;
		const benignCrx = await buildCrx3({
			"manifest.json": JSON.stringify({ manifest_version: 3, name: "Rosync", version: "1.0.0", permissions: ["storage"] }),
			"popup.js": "console.log('hello');",
		});
		const result = await inspectLinkedStoreExtensions({
			pageUrl,
			html: "<html><body><h1>Rosync</h1></body></html>",
			hasDirectDownload: false,
			dependencies: {
				lookupMalExt: mockLookupMalExt,
				downloadLookups: async (sha256, ctx) => [await mockLookupMalExt({ sha256, extensionId: ctx?.extensionId })],
				fetchStoreExtension: async (ref) => ({
					ref,
					url: `https://clients2.google.com/service/update2/crx?x=id%3D${ref.extensionId}`,
					finalUrl: `https://clients2.googleusercontent.com/crx/blobs/x/${ref.extensionId}.crx`,
					fileName: `${ref.extensionId}.crx`,
					contentType: "application/x-chrome-extension",
					bytes: benignCrx,
				}),
			},
		});

		expect(result.offeredDownload?.inspection.scannerVerdicts).toBeUndefined();
		expect(result.offeredDownload?.inspection.malExt).toMatchObject({
			extensionId: POLICY_EXT_ID,
			reason: "Policy Violation",
		});
		expect(result.offeredDownload?.inspection.malExt?.verdict).toBeUndefined();
	});
});

describe("analyzeWebsite with MalExt-flagged Chrome Web Store extension", () => {
	test("passes linked_extensions and MalExt evidence to classifier and report even when store CRX is already removed", async () => {
		const pageUrl = "https://roblox-cursors-lure.pro/";
		const htmlDoc = `<!DOCTYPE html><html><head><title>Roblox Cursors</title></head><body><h1>Roblox Cursors Extension</h1><p>Install Roblox Cursors from the Chrome Web Store to customize your cursor.</p><a href="https://chromewebstore.google.com/detail/roblox-cursors/${MALICIOUS_EXT_ID}">Add to Chrome</a></body></html>`;
		const { html, text } = capturedDocumentContent(htmlDoc);
		const prompts: Array<{ kind: string; prompt: string }> = [];

		const client = {
			responses: {
				create: async (options: { input: unknown; text?: unknown }) => {
					const prompt = JSON.stringify(options.input);
					const kind = options.text ? "classification" : "analysis";
					prompts.push({ kind, prompt });
					const output = kind === "analysis"
						? "The page directs visitors to install a known malicious Roblox Chrome extension."
						: JSON.stringify({
							finding: "malware",
							phishingBasis: "none",
							evidenceQuote: "Install Roblox Cursors from the Chrome Web Store to customize your cursor.",
							collectionFieldRefs: [],
							lureKind: "none",
							hiddenFrameRef: "",
							mobileHandoff: false,
							impersonatedBrand: "",
							brandOfficialUrl: "",
							brandEvidenceSource: "none",
							brandEvidenceQuote: "",
						});
					return (async function* () {
						yield { type: "response.completed", response: { id: `r${prompts.length}`, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: output }] }], usage: { total_tokens: 1 } } };
					})();
				},
			},
		} as unknown as AnalysisClient;

		const page: ScriptedPage = {
			requestedUrl: pageUrl,
			url: pageUrl,
			hostname: "roblox-cursors-lure.pro",
			navigationHops: [{ index: 0, url: pageUrl, hostname: "roblox-cursors-lure.pro", status: 200, contentType: "text/html", contentCaptured: true }],
			archivedAt: new Date("2026-12-09T10:00:00Z"),
			route: "residential exit",
			mhtml: Buffer.from(`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${pageUrl}\r\n\r\n${htmlDoc}`),
			html: Buffer.from(html),
			text: Buffer.from(text),
			walk: { agent: { report: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "Visited page." } } },
		};

		const dependencies: WebsiteAnalysisDependencies = {
			getInfo: async () => ({ ip_rdaps: [] }),
			analysisClient: client,
			domainRegistration: async () => undefined,
			brandAffiliation: async () => undefined,
			timestampEvidence: async () => undefined,
			browserBackoffMs: [1],
			visitSite: scriptedSiteVisit(() => page),
			lookupMalExt: mockLookupMalExt,
			fetchStoreExtension: async () => undefined,
		};

		const id = 389000000000000001n;
		await SubmissionsEntity.create({
			id,
			kind: "website",
			data: { kind: "website", website: { url: pageUrl } },
			dedupeKey: `${websiteSubmissionDedupeKey(pageUrl)}-${id}`,
			status: "running",
			source: pageUrl,
		});
		await analyzeWebsite({ submissionId: id, url: pageUrl }, dependencies);

		expect(prompts.map((p) => p.kind)).toEqual(["classification", "analysis"]);
		expect(prompts[0]!.prompt).toContain("linked_extensions");
		expect(prompts[0]!.prompt).toContain(MALICIOUS_EXT_ID);
		expect(prompts[0]!.prompt).toContain("Malware");

		const stored = await SubmissionsEntity.get(id);
		expect(stored?.status).toBe("reported");
		expect(stored?.data.kind === "website" ? stored.data.website.linkedExtensions : undefined).toEqual([
			expect.objectContaining({
				store: "chrome",
				extensionId: MALICIOUS_EXT_ID,
				crxFetched: false,
				malExt: expect.objectContaining({ verdict: "malicious", reason: "Malware" }),
			}),
		]);

		const report = await AbuseRepository.getReportForSubmission(id);
		expect(report?.description).toContain(`MalExt Sentry lists as malicious (Malware, "Roblox Cursors"): https://malext.io/?q=${MALICIOUS_EXT_ID}.`);
		expect(CLEAN_EXT_ID).not.toBe(SUSPICIOUS_EXT_ID);
	});
});
