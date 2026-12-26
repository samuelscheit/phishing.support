import { ArtifactsEntity } from "../db/entities/artifacts";
import { getDb } from "../db";
import { writeBlob } from "../db/blobs";
import { parseJsonRecord } from "../util/values";
import type { MailAttempt } from "./attempt";
import { SubmissionsEntity } from "../db/entities/submissions";
import { runStreamedAnalysisRun, type AnalysisClient } from "../analysis/run";
import { simpleParser } from "mailparser";
import { analyzeHeaders, getAddressesText, getMailImage, getMailWebsiteUrls } from "./parse";
import { getInfo } from "../website/info/info";
import { cleanPrivateInformation } from "./redaction";
import * as toon from "@toon-format/toon";
import { reportConfirmedEmailPhishing } from "../abuse/submission_reports";
import { handOffMailLinks, saveMailLinks, type CreateMailWebsite } from "./links";
import { defaultReasoning, defaultResponseModel } from "../openai/client";
import { isOwnServiceUrl, serviceIdentity } from "../network/service_identity";
import type { ReporterMetadata } from "../http/reporter_headers";
import { hasPermanentClientHttpStatus, isLlmRateLimited, WAITING_FOR_AI_RATE_LIMIT_INFO } from "../openai/rate_limit";
import { errorText } from "../util/error_text";
import { emitStep } from "../website/visit/progress";

const MAX_MAIL_HEADER_FIELD_CHARS = 2_000;
const MAX_MAIL_TEXT_CHARS = 30_000;
const MAX_MAIL_HTML_EXCERPT_CHARS = 12_000;
const MAX_MAIL_URLS = 100;
const MAX_MAIL_URL_CHARS = 500;
const MAX_MAIL_ANALYSIS_CHARS = 24_000;
const MAX_MAIL_METADATA_STRING_CHARS = 1_000;
const MAX_MAIL_METADATA_ARRAY_ITEMS = 25;
const MAX_MAIL_METADATA_DEPTH = 6;
const MAX_MAIL_HEADERS_CHARS = 12_000;
const MAX_MAIL_WHOIS_CHARS = 8_000;
/** Hard upper bound on any serialized email LLM prompt so oversized messages never exceed the model context window. */
export const MAX_MAIL_PROMPT_CHARS = 80_000;

function truncateText(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const suffix = "\n...[truncated]";
	return maxChars <= suffix.length ? value.slice(0, maxChars) : `${value.slice(0, maxChars - suffix.length)}${suffix}`;
}

