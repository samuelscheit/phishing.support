import { isIP } from "node:net";
import { websiteReportSubject } from "@/lib/abuse/persistence/reports";

import type { ReporterMetadata } from "../http/reporter_headers";
import type { WriteGuard } from "../db/guard";
import { AbuseRepository, type CreatedAbuseReport } from "./repository";
import { decodeImageEvidence, normalizeAbuseTarget, normalizeObservedUrl, type DecodedEvidence, type NormalizedAbuseTarget, type ValidatedAbuseReportRequest } from "./contracts";
import { AbuseInputError, isPublicIp } from "./security/security";
import { setInvestigationStatus } from "../investigation/status";
import { enqueueRedirectorWatch } from "./origin/redirector_watch";
import { queueCaseSiteLinks } from "../campaign/queue";
import { websiteSite } from "../website/info/site";
import type { ReportableWebsiteFinding, WebsiteHiddenFrame, WebsiteOfferedDownload } from "../website/types";
import type { PasteCommand } from "../malware/paste_commands";
import { isProvenExtensionStealer } from "../malware/download_inspection";
import type { InvestigationJobPayload } from "../investigation/payload";
import type { CapturedNetworkRequest, ExfiltrationBackend, ExfiltrationCanaries } from "../exfiltration/types";
import { hashStableJson, sha256Hex, stableJson } from "../util/hash";
import { RetractedSiteError } from "./persistence/retraction";
import type { LicenseVerificationResult } from "../license_verification/types";
import { licenseVerificationEvidenceAttachment } from "../license_verification/report";

const MAX_REPORT_DESCRIPTION_LENGTH = 30_000;
/** Netcraft's documented raw-message limit, which is also the strictest mail-evidence consumer. */
export const MAX_REPORTED_EMAIL_BYTES = 20 * 1024 * 1024;

/** The abuse target that stands for the reported phishing message itself. */
const EMAIL_MESSAGE_TARGET = "phishing-email";

type SubmissionReportBase = {
	submissionId: bigint;
	/** The analyst's explanation, or captured-evidence fallback, for the allegation. */
	analysisText: string;
	reporter: ReporterMetadata;
};

export type ConfirmedWebsiteAbuse = SubmissionReportBase & {
	/**
	 * The captured and classified page first, then the URLs on the same host
	 * that led to it (redirects and the pages whose links were followed). They
	 * all belong to one reported site.
	 */
	urls: string[];
	/** The User-Agent the capture presented; the report's reviewer sends it to see the page as the capture did. */
	userAgent?: string;
	/**
	 * Screenshots of the captured pages, the classified page first, then the
	 * pages of its flow that led to it in visit order.
	 */
	screenshots?: ReadonlyArray<{ filename: string; png: Buffer }>;
	finding: ReportableWebsiteFinding;
	/** Commands the page tells visitors to paste; the investigation fetches their payloads. */
	pasteCommands?: readonly PasteCommand[];
	/**
	 * A drive-by finding's hidden frame: its source is attached, and the
	 * investigation fetches the stages its loader loads as the browser the
	 * frame was served to.
	 */
	hiddenFrame?: WebsiteHiddenFrame;
	/** The file a malware page offers, with its static inspection; attached so a provider can check it. */
	offeredDownload?: WebsiteOfferedDownload;
	/**
	 * The visit's network traffic, when it saw the synthetic values sent to
	 * another site: kept with the report, and each data drop reported at its
	 * own host by the investigation; for a site another case's report covers,
	 * by this case's job against that report.
	 */
	visitCapture?: { canaries: ExfiltrationCanaries; requests: CapturedNetworkRequest[]; backends: ExfiltrationBackend[] };
	/** The impersonated brand's own official site; providers want the real brand linked. */
	legalBrandUrl?: string;
	/** Confirmed regulator/corporate license impersonation evidence to attach alongside the primary report. */
	licenseVerification?: LicenseVerificationResult;
};

