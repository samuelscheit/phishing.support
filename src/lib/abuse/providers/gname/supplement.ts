import { getBrowser } from "../../../browser";
import { buildTechnicalEvidenceSections, renderStatementPdf, renderStatementPngPages, type StatementSection } from "../../../evidence/statement_render";
import { asRecord } from "../../../util/values";
import { ProviderSubmissionRejectedError, type DecisionAnswer, type ProviderSubmittedAttachment } from "../submission_contracts";
import { GNAME_PROVIDER } from "./definition";
import { gnameDescriptionLength } from "./payload";
import { gnameFailure, gnameSucceeded, postOnGnamePage, uploadOnGnamePage, type GnameResponse, type GnameUpload } from "./submission";

/** GNAME's supplement form accepts JPG/PNG up to 2 MB and PDF up to 10 MB (page tip, 2026-12-07). */
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_STATEMENT_PNG_PAGES = 4;
const DEFAULT_MAX_FILES = 8;
/** Status code `9` on `/abuse/token/...` (`_data.tszt`) means "Submit Supplementary Materials". */
const SUPPLEMENT_STATUS_CODE = "9";

const GNAME_TOKEN_URL_CANDIDATE = /https:\/\/(?:www\.)?gname\.com\/(?:(?:us|zhcn)\/)?abuse\/token\/[^\s<>'"`]+/gi;
const GNAME_TOKEN_PATH = /^(?:\/(?:us|zhcn))?\/abuse\/token\/([A-Za-z0-9+/_-]{16,512}={0,2})$/;

export type GnameSupplementFileField = {
	name: string;
	maxFiles: number;
	acceptsPdf: boolean;
	required: boolean;
};

export type GnameSupplementTextField = {
	name: string;
	maxLength: number;
	required: boolean;
};

export type GnameSupplementFormState = {
	hasForm: boolean;
	statusCode: string;
	statusLabel: string;
	caseNo: string;
	lx: string;
	token: string;
	fileFields: GnameSupplementFileField[];
	textFields: GnameSupplementTextField[];
	hiddenFields: Record<string, string>;
};

export type GnameSupplementSession = {
	readForm(): Promise<GnameSupplementFormState>;
	upload(lx: string, fieldName: string, file: GnameUpload): Promise<GnameResponse>;
	post(path: string, data: Record<string, unknown>): Promise<GnameResponse>;
	close(): Promise<void>;
};

export type GnameSupplementDependencies = {
	openSession?: (tokenUrl: string) => Promise<GnameSupplementSession>;
	renderStatementPdf?: (caseNo: string, body: string, sections?: readonly StatementSection[]) => Promise<Buffer>;
	renderStatementPngs?: (caseNo: string, body: string, sections: readonly StatementSection[], maxPages: number) => Promise<Buffer[]>;
};

/**
 * Extract the canonical `https://www.gname.com/abuse/token/<token>` URL from
 * one GNAME notification body, accepting only GNAME's own origin and strict
 * base64-like token paths. Returns the last valid match in `text`.
 */
export function gnameSupplementTokenUrl(text: string): string | undefined {
	let matched: string | undefined;
	for (const candidate of text.match(GNAME_TOKEN_URL_CANDIDATE) ?? []) {
		const cleaned = candidate.replace(/[),.;!?]+$/, "");
		let parsed: URL;
		try {
			parsed = new URL(cleaned);
		} catch {
			continue;
		}
		if (parsed.protocol !== "https:") continue;
		const host = parsed.hostname.toLowerCase();
		if (host !== "www.gname.com" && host !== "gname.com") continue;
		if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) continue;
		const decodedPath = parsed.pathname.replace(/%3d/gi, "=");
		const token = GNAME_TOKEN_PATH.exec(decodedPath)?.[1];
		if (!token) continue;
		matched = `${GNAME_PROVIDER.origin}/abuse/token/${token}`;
	}
	return matched;
}

