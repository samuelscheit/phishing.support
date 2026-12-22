import crypto from "node:crypto";
import { describe, expect, test } from "bun:test";
import sharp from "sharp";

import {
	attachmentsAsText,
	fitAttachmentsToBudget,
	isAttachmentRefusal,
	isMessageSizeRejection,
	refusesAttachedFiles,
} from "./attachment_policy";

describe("isAttachmentRefusal", () => {
	test("a server refusing the attachment, its extension or its file type", () => {
		for (const diagnostic of [
			"host mail.hostzealot.com[5.149.249.39] said: 550 Attached file 'phishing-email.eml' has disallowed extension (in reply to end of DATA command)",
			"552 5.7.0 Attachment phishing-email.eml not allowed by policy",
			"550 5.7.1 Message rejected: file type .eml is prohibited",
			"554 5.7.1 Blocked attachment type: message/rfc822",
			"550 Messages with attachments of this extension are not accepted",
		]) expect(isAttachmentRefusal(diagnostic)).toBe(true);
	});

	test("a refusal of the mailbox, the sender or the content as a whole is not", () => {
		for (const diagnostic of [
			"550 5.1.1 <abuse@x.example>: Recipient address rejected: User unknown in virtual mailbox table",
			"552 5.2.2 Mailbox full",
			"554 5.7.1 [HM08] Message rejected due to local policy",
			"550 5.7.1 Message contains spam; attached you will find our policy",
			"451 4.7.1 Greylisted, please try again later",
			// Google Workspace BlockedMessage should be handled as a content refusal (unlink + strip), not attachment-as-text.
			"552-5.7.0 This message was blocked because its content presents a potential security issue. To review our message content and attachment content guidelines, go to https://support.google.com/mail/?p=BlockedMessage",
		]) expect(isAttachmentRefusal(diagnostic)).toBe(false);
	});
});

describe("isMessageSizeRejection", () => {
	test("matches SMTP message size limit errors without matching quota or content blocks", () => {
		for (const diagnostic of [
			"552 5.3.4 Error: message file too big",
			"552 5.2.3 Message size exceeds fixed maximum message size (26214400)",
			"552 Message is too large; max size is 10MB",
			"552 5.3.4 Message length exceeds administrative limit",
		]) expect(isMessageSizeRejection(diagnostic), diagnostic).toBe(true);

		for (const diagnostic of [
			"552 5.2.2 Mailbox full",
			"552-5.7.0 This message was blocked because its content presents a potential security issue https://support.google.com/mail/?p=BlockedMessage",
			"550 5.1.1 User unknown",
			"451 4.3.0 Temporary local problem",
		]) expect(isMessageSizeRejection(diagnostic), diagnostic).toBe(false);
	});
});

describe("refusesAttachedMessages", () => {
	test("names the listed domains and their subdomains only", () => {
		expect(refusesAttachedFiles("abuse@hostzealot.com")).toBe(true);
		expect(refusesAttachedFiles("noc@mail.hostzealot.com")).toBe(true);
		expect(refusesAttachedFiles("abuse@m247.ro")).toBe(true);
		expect(refusesAttachedFiles("noc@mail.m247.ro")).toBe(true);
		expect(refusesAttachedFiles("abuse@hostzealot.com.example")).toBe(false);
		expect(refusesAttachedFiles("abuse@m247.ro.example")).toBe(false);
		expect(refusesAttachedFiles("abuse@nothostzealot.com")).toBe(false);
	});
});