export type ConfirmedEmailPhishing = SubmissionReportBase & {
	assertCurrent?: WriteGuard;
	/** Recipient-redacted RFC 822 source. It is evidence for every mail route. */
	redactedEml: string;
	/** Public IP of the first external Received hop, when the headers prove one. */
	sendingIp?: string;
	/** Optional rendered screenshot of the message body. */
	screenshotPng?: Buffer;
};

function reportDescription(analysisText: string): string {
	const description = analysisText.trim().slice(0, MAX_REPORT_DESCRIPTION_LENGTH);
	if (!description) throw new Error("A confirmed phishing report requires analysis evidence.");
	return description;
}

async function screenshotEvidence(filename: string, png: Buffer | undefined): Promise<DecodedEvidence[]> {
	if (!png?.byteLength) return [];
	// A capture that does not decode as the PNG it claims is supplementary
	// evidence only; the report proceeds without it.
	try {
		return [await decodeImageEvidence({ filename, mimeType: "image/png", base64: png.toString("base64") })];
	} catch (error) {
		if (error instanceof AbuseInputError) return [];
		throw error;
	}
}

function target(ordinal: number, value: string, observedUrls: string[] = []): NormalizedAbuseTarget {
	return { ordinal, originalInput: value, originalInputs: [value], ...normalizeAbuseTarget(value), observedUrls };
}

function submissionRequest(params: {
	submissionId: bigint;
	allegationCategory?: ValidatedAbuseReportRequest["allegationCategory"];
	description: string;
	targets: NormalizedAbuseTarget[];
	evidence: DecodedEvidence[];
	source: Record<string, unknown>;
	legalBrandUrl?: string;
	reportedUserAgent?: string;
}): ValidatedAbuseReportRequest {
	const observedUrls = params.targets
		.filter((item) => item.observedUrls.length > 0)
		.map((item) => ({ target: item.normalizedTarget, urls: item.observedUrls }));
	return {
		originalRequest: { submissionId: params.submissionId.toString(), ...params.source },
		targets: params.targets,
		allegationCategory: params.allegationCategory ?? "phishing",
		description: params.description,
		observedUrls,
		...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
		...(params.reportedUserAgent ? { reportedUserAgent: params.reportedUserAgent } : {}),
		evidence: params.evidence,
		requestPayloadHash: hashStableJson({
			submissionId: params.submissionId.toString(),
			targets: params.targets.map(({ normalizedTarget, targetType, observedUrls: urls }) => ({ normalizedTarget, targetType, urls })),
			description: params.description,
			...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
			evidence: params.evidence.map(({ filename, mimeType, sha256 }) => ({ filename, mimeType, sha256 })),
		}),
	};
}

/**
 * The hidden frame of a drive-by finding as a provider can check it: its URL,
 * why no visitor sees it, the hash and source of its document as received,
 * what it loaded and sent, and what its code was found to do.
 */
function hiddenFrameEvidence(frame: WebsiteHiddenFrame): DecodedEvidence {
	const { ref: _ref, ...evidence } = frame;
	const buffer = Buffer.from(JSON.stringify(evidence, null, 2), "utf8");
	return { filename: `hidden-frame-${frame.sha256.slice(0, 16)}.json`, mimeType: "application/json", buffer, sha256: sha256Hex(buffer) };
}

/** The offered file's inspection as a provider can check it: where it came from, its hash, and what its code does. */
function offeredDownloadEvidence(download: WebsiteOfferedDownload): DecodedEvidence {
	const buffer = Buffer.from(JSON.stringify(download, null, 2), "utf8");
	return { filename: `offered-download-${download.sha256.slice(0, 16)}.json`, mimeType: "application/json", buffer, sha256: sha256Hex(buffer) };
}

/**
 * Build the website report: the captured site's host, with its URLs as
 * observed evidence. On a shared host the URLs name the one tenant reported.
 */
