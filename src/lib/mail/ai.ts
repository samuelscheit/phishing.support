import { ArtifactsEntity } from "../db/entities/artifacts";
import { SubmissionsEntity } from "../db/entities/submissions";
import { runStreamedAnalysisRun, type AnalysisClient } from "../analysis/run";
import { simpleParser } from "mailparser";
import { analyzeHeaders, getAddressesText, getMailImage, getMailWebsiteUrls } from "./parse";
import { getInfo } from "../website/info/info";
import { cleanPrivateInformation, isServiceAddress } from "./redaction";
import * as toon from "@toon-format/toon";
import { reportConfirmedEmailPhishing } from "../abuse/submission_reports";
import { smtpReturnPath, smtpSender, smtpTransport } from "./config";
import { createWebsiteSubmission } from "../submissions/website";
import { fairKeyOfCaseId } from "../website/visit_queue/queue";
import { defaultReasoning, defaultResponseModel } from "../openai/client";
import { isOwnServiceUrl, serviceIdentity } from "../network/service_identity";
import { errorText } from "../util/error_text";
import type { EmailSubmissionData } from "../db/schema";
import type { ReporterMetadata } from "../http/reporter_headers";
import { emitStep } from "../website/visit/progress";

function buildMailEvidence(mail: MailData, analysisText?: string) {
	return toon.encode({
		from: mail.from,
		subject: mail.subject,
		text: mail.text,
		html_excerpt: mail.html.slice(0, 12000),
		urls: getMailWebsiteUrls(mail),
		headers: mail.headers,
		whois: mail.whois,
		analysis: analysisText || undefined,
	});
}

export type ParseMailDependencies = {
	getInfo?: typeof getInfo;
};

export async function parseMail(eml: string, dependencies: ParseMailDependencies = {}) {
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
		eml,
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

/**
 * Every page a confirmed phishing mail links to, or every site a takedown
 * request names (`urls`), is analyzed and, if confirmed, reported as its own
 * website. The returned links name the case each one landed in, so the email
 * case can show where its links went.
 */
export async function handOffMailLinks(params: {
	mail: MailData;
	submissionId: bigint;
	reporter: ReporterMetadata;
	/** The pages to open cases for: every page the mail links to by default. */
	urls?: readonly string[];
	createWebsite?: typeof createWebsiteSubmission;
}): Promise<NonNullable<EmailSubmissionData["linkedWebsites"]>> {
	const createWebsite = params.createWebsite ?? createWebsiteSubmission;
	const linked: NonNullable<EmailSubmissionData["linkedWebsites"]> = [];
	// The email's links count against the share of whoever sent the email in.
	const fairKey = await fairKeyOfCaseId(params.submissionId);
	// Keep IP/country for geo-targeting, but drop the uploader's browser headers:
	// the browser used to submit an email is not the environment a victim opens its links in.
	const { reporterHeaders: _omittedHeaders, ...emailReporter } = params.reporter;
	for (const url of params.urls ?? getMailWebsiteUrls(params.mail)) {
		if (isOwnServiceUrl(url)) continue;
		try {
			const { id } = await createWebsite({ url, source: `email:${params.submissionId.toString()}`, ...emailReporter, fairKey });
			linked.push({ url, submissionId: id.toString() });
		} catch (error) {
			console.error(`Failed to open a website case for ${url} linked from email ${params.submissionId.toString()}:`, error);
		}
	}
	return linked;
}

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
	createWebsite?: typeof createWebsiteSubmission;
};

type ReporterNotification = { subject: string; body: string };

/**
 * The mail screenshot and the raw EML are evidence artifacts. A re-run reuses
 * the stored screenshot instead of re-rendering the mail; a fresh run renders
 * it (best effort, since a missing screenshot must not block analysis) and
 * stores both.
 */
async function collectEvidenceArtifacts(submissionId: bigint, mail: MailData, reuseEvidenceArtifacts: boolean, renderMail: typeof getMailImage): Promise<Buffer | undefined> {
	if (reuseEvidenceArtifacts) {
		const stored = (await ArtifactsEntity.listForSubmission(submissionId)).find((artifact) => artifact.kind === "screenshot");
		return stored ? (await ArtifactsEntity.get(stored.id))?.blob : undefined;
	}

	let screenshotPng: Buffer | undefined;
	try {
		screenshotPng = await renderMail(mail);
		await ArtifactsEntity.saveBuffer({
			submissionId,
			name: "mail.png",
			kind: "screenshot",
			mimeType: "image/png",
			buffer: screenshotPng,
		});
	} catch {
		// Screenshot generation is supplementary evidence and must not block analysis.
	}

	await ArtifactsEntity.saveBuffer({
		submissionId,
		name: "mail.eml",
		kind: "eml",
		mimeType: "message/rfc822",
		buffer: Buffer.from(mail.eml, "utf-8"),
	});
	return screenshotPng;
}

