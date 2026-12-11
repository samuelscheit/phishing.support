import type { LinkedBrand } from "../abuse/linked_host_report";
import { createMalwareProofHoldState, malwareProofPayloadFromEvidence, nextMalwareProofCheckDelayMs, payloadHasMaliciousProof, type MalwareProofPayload } from "../abuse/approval/malware_proof";
import { isPopularSite, loadPopularDomains, type PopularDomains } from "../abuse/origin/popular_domains";
import { reportRedirectors, type RedirectorPayloadSummary } from "../abuse/origin/redirector_report";
import { AbuseRepository } from "../abuse/repository";
import { errorText } from "../util/error_text";
import { downloadPipelineConfigFromEnvironment, investigateSample, type DownloadPipelineConfig } from "../exfiltration/downloads/pipeline";
import { submitSampleToEset } from "../exfiltration/downloads/eset";
import type { MalwareBazaarDeliveryMethod } from "../exfiltration/downloads/malwarebazaar";
import { lookupUrlhaus, submitToUrlhaus } from "../exfiltration/downloads/urlhaus";
import { awaitVirusTotalVerdict, lookupVirusTotalUrl, submitVirusTotalUrl } from "../exfiltration/downloads/virustotal";
import { enrichBackendIdentity } from "../exfiltration/identity";
import { reportExfiltrationBackend } from "../exfiltration/reporting";
import type { ExfiltrationBackend } from "../exfiltration/types";
import { analyzeExtensionArchive } from "../malware/download_inspection";
import { downloaderUserAgent, fetchPayload, type FetchedPayload } from "../malware/payload_fetch";
import { extensionIdFromCrx, isOfficialExtensionStoreCrxUrl } from "../malware/extension_id";
import { payloadEvidence, payloadVerdictSentence, type PayloadEvidence } from "../malware/payload_evidence";
import { reportDataDrop, reportPayloadHost, type PayloadDelivery } from "../malware/payload_host_report";
import type { ReporterMetadata } from "../http/reporter_headers";
import { normalizePublicHttpUrl } from "../abuse/security/security";
import { defangCommand } from "../malware/defang";
import { isOwnServiceUrl, serviceIdentity } from "../network/service_identity";
import { asRecord } from "../util/values";
import { isSameWebsite } from "../website/info/site";
import type { InvestigationJobPayload } from "./payload";
import { setInvestigationStatus } from "./status";
import { SubmissionsEntity } from "../db/entities/submissions";
import { isPageHop, routePage } from "../website/visit/capture_files";
import { websiteRoutes } from "../website/routes";
import { pageScreenshots } from "../website/analysis/evidence";
import { unlessRetractedSite } from "../abuse/persistence/retraction";
import { thirdPartyServiceOf, thirdPartyServicePhrase } from "../network/third_party_services";

/** Payloads fetched per case: a command's few, plus an exploit loader's stages. */
const MAX_PAYLOADS = 12;

export type InvestigationDependencies = {
	fetchPayload(url: string, userAgent: string, signal?: AbortSignal): Promise<FetchedPayload>;
	pipelineConfig(): DownloadPipelineConfig;
	investigateSample: typeof investigateSample;
	awaitVerdict: typeof awaitVirusTotalVerdict;
	lookupVirusTotalUrl?: typeof lookupVirusTotalUrl;
	submitVirusTotalUrl?: typeof submitVirusTotalUrl;
	lookupUrlhaus?: typeof lookupUrlhaus;
	submitToUrlhaus?: typeof submitToUrlhaus;
	submitToEset?: typeof submitSampleToEset;
	reportPayloadHost: typeof reportPayloadHost;
	reportDataDrop: typeof reportDataDrop;
	reportRedirectors: typeof reportRedirectors;
	loadPopularDomains: () => Promise<PopularDomains>;
	/** Name the bot, webhook, or host behind a data drop from its own API, where it has one. */
	enrich(backend: ExfiltrationBackend, signal?: AbortSignal): Promise<ExfiltrationBackend>;
	reportBackend: typeof reportExfiltrationBackend;
	now(): Date;
};

function defaultDependencies(): InvestigationDependencies {
	return {
		fetchPayload: (url, userAgent, signal) => fetchPayload(url, userAgent, signal ? { signal } : {}),
		pipelineConfig: () => downloadPipelineConfigFromEnvironment(),
		investigateSample,
		awaitVerdict: awaitVirusTotalVerdict,
		lookupVirusTotalUrl,
		submitVirusTotalUrl,
		lookupUrlhaus,
		submitToUrlhaus,
		submitToEset: submitSampleToEset,
		reportPayloadHost,
		reportDataDrop,
		reportRedirectors,
		loadPopularDomains,
		enrich: (backend, signal) => enrichBackendIdentity(backend, globalThis.fetch, signal),
		reportBackend: reportExfiltrationBackend,
		now: () => new Date(),
	};
}

