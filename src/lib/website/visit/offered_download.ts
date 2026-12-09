import * as toon from "@toon-format/toon";

import { lookupMalwareBazaar } from "../../exfiltration/downloads/malwarebazaar";
import { lookupMalExt, type MalExtLookupResult } from "../../exfiltration/downloads/malext";
import type { LookupResult } from "../../exfiltration/downloads/policy";
import { lookupTriage, triageApiKey } from "../../exfiltration/downloads/triage";
import { lookupVirusTotal } from "../../exfiltration/downloads/virustotal";
import { virusTotalApiKey } from "../../network/virustotal";
import { downloadExcerptText, inspectDownload, type DownloadLookupContext } from "../../malware/download_inspection";
import { providerDisplayName } from "../../malware/payload_evidence";
import type { DownloadedFile } from "./download";
import type { DownloadCodeSignal, DownloadFormat, WebsiteLinkedExtension, WebsiteOfferedDownload } from "../types";
import { squash } from "../../util/text";
import { sha256Hex } from "../../util/hash";

/**
 * The file a page offers, as evidence: the capture takes the page's own
 * download step, hashes and inspects the file without running it, and the
 * classifier judges the page by what the file does. The prompts, the
 * report, and the attached evidence all read it from here.
 */

/** Hash and extension-ID lookups only; a file is never uploaded before the page is confirmed. */
async function defaultDownloadLookups(
	sha256: string,
	context?: DownloadLookupContext,
	environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Array<LookupResult | MalExtLookupResult>> {
	const checkMalExt = Boolean(context?.isExtension || context?.isArchive || context?.extensionId);
	return Promise.all([
		lookupMalwareBazaar({ sha256, authKey: environment.MALWAREBAZAAR_AUTH_KEY }),
		lookupVirusTotal({ sha256, apiKey: virusTotalApiKey(environment) }),
		lookupTriage({ sha256, apiKey: triageApiKey(environment) }),
		...(checkMalExt ? [lookupMalExt({ sha256, ...(context?.extensionId ? { extensionId: context.extensionId } : {}) })] : []),
	]);
}

/** A file the visit downloaded (or fetched from a browser extension store), hashed and inspected without being run. */
export async function offeredDownloadOf(
	file: DownloadedFile,
	pageUrl: string,
	lookups: (sha256: string, context?: DownloadLookupContext) => Promise<Array<LookupResult | MalExtLookupResult>> = defaultDownloadLookups,
	options: { extensionId?: string; storeUrl?: string } = {},
): Promise<WebsiteOfferedDownload> {
	const sha256 = sha256Hex(file.bytes);
	return {
		pageUrl,
		url: file.url,
		...(options.storeUrl ? { storeUrl: options.storeUrl } : {}),
		fileName: file.fileName,
		...(file.contentType ? { contentType: file.contentType } : {}),
		sizeBytes: file.bytes.length,
		sha256,
		userAgent: file.userAgent,
		inspection: await inspectDownload(
			{ bytes: file.bytes, fileName: file.fileName, sha256, ...(options.extensionId ? { extensionId: options.extensionId } : {}) },
			{ lookups },
		),
	};
}

/** The text a quote from the file must appear in. */
export function offeredDownloadSource(download: WebsiteOfferedDownload): string {
	return downloadExcerptText(download.inspection);
}

const FORMAT_LABEL: Record<DownloadFormat, string> = {
	browser_extension: "a browser extension (ZIP)",
	zip_archive: "a ZIP archive",
	android_app: "an Android app (APK)",
	java_archive: "a Java archive (JAR)",
	windows_executable: "a Windows program",
	windows_installer: "a Windows installer (MSI)",
	macos_disk_image: "a macOS disk image (DMG)",
	macos_executable: "a macOS program",
	linux_executable: "a Linux program",
	disk_image: "a disk image (ISO)",
	rar_archive: "a RAR archive",
	"7z_archive": "a 7-Zip archive",
	gzip_archive: "a gzip archive",
	pdf: "a PDF document",
	script: "a script",
	html: "an HTML file",
	other: "a file of unrecognized type",
};

const SIGNAL_PHRASE: Record<DownloadCodeSignal, string> = {
	reads_cookies: "reads the browser's cookies",
	reads_credentials: "reads saved credentials, session tokens or wallets",
	sends_data: "sends data to a server",
	runs_code: "runs commands or code",
};

const PROMPT_ENTRIES = 40;
const REPORT_ENDPOINTS = 10;

/** The file for the models: its facts as TOON, then each excerpt of its code verbatim. */
export function offeredDownloadEvidence(download: WebsiteOfferedDownload | undefined): string {
	if (!download) return "";
	const { inspection } = download;
	const facts = {
		file_name: download.fileName,
		url: download.url,
		...(download.storeUrl ? { store_url: download.storeUrl } : {}),
		downloaded_on: download.pageUrl,
		served_as: download.contentType,
		size_bytes: download.sizeBytes,
		sha256: download.sha256,
		format: inspection.format,
		entry_count: inspection.entryCount,
		entries: inspection.entries?.slice(0, PROMPT_ENTRIES),
		browser_extension: inspection.browserExtension,
		windows_signature: inspection.signature,
		scanner_verdicts: inspection.scannerVerdicts,
		...(inspection.malExt ? { malext_match: inspection.malExt } : {}),
		signals: inspection.signals,
		endpoints: inspection.endpoints,
	};
	const excerpts = inspection.excerpts.map((excerpt) => `<download_code file=${JSON.stringify(excerpt.file)} line="${excerpt.line}" signals="${excerpt.signals.join(",")}">\n${excerpt.text}\n</download_code>`).join("\n");
	return `\noffered_download is the file the visit downloaded while this page was shown, as a visitor gets it; it was inspected without being run. signals and endpoints are patterns found in its code (hints, not proof); each download_code block below is an excerpt of its code, verbatim:\n${toon.encode({ offered_download: facts })}\n${excerpts || "(No code in the file matched what the inspection looks for.)"}\n`;
}

/** Chrome Web Store / Edge Add-ons extensions referenced by the page, with MalExt Sentry IOC matches. */
export function linkedExtensionsEvidence(extensions: readonly WebsiteLinkedExtension[] | undefined): string {
	if (!extensions?.length) return "";
	return `\nlinked_extensions lists Chrome Web Store or Microsoft Edge Add-ons extensions referenced by this page (either the page itself or its outbound links), checked against MalExt Sentry (malext.io). A malext_match with verdict "malicious" (Malware or Spyware) identifies a known malicious extension; a "suspicious" verdict (Adware, Search Hijacking, Bundling Unwanted Software) or an entry with no verdict (such as Policy Violation) is context only, not standalone proof of malware without harmful code in offered_download:\n${toon.encode({ linked_extensions: extensions.map((ext) => ({ store: ext.store, extension_id: ext.extensionId, store_url: ext.storeUrl, crx_fetched: ext.crxFetched, ...(ext.malExt ? { malext_match: ext.malExt } : {}) })) })}\n`;
}

/** How the classifier judges a page by the file or browser extension it hands out. */
export const OFFERED_DOWNLOAD_INSTRUCTIONS = "When offered_download is given, judge the page by what the file does: a file whose code reads the visitor's cookies, saved passwords, session tokens, or wallets and sends them to a server, or installs or runs something other than what the page advertises, makes the page malware however harmless the page looks; copy evidenceQuote verbatim from one download_code block that shows it. A file a malware scanner in scanner_verdicts (including MalExt Sentry) already calls malicious also makes the page malware; quote the page text that offers it. When linked_extensions lists a browser extension the page offers or presents and MalExt Sentry marks it malicious (verdict: malicious), that also makes the page malware; quote the page text that offers or names that extension. A MalExt Sentry entry marked only suspicious or with no verdict (for example Policy Violation) is supporting context, never standalone proof of malware by itself.";

/** The file as report facts, one per line. */
export function offeredDownloadStatements(download: WebsiteOfferedDownload): string[] {
	const { inspection } = download;
	const extension = inspection.browserExtension;
	const signals = (Object.entries(inspection.signals) as Array<[DownloadCodeSignal, string[]]>).filter(([, files]) => files.length);
	const malExt = inspection.malExt;
	const nonMalExtVerdicts = (inspection.scannerVerdicts ?? [])
		.filter((verdict) => verdict.provider !== "malext" && (verdict.verdict === "malicious" || verdict.verdict === "suspicious"));
	return [
		download.storeUrl
			? `The page points to the browser extension at ${download.storeUrl} (package ${JSON.stringify(download.fileName)}, ${download.sizeBytes} bytes, SHA-256 ${download.sha256}), which we downloaded from the store's update endpoint and inspected without running it.`
			: `The page offers the file ${JSON.stringify(download.fileName)} from ${download.url}: ${FORMAT_LABEL[inspection.format]}, ${download.sizeBytes} bytes, SHA-256 ${download.sha256}. Our visit downloaded it from ${download.pageUrl}, as a visitor would, and inspected it without running it.`,
		...(extension
			? [`It is the browser extension ${JSON.stringify(extension.name)}${extension.version ? ` ${extension.version}` : ""}${extension.extensionId ? ` (ID ${extension.extensionId})` : ""}, with the permissions ${[...extension.permissions, ...extension.hostPermissions].join(", ") || "(none)"}${extension.contentScriptMatches.length ? `; it runs its code on ${extension.contentScriptMatches.join(", ")}` : ""}.`]
			: []),
		...(signals.length ? [`Its code ${signals.map(([signal, files]) => `${SIGNAL_PHRASE[signal]} (${files.slice(0, 4).join(", ")})`).join("; ")}.`] : []),
		...(inspection.endpoints.length ? [`Addresses named in its code: ${inspection.endpoints.slice(0, REPORT_ENDPOINTS).join(", ")}.`] : []),
		...(malExt && (malExt.verdict === "malicious" || malExt.verdict === "suspicious")
			? [`MalExt Sentry lists extension ${malExt.extensionId || download.sha256} (${JSON.stringify(malExt.name || extension?.name || download.fileName)}) as ${malExt.verdict} (${malExt.reason}${malExt.store ? `, ${malExt.store}` : ""}): ${malExt.referenceUrl}.`]
			: []),
		...nonMalExtVerdicts.map((verdict) => `${providerDisplayName(verdict.provider)} classifies the file as ${verdict.verdict}.`),
	];
}

/** Linked Chrome Web Store / Edge Add-ons extensions flagged in MalExt Sentry, as report facts. */
export function linkedExtensionsStatements(extensions: readonly WebsiteLinkedExtension[] | undefined, offeredDownload?: WebsiteOfferedDownload): string[] {
	if (!extensions?.length) return [];
	const alreadyCoveredId = offeredDownload?.inspection.malExt?.extensionId;
	return extensions
		.filter((ext) => ext.malExt && (ext.malExt.verdict === "malicious" || ext.malExt.verdict === "suspicious") && ext.extensionId !== alreadyCoveredId)
		.map((ext) => {
			const match = ext.malExt!;
			return `The page references browser extension ${ext.extensionId} (${ext.storeUrl}), which MalExt Sentry lists as ${match.verdict} (${match.reason}${match.name ? `, ${JSON.stringify(match.name)}` : ""}): ${match.referenceUrl}.`;
		});
}

/** The excerpt a classification's quote came from, for naming its file. */
export function quotedDownloadFile(download: WebsiteOfferedDownload, quote: string): string | undefined {
	const normalized = (value: string) => squash(value).toLowerCase();
	const wanted = normalized(quote.split(" … ")[0] ?? quote);
	return download.inspection.excerpts.find((excerpt) => normalized(excerpt.text).includes(wanted))?.file;
}
