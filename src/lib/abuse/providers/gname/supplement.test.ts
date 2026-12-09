import { describe, expect, test } from "bun:test";
import { PDFDocument } from "pdf-lib";

import { ProviderSubmissionRejectedError } from "../submission_contracts";
import { gnameProvider } from "./index";
import { gnameDescriptionLength } from "./payload";
import type { GnameResponse, GnameUpload } from "./submission";
import {
	fitGnameTextField,
	gnameSupplementTokenUrl,
	gnameSupplementTokenUrlFromMessages,
	renderGnameStatementPdf,
	renderGnameStatementPngs,
	submitGnameSupplement,
	type GnameSupplementFormState,
	type GnameSupplementSession,
} from "./supplement";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const TOKEN = "NjE4YTJWY2hPbWxscEI4YXU1ZjNqNmdWWmdyK25odUJNdkJ6SWs4ZUovNDM4Y1ZNVlRJSzJyaDBwZVhiVDUwZ3EwNysyaHR2S1E=";
const TOKEN_URL = `https://www.gname.com/abuse/token/${TOKEN}`;
const CASE_NO = "GW2026120620097055";

function defaultForm(overrides: Partial<GnameSupplementFormState> = {}): GnameSupplementFormState {
	return {
		hasForm: true,
		statusCode: "9",
		statusLabel: "Submit Supplementary Materials",
		caseNo: CASE_NO,
		lx: "7",
		token: TOKEN.replace(/=+$/, ""),
		fileFields: [{ name: "zmwj", maxFiles: 8, acceptsPdf: true, required: true }],
		textFields: [],
		hiddenFields: { no: CASE_NO, lx: "7", token: TOKEN.replace(/=+$/, "") },
		...overrides,
	};
}

type SupplementCall =
	| { kind: "upload"; lx: string; fieldName: string; file: GnameUpload }
	| { kind: "post"; path: string; data: Record<string, unknown> };

function fakeSession(options: {
	form?: GnameSupplementFormState;
	upload?: (index: number, fieldName: string, file: GnameUpload) => GnameResponse;
	post?: (path: string, data: Record<string, unknown>) => GnameResponse;
} = {}) {
	const calls: SupplementCall[] = [];
	let uploads = 0;
	let closed = 0;
	const session: GnameSupplementSession = {
		readForm: async () => options.form ?? defaultForm(),
		upload: async (lx, fieldName, file) => {
			calls.push({ kind: "upload", lx, fieldName, file });
			const index = ++uploads;
			return options.upload ? options.upload(index, fieldName, file) : { code: 1, msg: "", data: { path: `/upload/lyts/20261207/${index}-${file.filename}`, uptoken: `tok-${index}` } };
		},
		post: async (path, data) => {
			calls.push({ kind: "post", path, data });
			return options.post ? options.post(path, data) : { code: 1, msg: "ok", data: CASE_NO };
		},
		close: async () => { closed++; },
	};
	return { calls, session, closed: () => closed };
}

const baseAnswer = {
	confirmationId: CASE_NO,
	reportedUrls: ["https://jdaram.com/gooll/gooll.html"],
	body: "Hello GNAME Trust & Safety,\n\nThis case is a drive-by exploit loader in a hidden 0x0 frame at https://jdaram.com/gooll/gooll.html (not phishing). See attached screenshots.",
	attachments: [
		{ filename: "recheck.png", mimeType: "image/png", content: PNG },
		{ filename: "website.mhtml", mimeType: "multipart/related", content: Buffer.from("mhtml") },
		{ filename: "capture.jpg", mimeType: "image/jpeg", content: PNG },
	],
	inboundMessages: [
		`Your abuse report case (No.${CASE_NO}) is being process as follows:\nYou can click the following link:\n${TOKEN_URL}\n`,
	],
};