function interpreterExtensionHint(interpreters: readonly string[]): string | undefined {
	const lowered = interpreters.map((item) => item.toLowerCase());
	if (lowered.some((item) => item === "powershell" || item === "pwsh" || item === "iex" || item === "invoke-expression" || item === "iwr" || item === "irm")) return "ps1";
	if (lowered.some((item) => item === "mshta")) return "hta";
	if (lowered.some((item) => item === "python" || item === "python3")) return "py";
	if (lowered.some((item) => item === "bash" || item === "zsh" || item === "sh" || item === "dash" || item === "osascript")) return "sh";
	return undefined;
}

function fileExtensionOf(fileName: string | undefined): string | undefined {
	if (!fileName) return undefined;
	const match = /\.([A-Za-z0-9]{1,8})$/.exec(fileName.trim());
	return match?.[1]?.toLowerCase();
}

function sampleMetadataForDelivery(
	delivery: PayloadDelivery,
	context: { submissionId: bigint; pageUrl: string; fileName?: string; provenExtensionStealer?: boolean },
): {
	corpusUploadAllowed: boolean;
	extensionHint?: string;
	deliveryMethod: MalwareBazaarDeliveryMethod;
	tags: string[];
	comment: string;
} {
	const caseUrl = `${serviceIdentity.url}/submissions/${context.submissionId.toString()}`;
	const ext = fileExtensionOf(context.fileName);
	if (delivery.kind === "paste_command") {
		const hint = interpreterExtensionHint(delivery.interpreters);
		const tags = ["ClickFix", ...(ext ? [ext] : hint ? [hint] : [])];
		return {
			corpusUploadAllowed: true,
			...(hint ? { extensionHint: hint } : {}),
			deliveryMethod: "web_download",
			tags,
			comment: `ClickFix paste-command payload distributed from ${context.pageUrl} (${caseUrl})`,
		};
	}
	if (delivery.kind === "exploit_loader" || delivery.kind === "exploit_stage") {
		return {
			corpusUploadAllowed: true,
			deliveryMethod: "web_drive-by",
			tags: ["exploit-loader", ...(ext ? [ext] : [])],
			comment: `Drive-by exploit loader payload from ${context.pageUrl} (${caseUrl})`,
		};
	}
	if (context.provenExtensionStealer) {
		return {
			corpusUploadAllowed: true,
			deliveryMethod: "web_download",
			tags: ["browser-extension", "stealer", ...(ext ? [ext] : [])],
			comment: `Browser extension stealer offered on ${context.pageUrl} (${caseUrl})`,
		};
	}
	return {
		// Offered downloads stay out of vetted malware corpora until independently confirmed.
		corpusUploadAllowed: false,
		deliveryMethod: "web_download",
		tags: ext ? [ext] : [],
		comment: `Payload offered on ${context.pageUrl} (${caseUrl})`,
	};
}

type PayloadSource = {
	url: string;
	delivery: PayloadDelivery;
	extensionId?: string;
	provenExtensionStealer?: boolean;
	extensionName?: string;
	inspectionSignals?: string[];
	inspectionEndpoints?: string[];
};

type PayloadResult = {
	url: string;
	delivery: PayloadDelivery;
	evidence?: PayloadEvidence;
	extractedPayloads?: PayloadEvidence[];
	error?: string;
};

/** Every payload the page gets onto a visitor's device, with how it does. */
function payloadSources(payload: InvestigationJobPayload): PayloadSource[] {
	return [
		...payload.pasteCommands.flatMap((command) => command.payloadUrls.map((url) => ({
			url,
			delivery: { kind: "paste_command" as const, command: command.shown, interpreters: command.interpreters },
		}))),
		...(payload.exploitLoader && /^https?:\/\//i.test(payload.exploitLoader.frameUrl) && !isSameWebsite(payload.exploitLoader.frameUrl, payload.pageUrl) ? [{
			url: payload.exploitLoader.frameUrl,
			delivery: { kind: "exploit_loader" as const, userAgent: payload.exploitLoader.userAgent },
		}] : []),
		...(payload.exploitLoader?.stageUrls ?? []).map((url) => ({
			url,
			delivery: { kind: "exploit_stage" as const, frameUrl: payload.exploitLoader!.frameUrl, userAgent: payload.exploitLoader!.userAgent },
		})),
		// The file the page hands out, fetched again as the browser that got it.
		...(payload.offeredDownload ? [{
			url: payload.offeredDownload.url,
			delivery: { kind: "offered_download" as const, downloadedOn: payload.offeredDownload.pageUrl, userAgent: payload.offeredDownload.userAgent },
			...(payload.offeredDownload.extensionId ? { extensionId: payload.offeredDownload.extensionId } : {}),
			...(payload.offeredDownload.provenExtensionStealer ? { provenExtensionStealer: true } : {}),
			...(payload.offeredDownload.extensionName ? { extensionName: payload.offeredDownload.extensionName } : {}),
			...(payload.offeredDownload.inspectionSignals?.length ? { inspectionSignals: payload.offeredDownload.inspectionSignals } : {}),
			...(payload.offeredDownload.inspectionEndpoints?.length ? { inspectionEndpoints: payload.offeredDownload.inspectionEndpoints } : {}),
		}] : []),
	];
}