/** Strips bulky inline base64 data URIs and giant `<style>` blocks before slicing HTML for the LLM. */
function compactHtmlForPrompt(html: string): string {
	return html
		.replace(/data:[^;\s"'<>]+;base64,[A-Za-z0-9+/=\s]{64,}/gi, "data:[base64-omitted]")
		.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (match, inner: string) => (inner.length >= 500 ? "<style>[omitted]</style>" : match));
}

/** Recursively bounds strings, array lengths, and nesting depth of arbitrary header/WHOIS metadata. */
function boundStructuredValue(value: unknown, options: { maxString: number; maxArray: number; maxDepth: number }, depth = 0): unknown {
	if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return value;
	if (typeof value === "string") return truncateText(value, options.maxString);
	if (typeof value === "bigint") return value.toString();
	if (value instanceof Date) return value.toISOString();
	if (depth >= options.maxDepth) return "[truncated]";
	if (Array.isArray(value)) {
		const kept = value.slice(0, options.maxArray).map((item) => boundStructuredValue(item, options, depth + 1));
		if (value.length > options.maxArray) kept.push(`[+${value.length - options.maxArray} more]`);
		return kept;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		const bounded: Record<string, unknown> = {};
		for (const [key, entry] of entries.slice(0, 60)) {
			if (entry === undefined) continue;
			bounded[key] = boundStructuredValue(entry, options, depth + 1);
		}
		if (entries.length > 60) bounded._truncated_keys = entries.length - 60;
		return bounded;
	}
	return truncateText(String(value), options.maxString);
}

function boundEncodedSection(value: unknown, maxChars: number, options: { maxString: number; maxArray: number; maxDepth: number }): unknown {
	if (value === undefined || value === null) return undefined;
	const bounded = boundStructuredValue(value, options);
	const encoded = toon.encode(bounded);
	if (encoded.length <= maxChars) return bounded;
	return truncateText(encoded, maxChars);
}

/**
 * Bounded TOON representation of an email for both the free-form analysis and
 * classification prompts. Caps headers, body text, HTML excerpt, URL list,
 * WHOIS metadata, prior analysis, and total prompt length so giant emails
 * (e.g. inline base64 attachments or huge Received/RDAP chains) never overflow
 * the model's context window.
 */
export function buildMailEvidence(mail: MailData, analysisText?: string): string {
	const urls = getMailWebsiteUrls(mail);
	const payload = {
		date: mail.date,
		from: truncateText(mail.from, MAX_MAIL_HEADER_FIELD_CHARS),
		to: mail.to ? truncateText(mail.to, MAX_MAIL_HEADER_FIELD_CHARS) : undefined,
		cc: mail.cc ? truncateText(mail.cc, MAX_MAIL_HEADER_FIELD_CHARS) : undefined,
		bcc: mail.bcc ? truncateText(mail.bcc, MAX_MAIL_HEADER_FIELD_CHARS) : undefined,
		subject: truncateText(mail.subject, MAX_MAIL_HEADER_FIELD_CHARS),
		text: truncateText(mail.text, MAX_MAIL_TEXT_CHARS),
		html_excerpt: truncateText(compactHtmlForPrompt(mail.html), MAX_MAIL_HTML_EXCERPT_CHARS),
		urls: urls.slice(0, MAX_MAIL_URLS).map((url) => truncateText(url, MAX_MAIL_URL_CHARS)),
		...(urls.length > MAX_MAIL_URLS ? { urls_omitted: urls.length - MAX_MAIL_URLS } : {}),
		headers: boundEncodedSection(mail.headers, MAX_MAIL_HEADERS_CHARS, {
			maxString: MAX_MAIL_METADATA_STRING_CHARS,
			maxArray: MAX_MAIL_METADATA_ARRAY_ITEMS,
			maxDepth: MAX_MAIL_METADATA_DEPTH,
		}),
		whois: boundEncodedSection(mail.whois, MAX_MAIL_WHOIS_CHARS, {
			maxString: 500,
			maxArray: 20,
			maxDepth: 5,
		}),
		analysis: analysisText ? truncateText(analysisText, MAX_MAIL_ANALYSIS_CHARS) : undefined,
	};
	return truncateText(toon.encode(payload), MAX_MAIL_PROMPT_CHARS);
}

export type ParseMailDependencies = {
	getInfo?: typeof getInfo;
};

export async function parseMail(eml: string | Buffer, dependencies: ParseMailDependencies = {}) {
	const parsedMail = await simpleParser(eml, {});

	const headers = analyzeHeaders(parsedMail.headerLines.map((x) => x.line).join("\n"));

	let whois = undefined;

	if (headers.routing.originatingIp || headers.routing.originatingServer) {
		try {
			whois = await (dependencies.getInfo ?? getInfo)(headers.routing.originatingIp || headers.routing.originatingServer!);
		} catch (error) {
			console.error("Failed to get WHOIS info for mail origin:", error, headers.routing);
		}
	}

	return {
		eml: eml.toString(),
		date: parsedMail.date?.getTime() || Date.now(),
		from: getAddressesText(parsedMail.from),
		from_object: parsedMail.from?.value[0],
		to: getAddressesText(parsedMail.to),
		to_object: Array.isArray(parsedMail.to) ? parsedMail.to[0].value[0] : parsedMail.to?.value[0],
		cc: getAddressesText(parsedMail.cc),
		bcc: getAddressesText(parsedMail.bcc),
		subject: parsedMail.subject || "",
		text: (parsedMail.text || "")
			.replaceAll(/(\r?\n)+/g, "\n")
			.replaceAll(/\n/g, " ")
			.trim(),
		html: parsedMail.html || "",
		headers: {
			...headers,
			routing: {
				...headers.routing,
			},
		},
		whois,
	};
}

export type MailData = Awaited<ReturnType<typeof parseMail>>;

const ANALYSIS_SYSTEM_PROMPT = `You are an expert email phishing analyst. Your task is to determine whether the email below is phishing, malicious, or legitimate.

Your analysis must include:
1) Brand impersonation check
	- does it mimic a known company/service?
	- Does the used email domain match the official domain of that brand? Use web search to verify.
2) Link analysis:
	- List every URL found.
	- For each: visible text vs actual URL (if available), domain reputation cues, lookalikes/typos, URL shorteners, redirects, unusual paths (use web search to follow links)
	- Identify the “primary action” the email tries to push.
3) Sender authenticity checks (based on headers if provided):
	- SPF, DKIM, DMARC results and alignment
	- Return-Path vs From mismatch
	- Reply-To mismatch
	- Received chain anomalies, unusual sending IP/ASN or geolocation (if inferable)
4) Content red flags:
	- credential collection, payment request, QR codes, fake invoices, “verify account”, “unusual activity”, etc.`;

const CLASSIFICATION_SYSTEM_PROMPT = `Classify the email from the supplied evidence.
- "phishing": the email is phishing, credential theft, payment fraud, delivery-scam abuse, malicious, or strongly impersonates a trusted brand. A phishing email forwarded with a note asking to take it down is "phishing", judged by the forwarded email.
- "takedown_request": the email is no such lure itself but a person writing to ${serviceIdentity.name} (or forwarding their abuse report) to ask for sites it names to be reported, taken down, or blocklisted, for example a list of scam, fake-bank, or phishing domains with the reporter's evidence.
- "benign": only when the evidence supports a legitimate/benign email that is neither.
Do not treat SPF/DKIM/DMARC pass as proof of legitimacy when the authenticated domain itself is unrelated to the impersonated brand.
For "takedown_request", list in takedownSites every site the person asks to be taken down, as the http(s) URL the email gives for it (https://<domain>/ for a domain named without one), and none of the registries, articles, or other sources cited as evidence. Otherwise leave takedownSites empty. Provide no other text.`;

/** What the mail is: a lure to report, a person's request to take down the sites it names, or neither. */
export type MailVerdict = { verdict: "phishing" } | { verdict: "takedown_request"; sites: string[] } | { verdict: "benign" };

/**
 * The sites a takedown request names, as pages to visit: each candidate the
 * classifier read from the mail, kept only when its host is written in the
 * mail (a model never adds a site of its own), once each, never our own.
 */
export function requestedSites(mail: Pick<MailData, "html" | "text" | "subject">, candidates: readonly string[]): string[] {
	const written = `${mail.subject}\n${mail.text}\n${mail.html}`.toLowerCase();
	const sites = new Set<string>();
	for (const candidate of candidates) {
		const raw = candidate.trim();
		const parsed = URL.canParse(raw) ? new URL(raw) : URL.canParse(`https://${raw}`) ? new URL(`https://${raw}`) : undefined;
		if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname.includes(".")) continue;
		if (!written.includes(parsed.hostname.replace(/^www\./, "")) || isOwnServiceUrl(parsed.toString())) continue;
		sites.add(parsed.toString());
	}
	return [...sites];
}

