import { simpleParser } from "mailparser";
import sharp from "sharp";

import { registrableDomain } from "../security/security";
import type { AbuseMailAttachment } from "./types";

/**
 * Mail servers that refuse a report carrying files filters often block: the
 * phishing mail as an attached message (.eml, message/rfc822) and xarf.json.
 * They get them as plain text from the start. Add a domain when its server
 * refused such an attachment (`isAttachmentRefusal`).
 */
const REFUSE_ATTACHED_FILES = new Set([
	// 2026-11-19: "550 Attached file 'phishing-email.eml' has disallowed extension".
	"hostzealot.com",
	// 2026-12: "550 Attached file 'phishing-email.eml' has disallowed extension".
	"m247.ro",
]);

/**
 * Default raw attachment byte budget before base64 MIME encoding (~1.33x).
 * 9 MiB raw yields <= ~12.5 MB MIME, safely under common 20-25 MB MX limits
 * and Postfix's 50 MiB limit.
 */
export const MAX_EMAIL_ATTACHMENTS_RAW_BYTES = 9 * 1024 * 1024;
/** Tighter raw budget for XARF-only reports whose embedded files are base64-encoded twice (~1.78x). */
export const MAX_XARF_ONLY_ATTACHMENTS_RAW_BYTES = 6 * 1024 * 1024;
/** Headroom reserved for attaching `xarf.json` alongside regular attachments. */
export const XARF_ATTACHMENT_RESERVE_BYTES = 64 * 1024;

const MIN_SCREENSHOT_BUDGET_BYTES = 16 * 1024;
const MIN_EML_EXCERPT_BUDGET_BYTES = 512;
const MAX_OVERSIZED_EML_EXCERPT_BYTES = 256 * 1024;
const SHARP_LIMIT_INPUT_PIXELS = 40_000_000;
const NON_JPEG_IMAGE_EXTENSION = /\.(?:png|webp|gif|bmp|tiff?|avif)$/i;
const JPEG_EXTENSION = /\.jpe?g$/i;

export function refusesAttachedFiles(recipient: string): boolean {
	const domain = registrableDomain(recipient.slice(recipient.lastIndexOf("@") + 1));
	return domain !== undefined && REFUSE_ATTACHED_FILES.has(domain);
}

/**
 * A rejection of the report's attachment, not of the mailbox: the server
 * names an attachment, file extension or file type as disallowed.
 */
export function isAttachmentRefusal(diagnostic: string): boolean {
	return /\b(?:attach(?:ed|ment)s?|file ?(?:name|type|extension)|extension)\b[^;\n]{0,100}?\b(?:disallowed|not (?:allowed|permitted|accepted)|prohibited|forbidden|blocked|banned|unacceptable)\b/i.test(diagnostic)
		|| /\b(?:disallowed|prohibited|forbidden|blocked|banned)\b[^;\n]{0,40}?\b(?:attach(?:ed|ment)s?|file ?(?:name|type|extension)|extension)\b/i.test(diagnostic);
}

/**
 * An SMTP size-limit rejection (`552 5.3.4 Error: message file too big`,
 * `552 5.2.3 Message size exceeds fixed maximum message size`, etc.). Does not
 * match quota/mailbox-full (`552 5.2.2`) or policy/content blocks (`552-5.7.0`).
 */
export function isMessageSizeRejection(diagnostic: string): boolean {
	return /(?<![\d.])5\.(?:3\.4|2\.3)(?![\d.])|\bmessage\s+(?:file\s+)?(?:is\s+)?too\s+(?:big|large)\b|\b(?:message|mail|email)\s+(?:size|length)\s+(?:limit\s+)?exceed(?:s|ed)\b|\b(?:fixed\s+)?max(?:imum)?\s+(?:message|mail|email)\s+size\s+exceeded\b|\bexceeds\s+(?:the\s+)?(?:fixed\s+)?(?:max(?:imum)?\s+)?(?:message|mail|email)\s+size\b/i.test(diagnostic);
}