/** How the page delivers the file, as a finding names it. */
function deliveryPhrase(delivery: PayloadDelivery, url: string): { refused: string; fetched: string } {
	if (delivery.kind === "paste_command") {
		return { refused: `The payload host for the command ${JSON.stringify(defangCommand(delivery.command))}`, fetched: "the payload from {url} as the command does" };
	}
	if (delivery.kind === "offered_download") {
		return { refused: `The host of the file the page offers, ${url},`, fetched: "the file the page offers, {url}, as the browser that got it" };
	}
	if (delivery.kind === "exploit_loader") {
		return { refused: `The host of the hidden exploit loader ${url}`, fetched: "the hidden exploit loader {url} as the browser it attacks would" };
	}
	return { refused: `The host of the exploit loader's file ${url}`, fetched: "the exploit loader's file {url} as the browser it attacks would" };
}

function deliveryUserAgent(delivery: PayloadDelivery): string {
	return delivery.kind === "paste_command" ? downloaderUserAgent(delivery.interpreters) : delivery.userAgent;
}

function hasVirusTotalMaliciousVerdict(evidence: PayloadEvidence): boolean {
	if (evidence.knownVerdict?.provider === "virustotal" && evidence.knownVerdict.verdict === "malicious") return true;
	return evidence.knownVerdicts?.some((item) => item.provider === "virustotal" && item.verdict === "malicious") ?? false;
}

/**
 * Download, hash, and judge every payload the page gets onto its visitors'
 * devices, as the client that runs it would request it. A payload a database
 * already knows keeps that verdict; one nobody knows is submitted for public
 * analysis and its verdict awaited, so the report can cite it. A host that
 * refuses the download is recorded, not retried.
 */