export type MailAnalysisDependencies = {
	analysisClient?: AnalysisClient;
	/** Renders the mail for its screenshot. */
	renderMail?: typeof getMailImage;
	createWebsite?: CreateMailWebsite;
	signal?: AbortSignal;
};

type MailWork = MailAnalysisDependencies & { attempt: MailAttempt };

/** Register each public artifact only with the current lease. The input itself is never served. */
async function collectEvidenceArtifacts(submissionId: bigint, mail: MailData, { attempt, renderMail = getMailImage }: MailWork): Promise<Buffer | undefined> {
	const stored = await ArtifactsEntity.listForSubmission(submissionId);
	const db = await getDb();
	const save = (name: string, kind: string, mimeType: string, bytes: Buffer) => {
		attempt.assertCurrent();
		const blob = writeBlob(bytes);
		db.transaction((tx) => {
			attempt.assertCurrent(tx);
			ArtifactsEntity.registerBlob(tx, { submissionId, name, kind, mimeType, ...blob });
		}, { behavior: "immediate" });
	};
	if (!stored.some((file) => file.kind === "eml")) {
		save("mail.eml", "eml", "message/rfc822", Buffer.from(mail.eml));
	}
	const screenshot = stored.find((file) => file.kind === "screenshot");
	if (screenshot) return (await ArtifactsEntity.get(screenshot.id))?.blob;
	attempt.assertCurrent();
	// Rendering is supplementary, but failing to commit evidence or losing the lease must stop processing.
	const bytes = await renderMail(mail).catch(() => undefined);
	if (bytes) save("mail.png", "screenshot", "image/png", bytes);
	return bytes;
}

async function modelStep(params: Parameters<typeof runStreamedAnalysisRun>[0], work: MailWork): Promise<string> {
	const { attempt, analysisClient, signal } = work;
	attempt.assertCurrent();
	const completed = attempt.completed(params.analysisKind);
	if (completed !== undefined) return completed;
	const { result } = await runStreamedAnalysisRun(params, {
		client: analysisClient, signal, assertCurrent: attempt.assertCurrent,
		onCreated: (tx, runId) => attempt.recordRun(tx, params.analysisKind, runId),
	});
	return result.output_text;
}

/** The first model run: a free-form web-searching analysis of the mail. */
async function runMailAnalysis(submissionId: bigint, mail: MailData, work: MailWork): Promise<string> {
	return modelStep({
		submissionId,
		analysisKind: "analysis",
		options: {
			model: defaultResponseModel,
			input: [
				{ role: "system", content: ANALYSIS_SYSTEM_PROMPT },
				{ role: "user", content: `analyze this email:\n${buildMailEvidence(mail)}` },
			],
			reasoning: defaultReasoning,
			tools: [{ type: "web_search" }],
			stream: true,
		},
	}, work);
}