/** An attached message or a JSON file: what a server's filter refuses where it lets images through. */
export function isFilteredFile(attachment: AbuseMailAttachment): boolean {
	const mimeType = attachment.mimeType.toLowerCase();
	const filename = attachment.filename.toLowerCase();
	return mimeType === "message/rfc822" || mimeType === "application/json" || filename.endsWith(".eml") || filename.endsWith(".json");
}

/** Whether an attachment is a screenshot or other image file. */
export function isImageAttachment(attachment: Pick<AbuseMailAttachment, "filename" | "mimeType">): boolean {
	const mimeType = attachment.mimeType.toLowerCase();
	const filename = attachment.filename.toLowerCase();
	return mimeType.startsWith("image/") || /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(filename);
}

function isPngAttachment(attachment: Pick<AbuseMailAttachment, "filename" | "mimeType">): boolean {
	return attachment.mimeType.toLowerCase() === "image/png" || attachment.filename.toLowerCase().endsWith(".png");
}

function isEmlAttachment(attachment: Pick<AbuseMailAttachment, "filename" | "mimeType">): boolean {
	return attachment.mimeType.toLowerCase() === "message/rfc822" || attachment.filename.toLowerCase().endsWith(".eml");
}

function asJpegFilename(filename: string): string {
	if (JPEG_EXTENSION.test(filename)) return filename;
	if (NON_JPEG_IMAGE_EXTENSION.test(filename)) return filename.replace(NON_JPEG_IMAGE_EXTENSION, ".jpg");
	return `${filename}.jpg`;
}

function asEmlHeadersFilename(filename: string): string {
	const stem = filename.replace(/\.eml$/i, "");
	return `${stem}-headers.txt`;
}

/**
 * Trim a buffer-safe UTF-8 string to fit within `maxBytes` bytes without
 * splitting a multi-byte UTF-8 sequence.
 */
function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return buf;
	let end = Math.max(0, maxBytes);
	// In valid UTF-8, `end` is a character boundary iff `buf[end]` is not a continuation byte (10xxxxxx).
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return buf.subarray(0, end);
}

/**
 * When a raw `.eml` attachment alone exceeds the outbound attachment budget
 * (e.g. bulky attachments nested inside the phishing mail), extract its raw
 * RFC 5322 headers plus a bounded plain-text body excerpt into a `.txt` file
 * that fits within `maxBytes`.
 */
async function buildOversizedEmlExcerpt(attachment: AbuseMailAttachment, maxBytes: number): Promise<AbuseMailAttachment | undefined> {
	if (maxBytes < MIN_EML_EXCERPT_BUDGET_BYTES) return undefined;
	const cap = Math.min(maxBytes, MAX_OVERSIZED_EML_EXCERPT_BYTES);
	const raw = attachment.content;
	const crlfBreak = raw.indexOf("\r\n\r\n");
	const lfBreak = raw.indexOf("\n\n");
	const headerEnd = crlfBreak >= 0 && (lfBreak < 0 || crlfBreak <= lfBreak)
		? crlfBreak
		: lfBreak;
	const rawHeaders = (headerEnd >= 0 ? raw.subarray(0, headerEnd) : raw.subarray(0, Math.min(raw.byteLength, cap)))
		.toString("utf8")
		.replace(/\r\n/g, "\n")
		.trimEnd();

	let bodyExcerpt = "";
	try {
		const parsed = await simpleParser(raw, { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true });
		bodyExcerpt = (parsed.text ?? "").replace(/\r\n/g, "\n").trim();
	} catch {
		if (headerEnd >= 0) {
			const bodyStart = headerEnd + (crlfBreak === headerEnd ? 4 : 2);
			bodyExcerpt = raw.subarray(bodyStart, Math.min(raw.byteLength, bodyStart + cap)).toString("utf8").replace(/\r\n/g, "\n").trim();
		}
	}

	const notice = `[Original attachment ${attachment.filename} (${attachment.content.byteLength} bytes) exceeded the outbound email size budget; raw delivery headers and text excerpt are included below.]`;
	const sections = [notice, "", rawHeaders];
	if (bodyExcerpt) sections.push("", "--- Message text excerpt ---", bodyExcerpt);
	const content = truncateUtf8Bytes(`${sections.join("\n")}\n`, cap);
	if (content.byteLength === 0 || content.byteLength > maxBytes) return undefined;
	return {
		filename: asEmlHeadersFilename(attachment.filename),
		mimeType: "text/plain",
		content,
	};
}