async function buildWebsiteAbuseRequest(params: ConfirmedWebsiteAbuse): Promise<ValidatedAbuseReportRequest> {
	const observedUrls = [...new Set(params.urls.map((url) => normalizeObservedUrl(url.trim())))];
	if (new Set(observedUrls.map(websiteSite)).size !== 1) throw new Error("A website report covers the URLs of exactly one captured site.");
	return submissionRequest({
		submissionId: params.submissionId,
		allegationCategory: params.finding.finding,
		description: reportDescription(params.analysisText),
		targets: [target(0, new URL(observedUrls[0]!).hostname, observedUrls)],
		evidence: [
			...(await Promise.all((params.screenshots ?? []).map(({ filename, png }) => screenshotEvidence(filename, png)))).flat(),
			...(params.hiddenFrame ? [hiddenFrameEvidence(params.hiddenFrame)] : []),
			...(params.offeredDownload ? [offeredDownloadEvidence(params.offeredDownload)] : []),
			...(params.licenseVerification?.impersonationConfirmed
				? [licenseVerificationEvidenceAttachment({ targetDomain: new URL(observedUrls[0]!).hostname, primaryUrl: observedUrls[0], result: params.licenseVerification })]
				: []),
		],
		source: { kind: "website", urls: params.urls },
		...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
		...(params.userAgent ? { reportedUserAgent: params.userAgent } : {}),
	});
}

/**
 * Build the email report. The message itself is always a target so that
 * mail-aware providers receive it; the sending IP becomes a second target
 * whose resolver-derived abuse contact receives the redacted source.
 */
async function buildEmailPhishingRequest(params: ConfirmedEmailPhishing): Promise<ValidatedAbuseReportRequest> {
	const eml = Buffer.from(params.redactedEml, "utf-8");
	if (eml.byteLength === 0) throw new Error("A confirmed email report requires the redacted message source.");
	const targets: NormalizedAbuseTarget[] = [{
		ordinal: 0,
		originalInput: EMAIL_MESSAGE_TARGET,
		originalInputs: [EMAIL_MESSAGE_TARGET],
		normalizedTarget: EMAIL_MESSAGE_TARGET,
		targetType: "email",
		observedUrls: [],
	}];
	if (params.sendingIp && isIP(params.sendingIp) && isPublicIp(params.sendingIp)) targets.push(target(1, params.sendingIp));
	return submissionRequest({
		submissionId: params.submissionId,
		description: reportDescription(params.analysisText),
		targets,
		evidence: [
			{ filename: "phishing-email.eml", mimeType: "message/rfc822", buffer: eml, sha256: sha256Hex(eml) },
			...await screenshotEvidence("phishing-email.png", params.screenshotPng),
		],
		source: { kind: "email", sendingIp: params.sendingIp ?? null },
	});
}

/**
 * Accept one confirmed site of a case into the reporting aggregate. The report
 * is held in `investigating` while its evidence is collected (command
 * payloads, the controlled form probe, linked payload-host reports); providers
 * are contacted only once that investigation releases it. A successful return
 * means the durable report and its investigation job exist, or that another
 * case's open report of the site now names this case (`joined`).
 */