/** The second model run: a strict verdict derived from the mail and the analysis. */
async function classifyMail(submissionId: bigint, mail: MailData, analysisText: string, work: MailWork): Promise<MailVerdict> {
	const output = await modelStep({
		submissionId,
		analysisKind: "classification",
		options: {
			stream: true,
			model: defaultResponseModel,
			input: [
				{ role: "system", content: CLASSIFICATION_SYSTEM_PROMPT },
				{ role: "user", content: `Evidence:\n${buildMailEvidence(mail, analysisText)}` },
			],
			text: {
				format: {
					type: "json_schema",
					name: "MailVerdict",
					schema: {
						type: "object",
						properties: {
							verdict: { type: "string", enum: ["phishing", "takedown_request", "benign"] },
							takedownSites: { type: "array", items: { type: "string" } },
						},
						required: ["verdict", "takedownSites"],
						additionalProperties: false,
					},
					strict: true,
				},
				verbosity: "low",
			},
		},
	}, work);
	const { verdict, takedownSites } = parseJsonRecord(output) ?? {};
	if (verdict === "phishing" || verdict === "benign") return { verdict };
	if (verdict === "takedown_request" && Array.isArray(takedownSites)) {
		return { verdict, sites: requestedSites(mail, takedownSites.filter((site): site is string => typeof site === "string")) };
	}
	throw Object.assign(new Error(`Failed to classify email: ${output}`), { retryable: false });
}

/** The reporter's metadata the case was submitted with. */
async function caseReporter(submissionId: bigint): Promise<ReporterMetadata> {
	const submission = await SubmissionsEntity.get(submissionId);
	return {
		reporterIp: submission?.reporterIp ?? undefined,
		reporterCountry: submission?.reporterCountry ?? undefined,
		reporterHeaders: submission?.reporterHeaders ?? undefined,
	};
}

/** Once the report exists, recovery only has to finish the saved link handoffs. */
export async function finishReportedMail(submissionId: bigint, mail: MailData, work: MailWork) {
	const linked = await handOffMailLinks({ mail, submissionId, reporter: await caseReporter(submissionId), ...work });
	await saveMailLinks(submissionId, mail, linked, true, work.attempt);
}

export async function analyzeMail(emlContent: string | Buffer, submissionId: bigint, work: MailWork) {
	const { attempt } = work;
	const assertCurrent = attempt.assertCurrent;
	try {
		attempt.assertCurrent();
		const mail = cleanPrivateInformation(await parseMail(emlContent));
		await emitStep(submissionId, "start", 0);
		await SubmissionsEntity.update(submissionId, { status: "running", info: null, data: { kind: "email", email: mail } }, assertCurrent);
		const screenshotPng = await collectEvidenceArtifacts(submissionId, mail, work);

		await emitStep(submissionId, "analysis_run", 30);
		const analysisText = await runMailAnalysis(submissionId, mail, work);
		await emitStep(submissionId, "structured_response", 70);
		const classified = await classifyMail(submissionId, mail, analysisText, work);
		attempt.assertCurrent();

		if (classified.verdict === "phishing") {
			await emitStep(submissionId, "reporting", 90);
			attempt.beginLinks(getMailWebsiteUrls(mail).filter((url) => !isOwnServiceUrl(url)), true);
			await reportConfirmedEmailPhishing({
				submissionId, analysisText, redactedEml: mail.eml, sendingIp: mail.headers.routing.originatingIp,
				screenshotPng, reporter: await caseReporter(submissionId), assertCurrent,
			});
			await finishReportedMail(submissionId, mail, work);
		} else if (classified.verdict === "takedown_request" && classified.sites.length) {
			await emitStep(submissionId, "reporting", 90);
			const linked = await handOffMailLinks({ submissionId, mail, urls: classified.sites, reporter: await caseReporter(submissionId), ...work });
			await saveMailLinks(submissionId, mail, linked, false, attempt);
		} else {
			await SubmissionsEntity.update(submissionId, { status: "invalid" }, assertCurrent);
		}
		// Header addresses identify the message, never a verified subscriber. Opt-in updates observe the saved case.
		await emitStep(submissionId, "completed", 100);
	} catch (error) {
		attempt.assertCurrent();
		if (isLlmRateLimited(error)) {
			await SubmissionsEntity.update(submissionId, { status: "queued", info: WAITING_FOR_AI_RATE_LIMIT_INFO }, assertCurrent);
		} else if (hasPermanentClientHttpStatus(error)) {
			throw Object.assign(new Error(errorText(error), { cause: error }), { retryable: false });
		}
		// The worker owns retry, interruption and terminal failure. A failed write is never a completed job.
		throw error;
	}
}
