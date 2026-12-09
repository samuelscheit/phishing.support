import crypto from "node:crypto";

import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import MailComposer from "nodemailer/lib/mail-composer";

import { replyDomain, smtpReturnPath, smtpSender, smtpTransport } from "../../mail/config";
import { errorText } from "../../util/error_text";
import { sanitizeRemoteFilename } from "./sample_paths";

/** Official ESET malware sample submission intake address. */
export const ESET_SAMPLE_RECIPIENT = "samples@eset.com";
/** Industry-standard password required by ESET's sample intake pipeline. */
export const ESET_ARCHIVE_PASSWORD = "infected";
/** Keep encrypted sample attachments well below typical 20-25 MB SMTP relay ceilings. */
export const ESET_MAX_ARCHIVE_BYTES = 15 * 1024 * 1024;

export type EsetSampleEntry = {
	name: string;
	bytes: Buffer;
};

export type EsetSampleSubmissionInput = {
	sha256: string;
	fileName: string;
	bytes: Buffer;
	/** Optional extracted inner scripts (e.g. stealer background.js) included alongside the outer archive. */
	additionalEntries?: readonly EsetSampleEntry[];
	deliveryUrl: string;
	pageUrl: string;
	caseUrl: string;
	extensionName?: string;
	signals?: readonly string[];
	endpoints?: readonly string[];
};

export type EsetSubmissionResult =
	| { state: "submitted"; recipient: string; messageId: string; entryNames: string[] }
	| { state: "duplicate" }
	| { state: "not_attempted"; reason: "not_configured" | "too_large" | "empty_sample" }
	| { state: "failed"; reason: string };

export type EsetMailTransport = {
	sendMail(options: {
		raw: Buffer;
		envelope: { from: string; to: string[] };
		dsn?: { ret?: "HDRS" | "FULL"; notify?: string | string[] };
	}): Promise<{ messageId?: string }>;
};

export type EsetSubmissionDeps = {
	transport?: EsetMailTransport | undefined;
	from?: string;
	returnPath?: string;
	domain?: string;
	recipient?: string;
	hasSubmitted?: (sha256: string) => Promise<boolean>;
	onSubmitted?: (details: { sha256: string; recipient: string; messageId: string; fileName: string; entryNames: string[] }) => Promise<void>;
};

const inProcessSubmittedSha256 = new Set<string>();

/** Visible for tests to isolate in-process deduplication between test cases. */
export function resetEsetInProcessDedupe(): void {
	inProcessSubmittedSha256.clear();
}

function safeEntryName(raw: string, fallback: string, used: Set<string>): string {
	const cleaned = sanitizeRemoteFilename(raw) || fallback;
	if (!used.has(cleaned)) {
		used.add(cleaned);
		return cleaned;
	}
	const dot = cleaned.lastIndexOf(".");
	const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
	const ext = dot > 0 ? cleaned.slice(dot) : "";
	for (let index = 2; index < 100; index += 1) {
		const candidate = `${stem}-${index}${ext}`;
		if (!used.has(candidate)) {
			used.add(candidate);
			return candidate;
		}
	}
	const unique = `${stem}-${crypto.randomBytes(4).toString("hex")}${ext}`;
	used.add(unique);
	return unique;
}

/**
 * Build a ZipCrypto password-protected archive (`password: "infected"`) for
 * automated AV lab email intake. Traditional ZipCrypto is used specifically
 * because AV mail gateways unpack `infected`-encrypted ZIPs with standard unzip
 * tools that often reject WinZip AES-256 containers.
 */
export async function buildVendorSampleZip(
	entries: readonly EsetSampleEntry[],
	password = ESET_ARCHIVE_PASSWORD,
): Promise<{ archive: Buffer; entryNames: string[] }> {
	const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
	const usedNames = new Set<string>();
	const entryNames: string[] = [];
	for (const entry of entries) {
		const name = safeEntryName(entry.name, "sample.bin", usedNames);
		entryNames.push(name);
		await writer.add(name, new Uint8ArrayReader(new Uint8Array(entry.bytes)), {
			password,
			zipCrypto: true,
			useWebWorkers: false,
		});
	}
	return { archive: Buffer.from(await writer.close()), entryNames };
}