async function compressImageToJpeg(content: Buffer, pass: "standard" | "compact"): Promise<Buffer> {
	const pipeline = sharp(content, { limitInputPixels: SHARP_LIMIT_INPUT_PIXELS })
		.flatten({ background: "#ffffff" });
	if (pass === "compact") {
		return pipeline
			.resize({ width: 1280, withoutEnlargement: true })
			.jpeg({ quality: 65, mozjpeg: true })
			.toBuffer();
	}
	return pipeline
		.jpeg({ quality: 80, mozjpeg: true })
		.toBuffer();
}

export type AttachmentBudgetOptions = {
	maxRawBytes?: number;
	/** Injectable for deterministic unit tests; production compresses via sharp. */
	compressImage?: (content: Buffer, pass: "standard" | "compact") => Promise<Buffer>;
	/**
	 * Optional predicate naming mandatory attachments (such as approved
	 * referral CSV/evidence files) that must be kept intact byte-for-byte
	 * ahead of optional files, never compressed or excerpted, and reported in
	 * `droppedMandatory` if they cannot fit within `maxRawBytes`.
	 */
	isMandatory?: (attachment: AbuseMailAttachment, index: number) => boolean;
};

export type BudgetedAttachments = {
	attachments: AbuseMailAttachment[];
	compressedCount: number;
	droppedCount: number;
	/** Mandatory attachments that could not fit intact within `maxRawBytes`. */
	droppedMandatory?: AbuseMailAttachment[];
};

/**
 * Fit outbound email attachments within a raw byte budget so the base64 MIME
 * stays well under remote MX (20-25 MB) and Postfix (50 MiB) limits.
 *
 * Priority order:
 * 0. Mandatory attachments (`options.isMandatory`), always kept intact byte-for-byte.
 * 1. Non-image critical evidence (`.eml`, JSON, text, PDF).
 * 2. Primary landing screenshot (first image).
 * 3. Remaining step screenshots.
 *
 * When total size already fits, attachments are returned untouched. When over
 * budget, large PNG screenshots are compressed to JPEG (with a compact resize
 * pass for the primary screenshot if still needed) and excess step screenshots
 * are dropped. Any mandatory attachment that cannot fit is reported in
 * `droppedMandatory` so callers can refuse to send a silently truncated mail.
 */