describe("GNAME confirmation IDs and supplement token URLs", () => {
	test("extracts GNAME case numbers with parentheses, colons, spaces, and Chinese labels", () => {
		const extract = gnameProvider.inboundMail!.confirmationIds!;
		expect(extract(`Your abuse report case (No.${CASE_NO}) is being process as follows:`)).toEqual([CASE_NO]);
		expect(extract(`Case No.: ${CASE_NO}. Case (No.: GN2026120612345).`)).toEqual([CASE_NO, "GN2026120612345"]);
		expect(extract(`Case Number: ${CASE_NO}`)).toEqual([CASE_NO]);
		expect(extract(`案件回执编号：${CASE_NO}`)).toEqual([CASE_NO]);
		expect(extract(`案件回执编号${CASE_NO}`)).toEqual([CASE_NO]);
		expect(extract("No case identifier here.")).toEqual([]);
	});

	test("extracts and canonicalizes only GNAME's own /abuse/token/... links, taking the newest inbound message", () => {
		expect(gnameSupplementTokenUrl(`Open ${TOKEN_URL}.`)).toBe(TOKEN_URL);
		expect(gnameSupplementTokenUrl(`https://gname.com/us/abuse/token/${TOKEN.replace(/=$/, "%3D")}`)).toBe(TOKEN_URL);
		expect(gnameSupplementTokenUrl(`https://www.gname.com/zhcn/abuse/token/${TOKEN}`)).toBe(TOKEN_URL);
		// Reject lookalike hosts, HTTP, extra path segments, query strings, fragments, and short tokens.
		expect(gnameSupplementTokenUrl(`http://www.gname.com/abuse/token/${TOKEN}`)).toBeUndefined();
		expect(gnameSupplementTokenUrl(`https://www.gname.com.evil.example/abuse/token/${TOKEN}`)).toBeUndefined();
		expect(gnameSupplementTokenUrl(`https://www.gname.com/abuse/token/${TOKEN}/extra`)).toBeUndefined();
		expect(gnameSupplementTokenUrl(`https://www.gname.com/abuse/token/${TOKEN}?x=1`)).toBeUndefined();
		expect(gnameSupplementTokenUrl("https://www.gname.com/abuse/token/short")).toBeUndefined();

		const older = "https://www.gname.com/abuse/token/AAAAAAAAAAAAAAAAAAAA";
		const newer = TOKEN_URL;
		expect(gnameSupplementTokenUrlFromMessages(["Your complaint has been received.", `Old link ${older}`, `New link ${newer}`])).toBe(newer);
		expect(gnameSupplementTokenUrlFromMessages(["Your complaint has been received."])).toBeUndefined();
	});
});