function buildSubmissionBody(input: EsetSampleSubmissionInput, entryNames: readonly string[]): string {
	const lines = [
		"Hello ESET Lab,",
		"",
		"Please find attached a confirmed malware sample captured by our automated phishing and malware analysis system.",
		"",
		`Archive password: ${ESET_ARCHIVE_PASSWORD}`,
		`Archive contents: ${entryNames.join(", ")}`,
		`Primary file: ${sanitizeRemoteFilename(input.fileName)}`,
		`SHA-256: ${input.sha256}`,
		`Delivery URL: ${input.deliveryUrl}`,
		`Lure page URL: ${input.pageUrl}`,
		`Public case report: ${input.caseUrl}`,
	];
	if (input.extensionName) lines.push(`Browser extension name: ${input.extensionName}`);
	if (input.signals?.length) lines.push(`Static code indicators: ${input.signals.join(", ")}`);
	if (input.endpoints?.length) {
		lines.push("Observed exfiltration / C2 endpoints:");
		for (const endpoint of input.endpoints.slice(0, 10)) lines.push(`- ${endpoint}`);
	}
	lines.push("", "Thank you for reviewing this sample.");
	return `${lines.join("\n")}\n`;
}

/**
 * Email a password-protected (`infected`) malware sample to ESET (`samples@eset.com`),
 * deduplicated per SHA-256. Failures are returned as structured results and never
 * throw so sample submission cannot block report processing.
 */
export async function submitSampleToEset(
	input: EsetSampleSubmissionInput,
	deps: EsetSubmissionDeps = {},
): Promise<EsetSubmissionResult> {
	if (input.bytes.byteLength === 0) return { state: "not_attempted", reason: "empty_sample" };
	const transport = "transport" in deps ? deps.transport : smtpTransport();
	if (!transport) return { state: "not_attempted", reason: "not_configured" };

	const sha = input.sha256.toLowerCase();
	if (inProcessSubmittedSha256.has(sha)) return { state: "duplicate" };
	if (deps.hasSubmitted) {
		const already = await deps.hasSubmitted(sha).catch(() => false);
		if (already) {
			inProcessSubmittedSha256.add(sha);
			return { state: "duplicate" };
		}
	}

	const entries: EsetSampleEntry[] = [
		{ name: input.fileName || `${sha.slice(0, 16)}.bin`, bytes: input.bytes },
		...(input.additionalEntries ?? []).filter((entry) => entry.bytes.byteLength > 0),
	];
	const totalRawBytes = entries.reduce((sum, entry) => sum + entry.bytes.byteLength, 0);
	if (totalRawBytes > ESET_MAX_ARCHIVE_BYTES) return { state: "not_attempted", reason: "too_large" };

	let archive: Buffer;
	let entryNames: string[];
	try {
		({ archive, entryNames } = await buildVendorSampleZip(entries));
	} catch (error) {
		return { state: "failed", reason: `archive build failed: ${errorText(error)}` };
	}
	if (archive.byteLength > ESET_MAX_ARCHIVE_BYTES) return { state: "not_attempted", reason: "too_large" };

	const from = (deps.from ?? smtpSender()).trim();
	const returnPath = (deps.returnPath ?? smtpReturnPath()).trim();
	const domain = (deps.domain ?? replyDomain()).trim();
	const recipient = (deps.recipient ?? ESET_SAMPLE_RECIPIENT).trim();
	const messageId = `<vendor-sample-${crypto.randomBytes(16).toString("hex")}@${domain}>`;
	const safeName = sanitizeRemoteFilename(input.fileName);
	const subject = `Suspected malware sample: ${safeName} (${sha.slice(0, 16)})`;
	const attachmentName = `${sha.slice(0, 16)}.zip`;

	inProcessSubmittedSha256.add(sha);
	try {
		const composer = new MailComposer({
			from,
			to: [recipient],
			replyTo: from,
			messageId,
			subject,
			text: buildSubmissionBody(input, entryNames),
			attachments: [{
				filename: attachmentName,
				content: archive,
				contentType: "application/zip",
				contentDisposition: "attachment",
			}],
			disableFileAccess: true,
			disableUrlAccess: true,
		});
		const rawMime = await composer.compile().build();
		const sent = await transport.sendMail({
			raw: rawMime,
			envelope: { from: returnPath, to: [recipient] },
			dsn: { ret: "HDRS", notify: "FAILURE" },
		});
		const finalMessageId = sent.messageId ?? messageId;
		await deps.onSubmitted?.({
			sha256: sha,
			recipient,
			messageId: finalMessageId,
			fileName: safeName,
			entryNames,
		}).catch(() => undefined);
		return { state: "submitted", recipient, messageId: finalMessageId, entryNames };
	} catch (error) {
		inProcessSubmittedSha256.delete(sha);
		return { state: "failed", reason: errorText(error) };
	}
}