async function investigatePayloads(
	sources: ReadonlyArray<PayloadSource>,
	context: { reportId: bigint; submissionId: bigint; pageUrl: string },
	deps: InvestigationDependencies,
	signal: AbortSignal | undefined,
): Promise<PayloadResult[]> {
	const config = deps.pipelineConfig();
	const results: PayloadResult[] = [];
	const seen = new Set<string>();
	const caseUrl = `${serviceIdentity.url}/submissions/${context.submissionId.toString()}`;
	let esetSubmittedHashesPromise: Promise<Set<string>> | undefined;
	const esetSubmittedHashes = () => (esetSubmittedHashesPromise ??= AbuseRepository.listEventsOfType("vendor_sample.eset_submitted")
		.then((events) => new Set(events.flatMap((event) => {
			const sha = asRecord(event.data)?.sha256;
			return typeof sha === "string" && sha ? [sha.toLowerCase()] : [];
		})))
		.catch(() => new Set<string>()));

	for (const source of sources) {
		const { url, delivery, extensionId: knownExtensionId } = source;
		if (seen.has(url) || seen.size >= MAX_PAYLOADS) continue;
		seen.add(url);
		signal?.throwIfAborted();
		let fetched: FetchedPayload;
		try {
			fetched = await deps.fetchPayload(url, deliveryUserAgent(delivery), signal);
		} catch (error) {
			if (signal?.aborted) throw error;
			results.push({ url, delivery, error: errorText(error) });
			continue;
		}
		const fetchedAt = deps.now();
		const isOfficialStore = isOfficialExtensionStoreCrxUrl(url) || isOfficialExtensionStoreCrxUrl(fetched.finalUrl);
		const extensionArchive = delivery.kind === "offered_download" && !isOfficialStore
			? await analyzeExtensionArchive(fetched.body).catch(() => undefined)
			: undefined;
		const extensionId = knownExtensionId ?? extensionArchive?.extensionId ?? extensionIdFromCrx(fetched.body);
		const provenExtensionStealer = delivery.kind === "offered_download" && !isOfficialStore && Boolean(
			source.provenExtensionStealer || extensionArchive?.isProvenStealer,
		);
		const sampleMeta = sampleMetadataForDelivery(delivery, {
			submissionId: context.submissionId,
			pageUrl: context.pageUrl,
			...(fetched.fileName ? { fileName: fetched.fileName } : {}),
			...(provenExtensionStealer ? { provenExtensionStealer: true } : {}),
		});
		const outcome = await deps.investigateSample(
			{
				bytes: fetched.body,
				remoteName: fetched.fileName,
				corpusUploadAllowed: sampleMeta.corpusUploadAllowed,
				...(sampleMeta.extensionHint ? { extensionHint: sampleMeta.extensionHint } : {}),
				...(extensionId ? { extensionId } : {}),
				deliveryMethod: sampleMeta.deliveryMethod,
				tags: sampleMeta.tags,
				comment: sampleMeta.comment,
			},
			config,
		);
		let evidence = payloadEvidence({ ...fetched, fetchedAt, sizeBytes: fetched.body.byteLength, ...(extensionId ? { extensionId } : {}), outcome });
		const analysis = evidence.submittedAnalyses.find((submitted) => submitted.provider === "virustotal");
		if (!payloadHasMaliciousProof(evidence) && analysis) {
			const verdict = await deps.awaitVerdict({ sha256: evidence.sha256, analysisId: analysis.analysisId, apiKey: config.virusTotalApiKey, ...(signal ? { signal } : {}) });
			if (verdict.state === "known") {
				const knownVerdicts = [
					...(evidence.knownVerdicts ?? []).filter((item) => item.provider !== verdict.provider),
					{ provider: verdict.provider, verdict: verdict.verdict },
				];
				evidence = { ...evidence, knownVerdict: { provider: verdict.provider, verdict: verdict.verdict }, knownVerdicts };
			}
		}
		if (!payloadHasMaliciousProof(evidence) && config.virusTotalApiKey && deps.lookupVirusTotalUrl && !isOfficialStore) {
			const vtUrlLookup = await deps.lookupVirusTotalUrl({ url: fetched.finalUrl, apiKey: config.virusTotalApiKey, ...(signal ? { signal } : {}) });
			if (vtUrlLookup.state === "known") {
				const knownVerdicts = [
					...(evidence.knownVerdicts ?? []).filter((item) => item.provider !== "virustotal_url"),
					{ provider: "virustotal_url", verdict: vtUrlLookup.verdict, analysisId: vtUrlLookup.analysisId },
				];
				evidence = {
					...evidence,
					knownVerdicts,
					...(vtUrlLookup.verdict === "malicious"
						? { knownVerdict: { provider: "virustotal_url", verdict: "malicious", analysisId: vtUrlLookup.analysisId } }
						: {}),
				};
			} else if (vtUrlLookup.state === "not_found" && config.uploadPermitted.has("virustotal") && deps.submitVirusTotalUrl) {
				const submittedUrl = await deps.submitVirusTotalUrl({ url: fetched.finalUrl, apiKey: config.virusTotalApiKey, ...(signal ? { signal } : {}) });
				if (submittedUrl.state === "submitted") {
					const submittedAnalyses = [
						...evidence.submittedAnalyses.filter((item) => item.provider !== "virustotal_url"),
						{ provider: "virustotal_url", analysisId: submittedUrl.urlId },
					];
					evidence = { ...evidence, submittedAnalyses };
				}
			}
		}
		if (config.urlhausAuthKey && deps.lookupUrlhaus && !isOfficialStore) {
			const urlhausLookup = await deps.lookupUrlhaus({ url: fetched.finalUrl, authKey: config.urlhausAuthKey, ...(signal ? { signal } : {}) });
			if (urlhausLookup.state === "known") {
				const analysisId = urlhausLookup.referenceUrl ?? urlhausLookup.id;
				const knownVerdicts = [
					...(evidence.knownVerdicts ?? []).filter((item) => item.provider !== "urlhaus"),
					{ provider: "urlhaus", verdict: urlhausLookup.verdict },
				];
				evidence = {
					...evidence,
					knownVerdicts,
					...(!payloadHasMaliciousProof(evidence)
						? { knownVerdict: { provider: "urlhaus", verdict: urlhausLookup.verdict, ...(analysisId ? { analysisId } : {}) } }
						: {}),
				};
			} else if (
				urlhausLookup.state === "not_found" &&
				config.urlhausUploadPermitted &&
				deps.submitToUrlhaus &&
				(sampleMeta.corpusUploadAllowed || payloadHasMaliciousProof(evidence))
			) {
				const submitted = await deps.submitToUrlhaus({
					url: fetched.finalUrl,
					authKey: config.urlhausAuthKey,
					tags: sampleMeta.tags,
					...(signal ? { signal } : {}),
				});
				if (submitted.state === "submitted") {
					const analysisId = submitted.referenceUrl ?? submitted.id ?? fetched.finalUrl;
					const submittedAnalyses = [
						...evidence.submittedAnalyses.filter((item) => item.provider !== "urlhaus"),
						{ provider: "urlhaus", analysisId },
					];
					if (sampleMeta.corpusUploadAllowed && !payloadHasMaliciousProof(evidence)) {
						const knownVerdicts = [
							...(evidence.knownVerdicts ?? []).filter((item) => item.provider !== "urlhaus"),
							{ provider: "urlhaus", verdict: "malicious" },
						];
						evidence = {
							...evidence,
							submittedAnalyses,
							knownVerdicts,
							knownVerdict: { provider: "urlhaus", verdict: "malicious", ...(submitted.referenceUrl || submitted.id ? { analysisId: submitted.referenceUrl ?? submitted.id } : {}) },
						};
					} else {
						evidence = { ...evidence, submittedAnalyses };
					}
				}
			}
		}

		// Extract and independently scan the highest-signal inner JavaScript files of
		// sideloaded browser extensions so VirusTotal/MalwareBazaar/tria.ge evaluate
		// the stealer code directly rather than only the outer .zip wrapper.
		const extractedPayloads: PayloadEvidence[] = [];
		const innerScripts = extensionArchive?.scripts ?? [];
		for (const script of innerScripts) {
			signal?.throwIfAborted();
			const innerOutcome = await deps.investigateSample(
				{
					bytes: script.bytes,
					remoteName: script.path,
					corpusUploadAllowed: sampleMeta.corpusUploadAllowed,
					extensionHint: "js",
					deliveryMethod: sampleMeta.deliveryMethod,
					tags: [...new Set([...sampleMeta.tags, "js"])],
					comment: `Extracted ${script.path} from ${fetched.fileName ?? "extension.zip"} offered on ${context.pageUrl} (${caseUrl})`,
				},
				config,
			);
			let innerEvidence = payloadEvidence({
				url: fetched.url,
				finalUrl: fetched.finalUrl,
				fetchedAt,
				sizeBytes: script.bytes.byteLength,
				contentType: "application/javascript",
				fileName: script.path,
				...(fetched.fileName ? { parentFileName: fetched.fileName } : {}),
				innerPath: script.path,
				outcome: innerOutcome,
			});
			const innerVtAnalysis = innerEvidence.submittedAnalyses.find((submitted) => submitted.provider === "virustotal");
			if (!payloadHasMaliciousProof(innerEvidence) && innerVtAnalysis) {
				const innerVerdict = await deps.awaitVerdict({
					sha256: innerEvidence.sha256,
					analysisId: innerVtAnalysis.analysisId,
					apiKey: config.virusTotalApiKey,
					...(signal ? { signal } : {}),
				});
				if (innerVerdict.state === "known") {
					const knownVerdicts = [
						...(innerEvidence.knownVerdicts ?? []).filter((item) => item.provider !== innerVerdict.provider),
						{ provider: innerVerdict.provider, verdict: innerVerdict.verdict },
					];
					innerEvidence = { ...innerEvidence, knownVerdict: { provider: innerVerdict.provider, verdict: innerVerdict.verdict }, knownVerdicts };
				}
			}
			extractedPayloads.push(innerEvidence);
		}

		// Best-effort vendor sample submission (ESET) for high-confidence malware
		// samples that VirusTotal has not yet flagged as malicious.
		if (sampleMeta.corpusUploadAllowed && config.esetUploadPermitted && deps.submitToEset && !isOfficialStore && !hasVirusTotalMaliciousVerdict(evidence)) {
			const extensionName = extensionArchive?.extensionName ?? source.extensionName;
			const signals = extensionArchive?.signals.length ? extensionArchive.signals : source.inspectionSignals;
			const endpoints = extensionArchive?.endpoints.length ? extensionArchive.endpoints : source.inspectionEndpoints;
			await deps.submitToEset(
				{
					sha256: evidence.sha256,
					fileName: fetched.fileName ?? `${evidence.sha256.slice(0, 16)}.bin`,
					bytes: fetched.body,
					...(innerScripts.length ? { additionalEntries: innerScripts.map((script) => ({ name: script.path, bytes: script.bytes })) } : {}),
					deliveryUrl: fetched.finalUrl,
					pageUrl: context.pageUrl,
					caseUrl,
					...(extensionName ? { extensionName } : {}),
					...(signals?.length ? { signals } : {}),
					...(endpoints?.length ? { endpoints } : {}),
				},
				{
					hasSubmitted: async (sha) => (await esetSubmittedHashes()).has(sha.toLowerCase()),
					onSubmitted: async (details) => {
						(await esetSubmittedHashes()).add(details.sha256.toLowerCase());
						await AbuseRepository.appendEvent({
							reportId: context.reportId,
							eventType: "vendor_sample.eset_submitted",
							data: {
								submissionId: context.submissionId.toString(),
								...details,
							},
						});
					},
				},
			).catch(() => undefined);
		}

		results.push({ url, delivery, evidence, ...(extractedPayloads.length ? { extractedPayloads } : {}) });
	}
	return results;
}

