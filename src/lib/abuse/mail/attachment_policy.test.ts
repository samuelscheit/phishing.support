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
			"552 Maximum message size exceeded",
			"552 Message size limit exceeded",
		]) expect(isMessageSizeRejection(diagnostic), diagnostic).toBe(true);

		for (const diagnostic of [
			"552 5.2.2 Mailbox full",
			"552-5.7.0 This message was blocked because its content presents a potential security issue https://support.google.com/mail/?p=BlockedMessage",
			"550 5.1.1 User unknown",
			"451 4.3.0 Temporary local problem",
			"550 5.7.1 Client host [10.5.3.4] blocked",
			"550 5.7.1 Relay rejected for 192.5.2.3",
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

	test("replaces an oversized 10 MiB .eml with a bounded headers + text excerpt instead of dropping all email evidence", async () => {
		const rawHeaders = [
			"Return-Path: <bounce@sender.example.com>",
			"Received: from mail.sender.example.com (198.51.100.42) by mx.victim.example.com; Tue, 22 Dec 2026 12:00:00 +0000",
			"From: \"Billing\" <billing@sender.example.com>",
			"To: victim@example.org",
			"Subject: Urgent invoice verification",
			"Message-ID: <oversized-eml@sender.example.com>",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="BOUND"',
		].join("\r\n");
		const bigAttachment = Buffer.alloc(10 * 1024 * 1024, "A").toString("ascii");
		const oversizedEml = Buffer.from([
			rawHeaders,
			"",
			"--BOUND",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Please verify your corporate account immediately at https://phish-login.example.com/verify.",
			"--BOUND",
			'Content-Type: application/octet-stream; name="invoice.bin"',
			"Content-Transfer-Encoding: base64",
			"",
			bigAttachment,
			"--BOUND--",
			"",
		].join("\r\n"));
		expect(oversizedEml.byteLength).toBeGreaterThan(10 * 1024 * 1024);

		const fitted = await fitAttachmentsToBudget([
			{ filename: "phishing-email.eml", mimeType: "message/rfc822", content: oversizedEml },
		]);
		expect(fitted.droppedCount).toBe(0);
		expect(fitted.compressedCount).toBe(1);
		expect(fitted.attachments).toHaveLength(1);
		const excerpt = fitted.attachments[0]!;
		expect(excerpt.filename).toBe("phishing-email-headers.txt");
		expect(excerpt.mimeType).toBe("text/plain");
		expect(excerpt.content.byteLength).toBeLessThanOrEqual(256 * 1024);
		const text = excerpt.content.toString("utf8");
		expect(text).toContain("Return-Path: <bounce@sender.example.com>");
		expect(text).toContain("Received: from mail.sender.example.com (198.51.100.42)");
		expect(text).toContain("Subject: Urgent invoice verification");
		expect(text).toContain("https://phish-login.example.com/verify");
	});

	test("renames .webp and extensionless images to .jpg when compact JPEG compression runs", async () => {
		const raw = crypto.randomBytes(320 * 240 * 3);
		const webp = await sharp(raw, { raw: { width: 320, height: 240, channels: 3 } }).webp({ lossless: true }).toBuffer();
		expect(webp.byteLength).toBeGreaterThan(80_000);

		const fittedWebp = await fitAttachmentsToBudget([
			{ filename: "landing.webp", mimeType: "image/webp", content: webp },
		], { maxRawBytes: 60_000 });
		expect(fittedWebp.attachments).toHaveLength(1);
		expect(fittedWebp.attachments[0]!.filename).toBe("landing.jpg");
		expect(fittedWebp.attachments[0]!.mimeType).toBe("image/jpeg");
		expect(fittedWebp.attachments[0]!.content.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))).toBe(true);

		const fittedExtensionless = await fitAttachmentsToBudget([
			{ filename: "screenshot", mimeType: "image/png", content: Buffer.alloc(100_000, 1) },
		], {
			maxRawBytes: 30_000,
			compressImage: async () => Buffer.alloc(15_000, 2),
		});
		expect(fittedExtensionless.attachments[0]).toMatchObject({ filename: "screenshot.jpg", mimeType: "image/jpeg" });
	});

	test("protects mandatory attachments from silent omission, compression, or excerpting and reports droppedMandatory when over budget", async () => {
		const sitesCsv = { filename: "sites.csv", mimeType: "text/csv", content: Buffer.from("No,URL\r\n1,https://evil.example/a\r\n") };
		const indicatorsCsv = { filename: "indicators.csv", mimeType: "text/csv", content: Buffer.from("Kind,Value\r\ntelegram,7001\r\n") };
		const optionalPng = { filename: "landing.png", mimeType: "image/png", content: await noisyPng(320, 240) };

		// Optional bulky screenshot never crowds out mandatory CSVs when mandatory CSVs fit.
		const prioritized = await fitAttachmentsToBudget([optionalPng, sitesCsv, indicatorsCsv], {
			maxRawBytes: sitesCsv.content.byteLength + indicatorsCsv.content.byteLength + 10,
			isMandatory: (att) => att.filename.endsWith(".csv"),
		});
		expect(prioritized.attachments).toEqual([sitesCsv, indicatorsCsv]);
		expect(prioritized.droppedMandatory).toBeUndefined();

		// When mandatory attachments themselves exceed the budget, omitted mandatory files are explicitly reported in droppedMandatory.
		const overBudget = await fitAttachmentsToBudget([sitesCsv, indicatorsCsv], {
			maxRawBytes: sitesCsv.content.byteLength,
			isMandatory: () => true,
		});
		expect(overBudget.attachments).toEqual([sitesCsv]);
		expect(overBudget.droppedMandatory).toEqual([indicatorsCsv]);
		expect(overBudget.droppedCount).toBe(1);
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