describe("fitAttachmentsToBudget", () => {
	async function noisyPng(width: number, height: number): Promise<Buffer> {
		const raw = crypto.randomBytes(width * height * 3);
		return sharp(raw, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
	}

	test("returns attachments untouched when total bytes are already within budget", async () => {
		const attachments = [
			{ filename: "phishing-email.eml", mimeType: "message/rfc822", content: Buffer.from("From: a@b\r\n\r\nhi") },
			{ filename: "landing.png", mimeType: "image/png", content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
		];
		const fitted = await fitAttachmentsToBudget(attachments, { maxRawBytes: 1024 });
		expect(fitted).toEqual({ attachments, compressedCount: 0, droppedCount: 0 });
	});

	test("prioritizes critical evidence, compresses large PNGs to JPEG via sharp, and drops excess step screenshots", async () => {
		const eml = { filename: "phishing-email.eml", mimeType: "message/rfc822", content: Buffer.from("From: phish@evil.example\r\n\r\nbody") };
		const json = { filename: "exfiltration-evidence.json", mimeType: "application/json", content: Buffer.from('{"target":"evil.example"}') };
		const landing = await noisyPng(400, 300);
		const step1 = await noisyPng(400, 300);
		const step2 = await noisyPng(400, 300);
		expect(landing.byteLength).toBeGreaterThan(200_000);

		// Budget fits critical files + compressed landing JPEG (~30-60 KB), but cannot fit all three uncompressed PNGs (~1.1 MB).
		const budget = 110_000;
		const fitted = await fitAttachmentsToBudget([
			eml,
			{ filename: "landing.png", mimeType: "image/png", content: landing },
			{ filename: "step-1.png", mimeType: "image/png", content: step1 },
			json,
			{ filename: "step-2.png", mimeType: "image/png", content: step2 },
		], { maxRawBytes: budget });

		const totalBytes = fitted.attachments.reduce((sum, item) => sum + item.content.byteLength, 0);
		expect(totalBytes).toBeLessThanOrEqual(budget);
		expect(fitted.compressedCount).toBeGreaterThanOrEqual(1);
		expect(fitted.droppedCount).toBeGreaterThanOrEqual(1);
		// Critical non-image evidence and the primary landing screenshot (compressed to .jpg) are retained.
		expect(fitted.attachments.map((item) => item.filename)).toContain("phishing-email.eml");
		expect(fitted.attachments.map((item) => item.filename)).toContain("exfiltration-evidence.json");
		expect(fitted.attachments.map((item) => item.filename)).toContain("landing.jpg");
		const keptLanding = fitted.attachments.find((item) => item.filename === "landing.jpg")!;
		expect(keptLanding.mimeType).toBe("image/jpeg");
		expect(keptLanding.content.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))).toBe(true);
	});

	test("uses compact resize pass for an oversized primary screenshot and degrades gracefully on undecodable PNG bytes", async () => {
		const passes: string[] = [];
		const fitted = await fitAttachmentsToBudget([
			{ filename: "landing.png", mimeType: "image/png", content: Buffer.alloc(100_000, 1) },
			{ filename: "corrupt.png", mimeType: "image/png", content: Buffer.from("not-a-real-png-".repeat(4_000)) },
		], {
			maxRawBytes: 30_000,
			compressImage: async (_content, pass) => {
				passes.push(pass);
				return pass === "standard" ? Buffer.alloc(50_000, 2) : Buffer.alloc(20_000, 3);
			},
		});
		expect(passes).toEqual(["standard", "compact"]);
		expect(fitted.attachments.map((item) => [item.filename, item.mimeType, item.content.byteLength])).toEqual([
			["landing.jpg", "image/jpeg", 20_000],
		]);
		expect(fitted.droppedCount).toBe(1);
	});
});

describe("attachmentsAsText", () => {
	test("turns attached messages and JSON files into text files and leaves everything else", () => {
		const content = Buffer.from("Subject: lure\r\n\r\nbody");
		expect(attachmentsAsText([
			{ filename: "phishing-email.eml", mimeType: "message/rfc822", content },
			{ filename: "forwarded.EML", mimeType: "application/octet-stream", content },
			{ filename: "xarf.json", mimeType: "application/json", content },
			{ filename: "report.JSON", mimeType: "application/octet-stream", content },
			{ filename: "website.png", mimeType: "image/png", content },
		])).toEqual([
			{ filename: "phishing-email.eml.txt", mimeType: "text/plain", content },
			{ filename: "forwarded.EML.txt", mimeType: "text/plain", content },
			{ filename: "xarf.json.txt", mimeType: "text/plain", content },
			{ filename: "report.JSON.txt", mimeType: "text/plain", content },
			{ filename: "website.png", mimeType: "image/png", content },
		]);
	});
});