function payloadFindings(results: readonly PayloadResult[]): string[] {
	return results.flatMap(({ url, delivery, evidence, extractedPayloads, error }) => {
		const phrase = deliveryPhrase(delivery, url);
		if (!evidence) return [`${phrase.refused} refused the download during our check (${error}).`];
		const extractedSentences = (extractedPayloads ?? [])
			.filter((item) => item.knownVerdict?.verdict === "malicious" || item.knownVerdict?.verdict === "suspicious" || item.submittedAnalyses.length > 0)
			.map((item) => payloadVerdictSentence(item));
		return [
			`We downloaded ${phrase.fetched.replace("{url}", evidence.url)} (${evidence.sizeBytes} bytes, SHA-256 ${evidence.sha256}) and did not run it.`,
			payloadVerdictSentence(evidence),
			...extractedSentences,
		];
	});
}

function dataDropFindings(backends: readonly ExfiltrationBackend[]): string[] {
	if (!backends.length) return [];
	return [`In our visit with synthetic data, the site sent what was entered to: ${backends.map((backend) => backend.kind === "domain" ? backend.hostname : backend.key).join(", ")}.`];
}

/**
 * Collect every piece of evidence about a confirmed site before its report
 * reaches a provider, then release the report. A failed step never
 * holds the report back: it is sent with what was collected, and the failure
 * is recorded on the case.
 */