/** The newest valid GNAME supplement link across a route's inbound messages (oldest first). */
export function gnameSupplementTokenUrlFromMessages(messages: readonly string[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const url = gnameSupplementTokenUrl(messages[index]!);
		if (url) return url;
	}
	return undefined;
}

/**
 * Render the written follow-up explanation (plus any structured technical
 * evidence sections) as a clean multi-page PDF for GNAME supplement forms
 * that offer a PDF-accepting upload (`zmwj`) and no text box.
 */
export async function renderGnameStatementPdf(caseNo: string, body: string, sections?: readonly StatementSection[]): Promise<Buffer> {
	return renderStatementPdf({
		title: `Supplemental Abuse Evidence - Case ${caseNo}`,
		subtitle: "Verified abuse evidence · phishing.support",
		body,
		...(sections?.length ? { sections } : {}),
	});
}

/**
 * Render the written follow-up explanation (plus any structured technical
 * evidence sections) as readable PNG evidence sheets for GNAME supplement
 * forms that only accept images (`ymjt`, `data-lx="1"`) and have no text box
 * or PDF upload field.
 */
export async function renderGnameStatementPngs(
	caseNo: string,
	body: string,
	sections: readonly StatementSection[] = [],
	maxPages = MAX_STATEMENT_PNG_PAGES,
): Promise<Buffer[]> {
	return renderStatementPngPages(
		{
			title: `Supplemental Abuse Evidence - Case ${caseNo}`,
			subtitle: "Verified abuse evidence · phishing.support",
			body,
			...(sections.length ? { sections } : {}),
		},
		{ maxPages, maxBytesPerPage: GNAME_PROVIDER.evidence.maximumBytes },
	);
}

/** Fit plain text into a GNAME text field, honouring HTML-escaped byte limits on `sm`. */
export function fitGnameTextField(text: string, maxLength: number, htmlEscaped: boolean): string {
	const trimmed = text.trim();
	if (!htmlEscaped) return [...trimmed].slice(0, maxLength).join("");
	if (gnameDescriptionLength(trimmed) <= maxLength) return trimmed;
	let out = "";
	for (const character of trimmed) {
		if (gnameDescriptionLength(out + character) > maxLength) break;
		out += character;
	}
	return out.trimEnd();
}