/** The first model run: a free-form web-searching analysis of the mail. */
async function runMailAnalysis(submissionId: bigint, mail: MailData, client: AnalysisClient | undefined): Promise<string> {
	const { result } = await runStreamedAnalysisRun({
		submissionId,
		analysisKind: "analysis",
		options: {
			model: defaultResponseModel,
			input: [
				{ role: "system", content: ANALYSIS_SYSTEM_PROMPT },
				{ role: "user", content: `analyze this email:\n${toon.encode({ ...mail, eml: undefined })}` },
			],
			reasoning: defaultReasoning,
			tools: [{ type: "web_search" }],
			stream: true,
		},
	}, { client });
	return result.output_text;
}

/** The second model run: a strict verdict derived from the mail and the analysis. */
async function classifyMail(submissionId: bigint, mail: MailData, analysisText: string, client: AnalysisClient | undefined): Promise<MailVerdict> {
	const { result } = await runStreamedAnalysisRun({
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
	}, { client });
	const { verdict, takedownSites } = result.output_parsed || ({} as { verdict?: unknown; takedownSites?: unknown });
	if (verdict === "phishing" || verdict === "benign") return { verdict };
	if (verdict === "takedown_request" && Array.isArray(takedownSites)) {
		return { verdict, sites: requestedSites(mail, takedownSites.filter((site): site is string => typeof site === "string")) };
	}
	throw new Error(`Failed to classify email: ${result.output_text}`);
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

/** Files the provider reports and opens a case for every linked website. */
async function reportConfirmedPhishing(params: { submissionId: bigint; mail: MailData; analysisText: string; screenshotPng?: Buffer; createWebsite?: typeof createWebsiteSubmission }) {
	const { submissionId, mail } = params;
	const reporter = await caseReporter(submissionId);
	await reportConfirmedEmailPhishing({
		submissionId,
		analysisText: params.analysisText,
		redactedEml: mail.eml,
		sendingIp: mail.headers.routing.originatingIp,
		screenshotPng: params.screenshotPng,
		reporter,
	});
	const linkedWebsites = await handOffMailLinks({ mail, submissionId, reporter, ...(params.createWebsite ? { createWebsite: params.createWebsite } : {}) });
	await SubmissionsEntity.update(submissionId, { status: "reported", info: undefined, data: { kind: "email", email: { ...mail, linkedWebsites } } });
}

/**
 * A person's request to take down the sites it names: the mail itself is no
 * lure, so nothing is reported from it; each site is opened as its own case,
 * which visits it and reports what its page confirms. The email case is
 * collected into those cases.
 */
async function collectTakedownRequest(params: { submissionId: bigint; mail: MailData; sites: readonly string[]; createWebsite?: typeof createWebsiteSubmission }): Promise<NonNullable<EmailSubmissionData["linkedWebsites"]>> {
	const { submissionId, mail, sites } = params;
	const linkedWebsites = await handOffMailLinks({ mail, submissionId, reporter: await caseReporter(submissionId), urls: sites, ...(params.createWebsite ? { createWebsite: params.createWebsite } : {}) });
	await SubmissionsEntity.update(submissionId, {
		status: linkedWebsites.length ? "collected" : "failed",
		info: linkedWebsites.length
			? `A request to take down ${linkedWebsites.length === 1 ? "the site it names" : `the ${linkedWebsites.length} sites it names`}, not a phishing mail itself: each site is visited and judged in its own case, which reports what its page confirms.`
			: "A request to take down the sites it names, but no case could be opened for them; retry to open them again.",
		data: { kind: "email", email: { ...mail, linkedWebsites } },
	});
	return linkedWebsites;
}

function reporterNotification(verdict: MailVerdict["verdict"], mail: MailData, submissionId: bigint, linkedWebsites: NonNullable<EmailSubmissionData["linkedWebsites"]> = []): ReporterNotification {
	const date = mail.date ? new Date(mail.date).toLocaleString("en-US", { timeZone: "UTC" }) : undefined;
	const submissionSubject = `"${mail.from_object?.name || mail.from_object?.address || mail.subject}" ${date ? "from " + date : ""}`;

	if (verdict === "takedown_request") {
		return {
			subject: `Sites Received - ${submissionSubject}`,
			body: [
				`Thank you very much for your report!`,
				"",
				`Each site you asked us to take down is now visited and analyzed in its own case, and reported to the providers responsible for it once its page confirms phishing or fraud:`,
				...linkedWebsites.map(({ url, submissionId: caseId }) => `- ${url}: ${serviceIdentity.url}/submissions/${caseId}`),
				"",
				`Your request: ${serviceIdentity.url}/submissions/${submissionId}`,
				"",
				`Thank you for helping to combat phishing!`,
				`Your ${serviceIdentity.name} Team`,
			].join("\n"),
		};
	}

	if (verdict === "phishing") {
		return {
			subject: `Phishing Reported - ${submissionSubject}`,
			body: [
				`Thank you very much for your report!`,
				"",
				`We have analyzed the email you provided and determined that it is indeed a phishing attempt.`,
				"",
				`Your submission is being reported to the email providers and hosting services involved.`,
				`You can follow each report at: ${serviceIdentity.url}/submissions/${submissionId}`,
				"",
				`Thank you for helping to combat phishing!`,
				`Your ${serviceIdentity.name} Team`,
			].join("\n"),
		};
	}

	return {
		subject: `Not Phishing - ${submissionSubject}`,
		body: [
			`Thank you for your report. We analyzed the email you provided and determined that it is not a phishing attempt.`,
			"",
			`As a result, we have marked this submission as invalid.`,
			`You can view details at: ${serviceIdentity.url}/submissions/${submissionId}`,
			"",
			`If you believe this is an error, please feel free to reach out to us at ${serviceIdentity.mailbox}.`,
			"",
			`Thank you for helping to combat phishing!`,
			`Your ${serviceIdentity.name} Team`,
		].join("\n"),
	};
}

/** Tells the reporter the verdict. Best effort: a failed notification must not fail the analysis. */
async function notifyReporter(submissionId: bigint, to: string | undefined, { subject, body }: ReporterNotification) {
	try {
		const from = `${serviceIdentity.name} <${smtpSender()}>`;
		console.log(`Sending reporter notification email to ${to} from ${from} for submission ${submissionId}. Subject: ${subject} Body: ${body}`);
		if (to) await smtpTransport()?.sendMail({ from, to, subject, text: body, envelope: { from: smtpReturnPath(), to: [to] } });
	} catch (err) {
		console.error("Failed to send reporter notification email:", err);
	}
}

export async function analyzeMail(emlContent: string, stream_id: bigint, options: {
	reuseEvidenceArtifacts?: boolean;
	/** A retry of a case judged not phishing: the reporter heard that verdict already, so only a changed one is sent. */
	reporterToldNotPhishing?: boolean;
} = {}, dependencies: MailAnalysisDependencies = {}) {
	try {
		const originalMail = await parseMail(emlContent);
		const mail = cleanPrivateInformation(originalMail);

		await emitStep(stream_id, "start", 0);
		await SubmissionsEntity.update(stream_id, { status: "running", data: { kind: "email", email: mail } });

		const screenshotPng = await collectEvidenceArtifacts(stream_id, mail, options.reuseEvidenceArtifacts ?? false, dependencies.renderMail ?? getMailImage);

		await emitStep(stream_id, "analysis_run", 30);
		const analysisText = await runMailAnalysis(stream_id, mail, dependencies.analysisClient);

		await emitStep(stream_id, "structured_response", 70);
		const classified = await classifyMail(stream_id, mail, analysisText, dependencies.analysisClient);
		const createWebsite = dependencies.createWebsite ? { createWebsite: dependencies.createWebsite } : {};

		// A takedown request naming no site we can visit is judged as the mail it is.
		let verdict: MailVerdict["verdict"] = classified.verdict;
		let linkedWebsites: NonNullable<EmailSubmissionData["linkedWebsites"]> = [];
		if (classified.verdict === "phishing") {
			await emitStep(stream_id, "reporting", 90);
			await reportConfirmedPhishing({ submissionId: stream_id, mail, analysisText, screenshotPng, ...createWebsite });
		} else if (classified.verdict === "takedown_request" && classified.sites.length) {
			await emitStep(stream_id, "reporting", 90);
			linkedWebsites = await collectTakedownRequest({ submissionId: stream_id, mail, sites: classified.sites, ...createWebsite });
		} else {
			verdict = "benign";
			await SubmissionsEntity.update(stream_id, { status: "invalid" });
		}

		// A mail addressed to the service itself has no reporter mailbox to answer.
		const reporterAddress = originalMail.to_object?.address;
		const to = reporterAddress && !isServiceAddress(reporterAddress) ? reporterAddress : undefined;
		if (verdict !== "benign" || !options.reporterToldNotPhishing) await notifyReporter(stream_id, to, reporterNotification(verdict, mail, stream_id, linkedWebsites));

		await emitStep(stream_id, "completed", 100);
	} catch (error) {
		console.error("Email analysis failed:", error);
		await SubmissionsEntity.update(stream_id, { status: "failed", info: errorText(error) });
		await emitStep(stream_id, "failed", 100);
	}
}