export async function reportConfirmedWebsiteAbuse(params: ConfirmedWebsiteAbuse): Promise<CreatedAbuseReport> {
	const payload: InvestigationJobPayload = {
		submissionId: params.submissionId.toString(),
		pageUrl: params.urls[0]!,
		finding: params.finding,
		pasteCommands: (params.pasteCommands ?? []).map(({ shown, payloadUrls, interpreters }) => ({ shown, payloadUrls, interpreters })),
		...(params.hiddenFrame ? {
			exploitLoader: {
				frameUrl: params.hiddenFrame.url,
				userAgent: params.hiddenFrame.userAgent,
				stageUrls: params.hiddenFrame.signals.stageUrls,
				dataUploads: params.hiddenFrame.signals.dataUploads,
			},
		} : {}),
		// A file the page's script built (blob:) has no host to fetch it from or report.
		...(params.offeredDownload && /^https?:\/\//i.test(params.offeredDownload.url) ? {
			offeredDownload: (() => {
				const { inspection } = params.offeredDownload;
				const provenExtensionStealer = isProvenExtensionStealer(inspection);
				const inspectionSignals = Object.keys(inspection.signals);
				const inspectionEndpoints = inspection.endpoints.slice(0, 10);
				return {
					url: params.offeredDownload.url,
					userAgent: params.offeredDownload.userAgent,
					pageUrl: params.offeredDownload.pageUrl,
					fileName: params.offeredDownload.fileName,
					...(inspection.browserExtension?.extensionId ? { extensionId: inspection.browserExtension.extensionId } : {}),
					...(provenExtensionStealer ? { provenExtensionStealer: true } : {}),
					...(inspection.browserExtension?.name ? { extensionName: inspection.browserExtension.name } : {}),
					...(inspectionSignals.length ? { inspectionSignals } : {}),
					...(inspectionEndpoints.length ? { inspectionEndpoints } : {}),
				};
			})(),
		} : {}),
		...(params.visitCapture?.backends.length ? { dataDrops: params.visitCapture.backends } : {}),
	};
	const created = await AbuseRepository.createReport({
		request: await buildWebsiteAbuseRequest(params),
		reporter: params.reporter,
		submissionId: params.submissionId,
		subject: websiteReportSubject(params.urls[0]!),
		investigation: { payload },
	});
	if (created.created && params.visitCapture) {
		const { canaries, requests, backends } = params.visitCapture;
		await AbuseRepository.saveArtifact({
			reportId: created.reportId,
			name: "exfiltration-network-capture.json",
			kind: "exfiltration_network_capture",
			mimeType: "application/json",
			buffer: Buffer.from(stableJson({ version: 2, pageUrl: params.urls[0]!, canaries, requests, backends }), "utf8"),
			metadata: { pageUrl: params.urls[0]!, requestCount: requests.length, backendCount: backends.length },
		});
	}
	if (created.joined) {
		// The joined report is not held for this case, but what only its visit saw is still reported against it:
		// the redirector its page was reached through and the data drops its traffic shows.
		await AbuseRepository.enqueueJobOnce({
			jobType: "investigate_joined_case",
			reportId: created.reportId,
			payload,
			dedupeKey: `investigate-joined:${params.submissionId.toString()}:${created.reportId.toString()}`,
		});
		// No report of its own resolves for it, so the joined site is linked into its campaign by this case's evidence now.
		await queueCaseSiteLinks(params.submissionId);
	}
	if (created.created || created.joined) await setInvestigationStatus(params.submissionId, { status: "queued", updatedAt: new Date().toISOString() });
	// A joined report gets this case's redirector watched too: another lure of the same kit.
	await enqueueRedirectorWatch(created.reportId, params.submissionId, params.urls[0]!);
	return created;
}

/**
 * Report a confirmed phishing email: the message to the mail providers and
 * its sending address to that network's abuse contact. A sending address in a
 * site group an operator found legitimate is left out; the message is
 * reported all the same.
 */
export async function reportConfirmedEmailPhishing(params: ConfirmedEmailPhishing): Promise<CreatedAbuseReport> {
	const report = async (confirmed: ConfirmedEmailPhishing) => AbuseRepository.createReport({
		request: await buildEmailPhishingRequest(confirmed), reporter: confirmed.reporter, submissionId: confirmed.submissionId, assertCurrent: confirmed.assertCurrent,
	});
	try {
		return await report(params);
	} catch (error) {
		if (!(error instanceof RetractedSiteError) || !("siteGroup" in error.block) || !params.sendingIp) throw error;
		const { sendingIp: _blocked, ...withoutSender } = params;
		return report(withoutSender);
	}
}