/** Open GNAME's `/abuse/token/...` page in a Fabric browser over reporting egress. */
async function openGnameSupplementSession(tokenUrl: string): Promise<GnameSupplementSession> {
	const browser = await getBrowser("reporting");
	try {
		const page = await browser.defaultBrowserContext().newPage();
		await page.goto(tokenUrl, { waitUntil: "networkidle2", timeout: 60_000 });
		return {
			readForm: async () => page.evaluate((defaultMaxFiles) => {
				const root = document.querySelector("#tsxx");
				const data = (window as unknown as { _data?: Record<string, unknown> })._data ?? {};
				const valueOf = (selector: string) => (root?.querySelector(selector) as HTMLInputElement | null)?.value?.trim() ?? "";
				const caseNo = valueOf('input[name="no"]') || String(data.no ?? "").trim();
				const lx = valueOf('input[name="lx"]') || String(data.tslx ?? "").trim();
				const token = valueOf('input[name="token"]');
				const fileNames = new Set<string>();
				const fileFields: GnameSupplementFileField[] = [];
				if (root) {
					for (const button of Array.from(root.querySelectorAll(".shuangc"))) {
						const container = button.closest(".layui-input-block") ?? button.parentElement;
						const input = container?.querySelector("input[name]");
						const name = input?.getAttribute("name")?.trim();
						if (!name || fileNames.has(name)) continue;
						fileNames.add(name);
						const sl = Number.parseInt(button.getAttribute("data-sl") ?? "", 10);
						fileFields.push({
							name,
							maxFiles: Number.isSafeInteger(sl) && sl > 0 ? sl : defaultMaxFiles,
							acceptsPdf: button.getAttribute("data-lx") !== "1",
							required: Boolean(input?.hasAttribute("required") || input?.getAttribute("lay-verify")?.includes("required")),
						});
					}
				}
				const textFields: GnameSupplementTextField[] = [];
				const hiddenFields: Record<string, string> = {};
				if (root) {
					for (const element of Array.from(root.querySelectorAll("input[name], textarea[name]"))) {
						const name = element.getAttribute("name")?.trim();
						if (!name || name === "xieyi" || fileNames.has(name)) continue;
						if (element.tagName === "INPUT") {
							const type = (element.getAttribute("type") ?? "text").toLowerCase();
							if (type === "hidden") {
								hiddenFields[name] = (element as HTMLInputElement).value ?? "";
								continue;
							}
							if (["checkbox", "radio", "file", "submit", "button"].includes(type)) continue;
						}
						const maxLen = Number.parseInt(element.getAttribute("maxlength") ?? "", 10);
						textFields.push({
							name,
							maxLength: Number.isSafeInteger(maxLen) && maxLen > 0 ? maxLen : 1_000,
							required: Boolean(element.hasAttribute("required") || element.getAttribute("lay-verify")?.includes("required")),
						});
					}
				}
				return {
					hasForm: Boolean(root),
					statusCode: String(data.tszt ?? "").trim(),
					statusLabel: String(data.tsztstr ?? "").trim(),
					caseNo,
					lx,
					token,
					fileFields,
					textFields,
					hiddenFields,
				};
			}, DEFAULT_MAX_FILES),
			upload: (lx, fieldName, file) => uploadOnGnamePage(page, lx, fieldName, file),
			post: (path, data) => postOnGnamePage(page, path, data),
			close: () => browser.close().catch(() => undefined),
		};
	} catch (error) {
		await browser.close().catch(() => undefined);
		throw error;
	}
}

function acceptSupplementFile(file: DecisionAnswer["attachments"][number], acceptsPdf: boolean): boolean {
	if ((GNAME_PROVIDER.evidence.acceptedMimeTypes as readonly string[]).includes(file.mimeType)) {
		return file.content.byteLength > 0 && file.content.byteLength <= GNAME_PROVIDER.evidence.maximumBytes;
	}
	if (acceptsPdf && file.mimeType === "application/pdf") {
		return file.content.byteLength > 0 && file.content.byteLength <= MAX_PDF_BYTES;
	}
	return false;
}

/**
 * Answer a GNAME supplement-material request through the per-case token URL
 * from GNAME's notification email (`/abuse/token/<token>` -> `/request/lyts_upfile2`
 * + `/request/lyts_bcxx`). No slider or email code is required because the
 * token URL authenticates the complainant.
 */