describe("GNAME supplement PDF statement and text fitting", () => {
	test("renders a valid multi-page PDF safely even with Unicode punctuation, CJK, and long unbroken URLs", async () => {
		const longUrl = `https://jdaram.com/${"a".repeat(160)}`;
		const body = [
			"Hello GNAME — here is the evidence “quoted” with ‘apostrophes’ and 0×0 frame…",
			`Fullwidth punctuation：test！and CJK 证明文件 and long URL ${longUrl}`,
			...Array.from({ length: 80 }, (_, index) => `Line ${index + 1}: verified exploit frame hash 6934047abca5a1e0f789771df70e16fe18c5dcb88750cc6f37fae04e0552b152`),
		].join("\n");
		const bytes = await renderGnameStatementPdf(CASE_NO, body);
		expect(bytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
		const parsed = await PDFDocument.load(bytes);
		expect(parsed.getPageCount()).toBeGreaterThanOrEqual(2);
	});

	test("fits HTML-escaped text for `sm` without exceeding GNAME's byte limit", () => {
		const quoted = `"a&b" `.repeat(200);
		const fitted = fitGnameTextField(quoted, 1_000, true);
		expect(gnameDescriptionLength(fitted)).toBeLessThanOrEqual(1_000);
		expect(fitted.length).toBeGreaterThan(0);
	});
});

describe("GNAME supplement form submission", () => {
	test("uploads screenshots plus a PDF statement to `zmwj` when the form has no text field, marks before `lyts_bcxx`, and closes the session", async () => {
		const { calls, session, closed } = fakeSession();
		const openedUrls: string[] = [];
		const order: string[] = [];

		await submitGnameSupplement(baseAnswer, async () => { order.push(`marked after ${calls.length} calls`); }, {
			openSession: async (url) => { openedUrls.push(url); return session; },
			renderStatementPdf: async () => PDF,
		});

		expect(openedUrls).toEqual([TOKEN_URL]);
		expect(calls).toHaveLength(4);
		expect(calls.slice(0, 3)).toMatchObject([
			{ kind: "upload", lx: "7", fieldName: "zmwj", file: { filename: "recheck.png", mimeType: "image/png" } },
			{ kind: "upload", lx: "7", fieldName: "zmwj", file: { filename: "capture.jpg", mimeType: "image/jpeg" } },
			{ kind: "upload", lx: "7", fieldName: "zmwj", file: { filename: "supplement-statement.pdf", mimeType: "application/pdf" } },
		]);
		expect(calls[3]).toEqual({
			kind: "post",
			path: "/request/lyts_bcxx",
			data: {
				no: CASE_NO,
				lx: "7",
				token: TOKEN.replace(/=+$/, ""),
				files: {
					zmwj: [
						"/upload/lyts/20261207/1-recheck.png",
						"/upload/lyts/20261207/2-capture.jpg",
						"/upload/lyts/20261207/3-supplement-statement.pdf",
					],
				},
			},
		});
		expect(order).toEqual(["marked after 3 calls"]);
		expect(closed()).toBe(1);
	});

	test("uses `sm` and `pics` (wj=pics) directly when GNAME asks for description text and `ymjt` screenshots, without generating a redundant PDF", async () => {
		const { calls, session } = fakeSession({
			form: defaultForm({
				fileFields: [{ name: "ymjt", maxFiles: 5, acceptsPdf: false, required: true }],
				textFields: [{ name: "sm", maxLength: 1_000, required: true }],
			}),
		});
		let pdfRendered = false;
		await submitGnameSupplement({
			...baseAnswer,
			attachments: [
				{ filename: "shot.png", mimeType: "image/png", content: PNG },
				{ filename: "doc.pdf", mimeType: "application/pdf", content: PDF },
			],
		}, async () => {}, {
			openSession: async () => session,
			renderStatementPdf: async () => { pdfRendered = true; return PDF; },
		});

		expect(pdfRendered).toBeFalse();
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({ kind: "upload", lx: "7", fieldName: "pics", file: { filename: "shot.png", mimeType: "image/png" } });
		expect(calls[1]).toEqual({
			kind: "post",
			path: "/request/lyts_bcxx",
			data: {
				no: CASE_NO,
				lx: "7",
				token: TOKEN.replace(/=+$/, ""),
				files: {},
				pics: ["/upload/lyts/20261207/1-shot.png"],
				sm: baseAnswer.body,
			},
		});
	});

	test("on image-only `ymjt` supplement forms, renders PNG sheets AND also sends `sm` text + clickable `files.zmwj` PDF", async () => {
		const { calls, session } = fakeSession({
			form: defaultForm({
				fileFields: [{ name: "ymjt", maxFiles: 15, acceptsPdf: false, required: true }],
				textFields: [],
			}),
		});
		const hiddenFrame = {
			url: "https://www.jcz001.com/gooll/gooll.html",
			hiddenBy: "0×0 size",
			sha256: "5a7dad2cf378a319db7ea04e4ffc104d59d0ec2fdaa2165caad6c7a9b7e80975",
			size: 12357,
			signals: { platformGate: ["iPhone OS"], runsFetchedCode: true, stageUrls: ["https://i.982240.com/bc_v2.js"], dataUploads: [] },
			source: "eval(loader);",
		};
		let pdfCalled = false;
		let receivedSections = 0;
		let recordedAttachments: string[] = [];
		await submitGnameSupplement({
			...baseAnswer,
			caseUrl: "https://phishing.support/submissions/388671909719447475",
			attachments: [
				{ filename: "website.png", mimeType: "image/png", content: PNG },
				{ filename: "hidden-frame-5a7dad2cf378a319.json", mimeType: "application/json", content: Buffer.from(JSON.stringify(hiddenFrame)) },
			],
		}, async (attachments) => {
			recordedAttachments = (attachments ?? []).map((item) => item.filename);
		}, {
			openSession: async () => session,
			renderStatementPdf: async () => { pdfCalled = true; return PDF; },
			renderStatementPngs: async (_caseNo, _body, sections) => {
				receivedSections = sections.length;
				return [PNG, PNG];
			},
		});

		expect(pdfCalled).toBeTrue();
		expect(receivedSections).toBeGreaterThanOrEqual(2);
		expect(recordedAttachments).toEqual([
			"supplement-statement-1.png",
			"supplement-statement-2.png",
			"website.png",
			"supplement-statement.pdf",
		]);
		const uploads = calls.filter((call) => call.kind === "upload");
		expect(uploads.map((call) => [call.fieldName, call.file.filename])).toEqual([
			["pics", "supplement-statement-1.png"],
			["pics", "supplement-statement-2.png"],
			["pics", "website.png"],
			["zmwj", "supplement-statement.pdf"],
		]);
		const posts = calls.filter((call): call is Extract<SupplementCall, { kind: "post" }> => call.kind === "post");
		expect(posts).toHaveLength(1);
		expect(posts[0]!.data).toMatchObject({
			files: { zmwj: ["/upload/lyts/20261207/4-supplement-statement.pdf"] },
			sm: baseAnswer.body,
			pics: [
				"/upload/lyts/20261207/1-supplement-statement-1.png",
				"/upload/lyts/20261207/2-supplement-statement-2.png",
				"/upload/lyts/20261207/3-website.png",
			],
		});
	});

	test("on image-only `ymjt` forms, falls back cleanly to `pics`-only if GNAME refuses extra `sm`/`files.zmwj` fields", async () => {
		let postAttempt = 0;
		const { calls, session } = fakeSession({
			form: defaultForm({
				fileFields: [{ name: "ymjt", maxFiles: 15, acceptsPdf: false, required: true }],
				textFields: [],
			}),
			upload: (index, fieldName, file) => fieldName === "zmwj"
				? { code: -1, msg: "Unsupported file type for this form" }
				: { code: 1, msg: "", data: { path: `/upload/lyts/20261207/${index}-${file.filename}`, uptoken: `tok-${index}` } },
			post: (_path, data) => {
				postAttempt++;
				return data.sm ? { code: -1, msg: "Unexpected field sm" } : { code: 1, msg: "ok", data: CASE_NO };
			},
		});
		await submitGnameSupplement({
			...baseAnswer,
			attachments: [{ filename: "website.png", mimeType: "image/png", content: PNG }],
		}, async () => {}, {
			openSession: async () => session,
			renderStatementPdf: async () => PDF,
			renderStatementPngs: async () => [PNG],
		});

		expect(postAttempt).toBe(2);
		const posts = calls.filter((call): call is Extract<SupplementCall, { kind: "post" }> => call.kind === "post");
		expect(posts[0]!.data).toMatchObject({ sm: baseAnswer.body, files: {} });
		expect(posts[1]!.data).not.toHaveProperty("sm");
		expect(posts[1]!.data).toMatchObject({
			files: {},
			pics: [
				"/upload/lyts/20261207/1-supplement-statement-1.png",
				"/upload/lyts/20261207/2-website.png",
			],
		});
	});

	test("renderGnameStatementPngs produces real valid PNG bytes under GNAME's 2 MB limit", async () => {
		const pages = await renderGnameStatementPngs(CASE_NO, baseAnswer.body);
		expect(pages.length).toBe(1);
		expect(pages[0]!.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		expect(pages[0]!.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
	});

	test("caps uploads to `maxFiles` while preserving the statement PDF, and skips oversized images", async () => {
		const { calls, session } = fakeSession({
			form: defaultForm({
				fileFields: [{ name: "zmwj", maxFiles: 3, acceptsPdf: true, required: true }],
			}),
		});
		const oversized = Buffer.alloc(2 * 1024 * 1024 + 1, 1);
		await submitGnameSupplement({
			...baseAnswer,
			attachments: [
				{ filename: "too-big.png", mimeType: "image/png", content: oversized },
				{ filename: "s1.png", mimeType: "image/png", content: PNG },
				{ filename: "s2.png", mimeType: "image/png", content: PNG },
				{ filename: "s3.png", mimeType: "image/png", content: PNG },
			],
		}, async () => {}, {
			openSession: async () => session,
			renderStatementPdf: async () => PDF,
		});

		const uploadedNames = calls.filter((call) => call.kind === "upload").map((call) => call.file.filename);
		expect(uploadedNames).toEqual(["s1.png", "s2.png", "supplement-statement.pdf"]);
	});

	test("refuses cleanly before opening a browser or marking when no token URL is in inbound messages", async () => {
		let opened = false;
		let marked = false;
		await expect(submitGnameSupplement({ ...baseAnswer, inboundMessages: ["Case No.: GW2026120620097055 received."] }, async () => { marked = true; }, {
			openSession: async () => { opened = true; return fakeSession().session; },
		})).rejects.toBeInstanceOf(ProviderSubmissionRejectedError);
		expect(opened).toBeFalse();
		expect(marked).toBeFalse();
	});

	test("refuses cleanly when the case is no longer accepting supplements or the token belongs to another case", async () => {
		const closedCase = fakeSession({ form: defaultForm({ hasForm: false, statusCode: "2", statusLabel: "Completed" }) });
		let marked = false;
		await expect(submitGnameSupplement(baseAnswer, async () => { marked = true; }, { openSession: async () => closedCase.session }))
			.rejects.toBeInstanceOf(ProviderSubmissionRejectedError);
		expect(marked).toBeFalse();
		expect(closedCase.closed()).toBe(1);

		const wrongCase = fakeSession({ form: defaultForm({ caseNo: "GW9999999999999999" }) });
		await expect(submitGnameSupplement(baseAnswer, async () => { marked = true; }, { openSession: async () => wrongCase.session }))
			.rejects.toThrow("belongs to case GW9999999999999999");
		expect(marked).toBeFalse();
		expect(wrongCase.closed()).toBe(1);
	});

	test("a failed upload fails before marking (safe retry); a named refusal of `lyts_bcxx` is a rejection", async () => {
		const uploadFail = fakeSession({ upload: () => ({ code: -1, msg: "File too large" }) });
		let marked = false;
		await expect(submitGnameSupplement(baseAnswer, async () => { marked = true; }, { openSession: async () => uploadFail.session, renderStatementPdf: async () => PDF }))
			.rejects.toThrow("upload (recheck.png) failed");
		expect(marked).toBeFalse();
		expect(uploadFail.calls.some((call) => call.kind === "post")).toBeFalse();
		expect(uploadFail.closed()).toBe(1);

		const refused = fakeSession({ post: () => ({ code: -1, msg: "Supplement expired" }) });
		await expect(submitGnameSupplement(baseAnswer, async () => { marked = true; }, { openSession: async () => refused.session, renderStatementPdf: async () => PDF }))
			.rejects.toBeInstanceOf(ProviderSubmissionRejectedError);
		expect(marked).toBeTrue();
		expect(refused.closed()).toBe(1);
	});
});