export async function runReportInvestigation(
	params: { reportId: bigint; payload: InvestigationJobPayload; reporter: ReporterMetadata; signal?: AbortSignal },
	dependencies: Partial<InvestigationDependencies> = {},
): Promise<void> {
	const deps = { ...defaultDependencies(), ...dependencies };
	const { reportId, payload, reporter, signal } = params;
	const submissionId = BigInt(payload.submissionId);
	const report = await AbuseRepository.getReport(reportId);
	if (report?.status !== "investigating") return;
	// Every report this case links to its page names the brand the page impersonates.
	const brand = report.legalBrandUrl ? { legalBrandUrl: report.legalBrandUrl } : {};
	await setInvestigationStatus(submissionId, { status: "running", updatedAt: deps.now().toISOString() });

	const payloads = await investigatePayloads(payloadSources(payload), { reportId, submissionId, pageUrl: payload.pageUrl }, deps, signal);
	// A payload or data drop on the page's own site is covered by the page's
	// report; only another host gets a linked report of its own. Official Chrome/Edge
	// store CRX update CDNs are never reported as rogue payload hosts.
	const linkedPayloads = payloads.filter(({ evidence }) => evidence && !isSameWebsite(evidence.url, payload.pageUrl) && !isOfficialExtensionStoreCrxUrl(evidence.url) && !unreportableDropUrl(evidence.url));
	const dataDrops = (payload.exploitLoader?.dataUploads ?? []).filter((upload) => !isSameWebsite(upload.url, payload.pageUrl));
	let screenshot: ReturnType<typeof lurePageScreenshot> | undefined;
	const lureScreenshot = () => (screenshot ??= lurePageScreenshot(reportId));
	const pageScreenshot = linkedPayloads.length || dataDrops.length ? await lureScreenshot() : undefined;
	// A payload host, data drop, redirector or backend in a site group an operator found legitimate is left out.
	for (const { delivery, evidence, extractedPayloads } of linkedPayloads) {
		await unlessRetractedSite(deps.reportPayloadHost({
			submissionId,
			sourceReportId: reportId,
			pageUrl: payload.pageUrl,
			delivery,
			payload: evidence!,
			...(extractedPayloads?.length ? { extractedPayloads } : {}),
			...(pageScreenshot ? { pageScreenshot } : {}),
			...brand,
			reporter,
		}));
	}
	let popularPromise: Promise<PopularDomains> | undefined;
	const getPopular = () => (popularPromise ??= deps.loadPopularDomains());
	for (const upload of dataDrops) {
		let uploadHost: string | undefined;
		try {
			uploadHost = new URL(upload.url).hostname;
		} catch {
			uploadHost = undefined;
		}
		const skipReason = unreportableDropUrl(upload.url) ?? (uploadHost ? await unreportedDropHost(uploadHost, getPopular) : undefined);
		if (skipReason) {
			await AbuseRepository.appendEvent({ reportId, eventType: "data_drop.skipped", data: { submissionId: submissionId.toString(), host: uploadHost, url: upload.url, reason: skipReason } });
			continue;
		}
		await unlessRetractedSite(deps.reportDataDrop({
			submissionId,
			sourceReportId: reportId,
			pageUrl: payload.pageUrl,
			frameUrl: payload.exploitLoader!.frameUrl,
			upload,
			...(pageScreenshot ? { pageScreenshot } : {}),
			...brand,
			reporter,
		}));
	}

	const payloadSummaries: RedirectorPayloadSummary[] = payloads.map(({ url, evidence }) => ({
		url: evidence?.url ?? url,
		...(evidence?.sha256 ? { sha256: evidence.sha256 } : {}),
		...(evidence?.knownVerdict ? { verdict: `${evidence.knownVerdict.provider}: ${evidence.knownVerdict.verdict}` } : {}),
	}));
	const reportedDrops = await reportCaseLinks({ reportId, submissionId, payload, reporter, signal, pageScreenshot: lureScreenshot, payloads: payloadSummaries, getPopular, ...brand }, deps);

	const findings = [...payloadFindings(payloads), ...dataDropFindings(reportedDrops)];
	const downloadedPayloads: PayloadEvidence[] = [];
	const seenDownloadedSha = new Set<string>();
	for (const entry of payloads) {
		for (const item of [entry.evidence, ...(entry.extractedPayloads ?? [])]) {
			if (!item || seenDownloadedSha.has(item.sha256)) continue;
			seenDownloadedSha.add(item.sha256);
			downloadedPayloads.push(item);
		}
	}
	const evidence = downloadedPayloads.map((item) => ({
		filename: `payload-${item.sha256.slice(0, 16)}.json`,
		mimeType: "application/json",
		buffer: Buffer.from(JSON.stringify(item, null, 2), "utf8"),
		metadata: { payloadSha256: item.sha256 },
	}));
	const holdPayloads: MalwareProofPayload[] = report.allegationCategory === "malware" && downloadedPayloads.length > 0 && !downloadedPayloads.some(payloadHasMaliciousProof)
		? downloadedPayloads.map(malwareProofPayloadFromEvidence)
		: [];
	if (holdPayloads.length > 0) {
		const heldAt = deps.now();
		await AbuseRepository.holdInvestigatedReportForMalwareProof({
			reportId,
			findings,
			evidence,
			hold: createMalwareProofHoldState(holdPayloads, heldAt),
			nextAttemptAt: new Date(heldAt.getTime() + nextMalwareProofCheckDelayMs(0)),
		});
	} else {
		await AbuseRepository.releaseInvestigatedReport({ reportId, findings, evidence });
	}
	await setInvestigationStatus(submissionId, {
		status: "completed",
		backendCount: reportedDrops.length,
		payloads: payloads.map(({ url, evidence: item, error }) => item
			? { url: item.url, sha256: item.sha256, sizeBytes: item.sizeBytes, ...(item.knownVerdict ? { verdict: `${item.knownVerdict.provider}: ${item.knownVerdict.verdict}` } : {}) }
			: { url, ...(error ? { error } : {}) }),
		updatedAt: deps.now().toISOString(),
	});
}