export async function submitGnameSupplement(
	answer: DecisionAnswer,
	markSending: (attachments?: ReadonlyArray<ProviderSubmittedAttachment>) => Promise<void>,
	dependencies: GnameSupplementDependencies = {},
): Promise<void> {
	const tokenUrl = gnameSupplementTokenUrlFromMessages(answer.inboundMessages ?? []);
	if (!tokenUrl) {
		throw new ProviderSubmissionRejectedError("GNAME's supplement form requires the token link from GNAME's email, and this route has none.");
	}
	const session = await (dependencies.openSession ?? openGnameSupplementSession)(tokenUrl);
	try {
		const form = await session.readForm();
		if (!form.hasForm || !form.token || !form.caseNo || !form.lx || (form.statusCode && form.statusCode !== SUPPLEMENT_STATUS_CODE)) {
			throw new ProviderSubmissionRejectedError(`GNAME case ${answer.confirmationId} is not accepting supplementary materials (${form.statusLabel || form.statusCode || "form unavailable"}).`);
		}
		if (form.caseNo.toUpperCase() !== answer.confirmationId.toUpperCase()) {
			throw new ProviderSubmissionRejectedError(`GNAME supplement link belongs to case ${form.caseNo}, not ${answer.confirmationId}.`);
		}

		const filledTextFields: Record<string, string> = {};
		let hasDescriptionField = false;
		for (const field of form.textFields) {
			if (field.name === "wzdz") {
				const url = answer.reportedUrls[0]?.trim() ?? "";
				if (url) filledTextFields[field.name] = fitGnameTextField(url, field.maxLength, false);
				else if (field.required) throw new Error("GNAME's supplement form requires a URL (wzdz), and the report has none.");
				continue;
			}
			const fitted = fitGnameTextField(answer.body, field.maxLength, field.name === "sm");
			if (!fitted && field.required) throw new Error(`GNAME's supplement form requires text for ${field.name}, and the answer is empty.`);
			if (fitted) {
				filledTextFields[field.name] = fitted;
				hasDescriptionField = true;
			}
		}

		const technicalSections = buildTechnicalEvidenceSections({
			...(answer.caseUrl ? { caseUrl: answer.caseUrl } : {}),
			observedUrls: answer.reportedUrls,
			attachments: answer.attachments,
		});
		const hasPdfField = form.fileFields.some((field) => field.acceptsPdf);
		const isImageOnlyForm = !hasDescriptionField && !hasPdfField && form.fileFields.length > 0;
		let statementPdf: DecisionAnswer["attachments"][number] | undefined;
		let statementPngs: DecisionAnswer["attachments"][number][] = [];
		if (!hasDescriptionField && answer.body.trim()) {
			if (hasPdfField || isImageOnlyForm) {
				const bytes = await (dependencies.renderStatementPdf ?? renderGnameStatementPdf)(form.caseNo, answer.body, technicalSections);
				if (bytes.byteLength > 0 && bytes.byteLength <= MAX_PDF_BYTES) {
					statementPdf = { filename: "supplement-statement.pdf", mimeType: "application/pdf", content: bytes };
				}
			}
			if (isImageOnlyForm) {
				const primaryImageField = form.fileFields[0]!;
				const maxStatementPages = Math.min(MAX_STATEMENT_PNG_PAGES, Math.max(1, primaryImageField.maxFiles - 1 || 1));
				const pages = await (dependencies.renderStatementPngs ?? renderGnameStatementPngs)(form.caseNo, answer.body, technicalSections, maxStatementPages);
				statementPngs = pages
					.filter((bytes) => bytes.byteLength > 0 && bytes.byteLength <= GNAME_PROVIDER.evidence.maximumBytes)
					.map((content, index) => ({
						filename: `supplement-statement-${index + 1}.png`,
						mimeType: "image/png",
						content,
					}));
			}
		}

		const uploadedFiles: Record<string, string[]> = {};
		const uploadedPics: string[] = [];
		const uploadedAttachments: ProviderSubmittedAttachment[] = [];
		let statementAttached = false;

		for (const field of form.fileFields) {
			const eligible = answer.attachments.filter((file) => acceptSupplementFile(file, field.acceptsPdf));
			const attachPdf = Boolean(statementPdf && field.acceptsPdf && !statementAttached);
			const attachPngs = Boolean(!attachPdf && statementPngs.length > 0 && !statementAttached);
			let selected: Array<DecisionAnswer["attachments"][number]>;
			if (attachPdf) {
				selected = [...eligible.slice(0, Math.max(0, field.maxFiles - 1)), statementPdf!];
				statementAttached = true;
			} else if (attachPngs) {
				// Place rendered statement/evidence sheets first so image-only reviewers immediately see the explanation and IOCs.
				const pngLimit = Math.min(statementPngs.length, eligible.length > 0 ? Math.max(1, field.maxFiles - 1) : field.maxFiles);
				const chosenStatements = statementPngs.slice(0, pngLimit);
				selected = [...chosenStatements, ...eligible.slice(0, Math.max(0, field.maxFiles - chosenStatements.length))];
				statementAttached = true;
			} else {
				selected = eligible.slice(0, field.maxFiles);
			}

			if (field.required && selected.length === 0) {
				throw new Error(`GNAME's supplement form requires an accepted evidence file for ${field.name}, and the answer has none.`);
			}
			if (selected.length === 0) continue;

			// Matches lyts.js: `ymjt` uploads under `wj=pics` into `data.pics`; other fields upload under `wj=<name>` into `data.files[<name>]`.
			const wj = field.name === "ymjt" ? "pics" : field.name;
			const paths: string[] = [];
			for (const file of selected) {
				const uploaded = await session.upload(form.lx, wj, {
					filename: file.filename,
					mimeType: file.mimeType,
					base64: file.content.toString("base64"),
				});
				const path = asRecord(uploaded.data)?.path;
				if (!gnameSucceeded(uploaded) || typeof path !== "string" || !path) {
					throw new Error(`GNAME supplement file upload (${file.filename}) failed: ${gnameFailure(uploaded)}`);
				}
				paths.push(path);
				uploadedAttachments.push(file);
			}
			if (field.name === "ymjt") uploadedPics.push(...paths);
			else uploadedFiles[field.name] = paths;
		}

		const hasUploads = uploadedPics.length > 0 || Object.keys(uploadedFiles).length > 0;
		if (!hasUploads && Object.keys(filledTextFields).length === 0) {
			throw new Error("GNAME's supplement form had no accepted fields or evidence to submit.");
		}

		const baseBody: Record<string, unknown> = {
			...form.hiddenFields,
			no: form.caseNo,
			lx: form.lx,
			token: form.token,
			files: uploadedFiles,
			...(uploadedPics.length > 0 ? { pics: uploadedPics } : {}),
			...filledTextFields,
		};

		// On image-only (`ymjt`) supplement forms, GNAME's UI hides `sm` and `zmwj`, making links in PNGs
		// non-clickable. Best-effort upload the clickable-link PDF under `zmwj` and include `sm` text in
		// `lyts_bcxx`, falling back cleanly to `baseBody` (`pics` only) if GNAME refuses the extra fields.
		let enrichedBody: Record<string, unknown> | undefined;
		if (isImageOnlyForm && answer.body.trim()) {
			const extraSm = fitGnameTextField(answer.body, GNAME_PROVIDER.maximumDescriptionLength, true);
			let extraZmwjPath: string | undefined;
			if (statementPdf) {
				const pdfUpload = await session.upload(form.lx, "zmwj", {
					filename: statementPdf.filename,
					mimeType: statementPdf.mimeType,
					base64: statementPdf.content.toString("base64"),
				}).catch(() => undefined);
				const path = pdfUpload && gnameSucceeded(pdfUpload) ? asRecord(pdfUpload.data)?.path : undefined;
				if (typeof path === "string" && path) {
					extraZmwjPath = path;
					uploadedAttachments.push(statementPdf);
				}
			}
			if (extraSm || extraZmwjPath) {
				enrichedBody = {
					...baseBody,
					...(extraZmwjPath ? { files: { ...uploadedFiles, zmwj: [extraZmwjPath] } } : {}),
					...(extraSm ? { sm: extraSm } : {}),
				};
			}
		}

		await markSending(uploadedAttachments);
		let submitted = await session.post("/request/lyts_bcxx", enrichedBody ?? baseBody);
		if (!gnameSucceeded(submitted) && enrichedBody) {
			submitted = await session.post("/request/lyts_bcxx", baseBody);
		}
		if (!gnameSucceeded(submitted)) {
			throw new ProviderSubmissionRejectedError(`GNAME refused the supplement: ${gnameFailure(submitted)}`);
		}
	} finally {
		await session.close();
	}
}