export async function fitAttachmentsToBudget(
	attachments: readonly AbuseMailAttachment[],
	options: AttachmentBudgetOptions = {},
): Promise<BudgetedAttachments> {
	const maxRawBytes = options.maxRawBytes ?? MAX_EMAIL_ATTACHMENTS_RAW_BYTES;
	const totalBytes = attachments.reduce((sum, item) => sum + item.content.byteLength, 0);
	if (totalBytes <= maxRawBytes) {
		return { attachments: [...attachments], compressedCount: 0, droppedCount: 0 };
	}

	const compress = options.compressImage ?? compressImageToJpeg;
	const isMandatory = options.isMandatory ?? (() => false);
	const indexed = attachments.map((attachment, index) => ({ attachment, index, mandatory: isMandatory(attachment, index) }));
	const mandatoryItems = indexed.filter((item) => item.mandatory);
	const nonImages = indexed.filter((item) => !item.mandatory && !isImageAttachment(item.attachment));
	const images = indexed.filter((item) => !item.mandatory && isImageAttachment(item.attachment));

	const kept: Array<{ attachment: AbuseMailAttachment; index: number }> = [];
	const droppedMandatory: AbuseMailAttachment[] = [];
	let usedBytes = 0;
	let compressedCount = 0;
	let droppedCount = 0;

	// Mandatory attachments must fit intact byte-for-byte ahead of optional files.
	for (const item of mandatoryItems) {
		const remaining = maxRawBytes - usedBytes;
		if (item.attachment.content.byteLength <= remaining) {
			kept.push(item);
			usedBytes += item.attachment.content.byteLength;
		} else {
			droppedMandatory.push(item.attachment);
			droppedCount++;
		}
	}

	// Tier 0: critical non-image evidence (.eml, JSON, text, PDF).
	for (const item of nonImages) {
		const remaining = maxRawBytes - usedBytes;
		if (item.attachment.content.byteLength <= remaining) {
			kept.push(item);
			usedBytes += item.attachment.content.byteLength;
		} else if (isEmlAttachment(item.attachment)) {
			const excerpt = await buildOversizedEmlExcerpt(item.attachment, remaining);
			if (excerpt) {
				kept.push({ attachment: excerpt, index: item.index });
				usedBytes += excerpt.content.byteLength;
				compressedCount++;
			} else {
				droppedCount++;
			}
		} else {
			droppedCount++;
		}
	}

	const tryCompress = async (attachment: AbuseMailAttachment, pass: "standard" | "compact"): Promise<AbuseMailAttachment | undefined> => {
		try {
			const jpeg = await compress(attachment.content, pass);
			if (jpeg.byteLength > 0 && jpeg.byteLength < attachment.content.byteLength) {
				return {
					...attachment,
					filename: asJpegFilename(attachment.filename),
					mimeType: "image/jpeg",
					content: jpeg,
				};
			}
		} catch {
			// Fall back to original bytes if sharp cannot decode the image.
		}
		return undefined;
	};

	// Tier 1 (first image = landing screenshot) then Tier 2 (additional step screenshots).
	for (const [imagePos, item] of images.entries()) {
		const isPrimary = imagePos === 0;
		const remaining = maxRawBytes - usedBytes;
		if (remaining < MIN_SCREENSHOT_BUDGET_BYTES && item.attachment.content.byteLength > remaining) {
			droppedCount++;
			continue;
		}

		let candidate = item.attachment;
		let compressed = false;
		if (isPngAttachment(candidate)) {
			const standard = await tryCompress(candidate, "standard");
			if (standard) {
				candidate = standard;
				compressed = true;
			}
		}

		if (candidate.content.byteLength <= remaining) {
			kept.push({ attachment: candidate, index: item.index });
			usedBytes += candidate.content.byteLength;
			if (compressed) compressedCount++;
			continue;
		}

		if (isPrimary) {
			const compact = await tryCompress(item.attachment, "compact");
			if (compact && compact.content.byteLength <= remaining) {
				kept.push({ attachment: compact, index: item.index });
				usedBytes += compact.content.byteLength;
				compressedCount++;
				continue;
			}
		}

		droppedCount++;
	}

	kept.sort((a, b) => a.index - b.index);
	return {
		attachments: kept.map(({ attachment }) => attachment),
		compressedCount,
		droppedCount,
		...(droppedMandatory.length ? { droppedMandatory } : {}),
	};
}

/** Attached messages and JSON files as plain text: the same bytes as `<name>.txt`, text/plain. */
export function attachmentsAsText(attachments: AbuseMailAttachment[]): AbuseMailAttachment[] {
	return attachments.map((attachment) => isFilteredFile(attachment) ? { ...attachment, filename: `${attachment.filename}.txt`, mimeType: "text/plain" } : attachment);
}