/**
 * Why a collector host the page sent synthetic values to is not the site
 * operator's to report, when it is not:
 * 1. A curated shared third-party service (analytics/CDP, payment processor,
 *    telemetry, or bot-protection provider) whose registrar and hosting never
 *    take down a single customer's account: Customer.io's CDP (case
 *    387671090689743857) and Stripe's `api.stripe.com` / `r.stripe.com` (case
 *    388188036476702722). Checked first, offline.
 * 2. Any other well-known top-ranked site on the Tranco top list
 *    (`isPopularSite`), which automatically leaves multi-tenant drop platforms
 *    reportable: path-tenant hosts (`formspree.io`, `webhook.site`,
 *    `hooks.zapier.com`, `docs.google.com`, `script.google.com`) and
 *    subdomain-tenant platforms (`*.firebaseio.com`, `*.m.pipedream.net`,
 *    `*.workers.dev`) are not popular sites.
 *
 * A Telegram bot or Discord webhook (`backend.kind !== "domain"`) is routed as
 * its own platform service account and is always reported.
 */
function unreportableDropUrl(url: string): string | undefined {
	const normalized = normalizePublicHttpUrl(url);
	if (!normalized) return "not a public domain or public IP address";
	if (isOwnServiceUrl(normalized)) return "belongs to Phishing Support";
	return undefined;
}

async function unreportedDropHost(hostname: string, getPopular: () => Promise<PopularDomains>): Promise<string | undefined> {
	const service = thirdPartyServiceOf(hostname);
	if (service) {
		return `${thirdPartyServicePhrase(service)} the site uses: its registrar and hosting do not take down one customer's account`;
	}
	if (isPopularSite(hostname, await getPopular())) {
		return "a well-known site (Tranco top list), not the site operator's own collector";
	}
	return undefined;
}

async function unreportedDrop(backend: ExfiltrationBackend, getPopular: () => Promise<PopularDomains>): Promise<string | undefined> {
	if (backend.kind !== "domain") return undefined;
	return unreportableDropUrl(backend.endpointUrl) ?? unreportedDropHost(backend.hostname, getPopular);
}

/**
 * What a case reports beside its site's report, linked to `reportId`: the
 * redirector its page was reached through, which outlives the page and
 * forwards to the next, and each place the visit saw the site send the
 * synthetic values (a Telegram bot, a Discord webhook, a collector host)
 * that is the operator's (`unreportedDrop`). Every report is idempotent, so
 * a retried job finds the ones it made. Returns the data drops reported,
 * named from their own APIs.
 */
async function reportCaseLinks(
	params: {
		reportId: bigint;
		submissionId: bigint;
		payload: InvestigationJobPayload;
		reporter: ReporterMetadata;
		signal?: AbortSignal;
		pageScreenshot: () => ReturnType<typeof lurePageScreenshot>;
		payloads?: readonly RedirectorPayloadSummary[];
		getPopular?: () => Promise<PopularDomains>;
	} & LinkedBrand,
	deps: InvestigationDependencies,
): Promise<ExfiltrationBackend[]> {
	const { reportId, submissionId, payload, reporter, signal } = params;
	const brand = params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {};
	let popularPromise: Promise<PopularDomains> | undefined;
	const getPopular = params.getPopular ?? (() => (popularPromise ??= deps.loadPopularDomains()));
	const feeders = await deps.reportRedirectors({
		reportId,
		submissionId,
		pageUrl: payload.pageUrl,
		finding: payload.finding,
		reporter,
		pageScreenshot: params.pageScreenshot,
		...(params.payloads?.length ? { payloads: params.payloads } : {}),
		signal,
		...brand,
	});
	for (const feeder of feeders) {
		await AbuseRepository.appendEvent({
			reportId,
			eventType: `redirector.${feeder.kind}`,
			data: {
				submissionId: submissionId.toString(),
				role: feeder.role,
				...(feeder.kind === "reported"
					? { url: feeder.url, reportId: feeder.report.reportId.toString(), created: feeder.report.created }
					: { url: feeder.url, reason: feeder.reason }),
			},
		});
	}
	const drops: ExfiltrationBackend[] = [];
	for (const backend of payload.dataDrops ?? []) {
		const reason = await unreportedDrop(backend, getPopular);
		if (!reason) drops.push(backend);
		else await AbuseRepository.appendEvent({ reportId, eventType: "data_drop.skipped", data: { submissionId: submissionId.toString(), host: backend.hostname, url: backend.endpointUrl, reason } });
	}
	const reportedDrops: ExfiltrationBackend[] = [];
	const backendScreenshot = drops.length ? await params.pageScreenshot() : undefined;
	for (const backend of drops) {
		signal?.throwIfAborted();
		const enriched = await deps.enrich(backend, signal).catch(() => backend);
		reportedDrops.push(enriched);
		await unlessRetractedSite(deps.reportBackend({
			submissionId,
			sourceReportId: reportId,
			backend: enriched,
			pageUrl: payload.pageUrl,
			observedAt: new Date(enriched.request.timestamp),
			...(backendScreenshot ? { pageScreenshot: backendScreenshot } : {}),
			...brand,
			reporter,
		}));
	}
	return reportedDrops;
}

/**
 * The evidence of a case whose site another case's open report already
 * covers (`reportId`, joined, not this case's): the report is not held for
 * it, but what only this case's visit saw is reported all the same, its
 * redirector and its data drops, with this case's own page as evidence.
 */
export async function runJoinedCaseInvestigation(
	params: { reportId: bigint; payload: InvestigationJobPayload; reporter: ReporterMetadata; signal?: AbortSignal },
	dependencies: Partial<InvestigationDependencies> = {},
): Promise<void> {
	const deps = { ...defaultDependencies(), ...dependencies };
	const submissionId = BigInt(params.payload.submissionId);
	await setInvestigationStatus(submissionId, { status: "running", updatedAt: deps.now().toISOString() });
	let screenshot: ReturnType<typeof casePageScreenshot> | undefined;
	const reportedDrops = await reportCaseLinks({ ...params, submissionId, pageScreenshot: () => (screenshot ??= casePageScreenshot(submissionId, params.payload.pageUrl)) }, deps);
	await setInvestigationStatus(submissionId, { status: "completed", backendCount: reportedDrops.length, updatedAt: deps.now().toISOString() });
}

/** The screenshot of a case's own captured page, on the first route that showed it. */
async function casePageScreenshot(submissionId: bigint, pageUrl: string): Promise<{ buffer: Buffer; mimeType: "image/png" } | undefined> {
	const submission = await SubmissionsEntity.get(submissionId);
	const routes = submission?.data.kind === "website" ? websiteRoutes(submission.data.website) : [];
	const route = routes.findIndex((walked) => walked.hops.some((hop) => hop.url === pageUrl && isPageHop(hop)));
	if (route < 0) return undefined;
	const hops = routes[route]!.hops;
	const [shot] = await pageScreenshots(submissionId, [routePage(route, hops, hops.find((hop) => hop.url === pageUrl && isPageHop(hop))!)]);
	return shot && { buffer: shot.png, mimeType: "image/png" };
}

/** The page report's screenshot, as captured evidence of the command a payload host serves. */
async function lurePageScreenshot(reportId: bigint): Promise<{ buffer: Buffer; mimeType: "image/png" | "image/jpeg" } | undefined> {
	const input = await AbuseRepository.getReportInput(reportId);
	const image = input?.evidenceArtifacts.find((artifact) => artifact.mimeType === "image/png" || artifact.mimeType === "image/jpeg");
	return image ? { buffer: Buffer.from(image.blob), mimeType: image.mimeType as "image/png" | "image/jpeg" } : undefined;
}

/**
 * A job that ran out of retries still owes the report its release: evidence
 * gathering is supplementary, and the confirmed site must be reported.
 */
export async function releaseAfterFailedInvestigation(reportId: bigint, submissionId: bigint | undefined, error: string): Promise<void> {
	await AbuseRepository.releaseInvestigatedReport({ reportId, findings: [], evidence: [] });
	if (submissionId !== undefined) await setInvestigationStatus(submissionId, { status: "failed", lastError: error, updatedAt: new Date().toISOString() });
}
