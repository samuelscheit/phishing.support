import type { ReporterMetadata } from "../http/reporter_headers";
import { AbuseRepository, type CreatedAbuseReport } from "../abuse/repository";
import { REPORT_JOIN_WINDOW_MS, type ReportSubject } from "../abuse/persistence/reports";
import { normalizeAbuseTarget, normalizeObservedUrl, type NormalizedAbuseTarget, type ValidatedAbuseReportRequest } from "../abuse/contracts";
import { AbuseInputError } from "../abuse/security/security";
import { pageScreenshotEvidence, type LinkedBrand, type PageScreenshot } from "../abuse/linked_host_report";
import { siteGroupOf } from "../network/registered_domain";
import { thirdPartyServiceOf, thirdPartyServicePhrase } from "../network/third_party_services";
import type { ExfiltrationBackend } from "./types";
import { hashStableJson, sha256Hex, stableJson } from "../util/hash";

function backendTarget(backend: ExfiltrationBackend): NormalizedAbuseTarget {
	let normalizedTarget: string;
	let targetType: NormalizedAbuseTarget["targetType"];
	if (backend.kind === "telegram_bot") {
		const botId = backend.telegram?.botId ?? backend.telegram?.token.split(":", 1)[0];
		if (!botId || !/^\d{1,20}$/.test(botId)) throw new Error("Telegram backend has no stable bot ID.");
		normalizedTarget = `telegram-bot:${botId}`;
		targetType = "service_account";
	} else if (backend.kind === "discord_webhook") {
		if (!backend.discord?.webhookId) throw new Error("Discord backend has no stable webhook ID.");
		normalizedTarget = `discord-webhook:${backend.discord.webhookId}`;
		targetType = "service_account";
	} else {
		const service = thirdPartyServiceOf(backend.hostname);
		if (service) {
			throw new AbuseInputError(`Refusing to report ${backend.hostname} as an exfiltration backend: it belongs to ${thirdPartyServicePhrase(service)}.`);
		}
		const normalized = normalizeAbuseTarget(backend.hostname);
		normalizedTarget = normalized.normalizedTarget;
		targetType = normalized.targetType;
	}
	return {
		ordinal: 0,
		originalInput: normalizedTarget,
		originalInputs: [normalizedTarget],
		normalizedTarget,
		targetType,
		observedUrls: [normalizeObservedUrl(backend.endpointUrl)],
	};
}

function description(params: { backend: ExfiltrationBackend; pageUrl: string; observedAt: Date }): string {
	const { backend } = params;
	const identity = backend.kind === "telegram_bot"
		? `Telegram bot ID ${backend.telegram?.botId ?? backend.telegram?.token.split(":", 1)[0]}${backend.telegram?.username ? ` (@${backend.telegram.username})` : ""}; bot token ${backend.telegram?.token}${backend.telegram?.chatId ? `; chat ID ${backend.telegram.chatId}` : ""}`
		: backend.kind === "discord_webhook"
			? `Discord webhook ID ${backend.discord?.webhookId}; webhook token ${backend.discord?.token}${backend.discord?.guildId ? `; guild ID ${backend.discord.guildId}` : ""}${backend.discord?.channelId ? `; channel ID ${backend.discord.channelId}` : ""}`
			: `Collector host ${backend.hostname}`;
	return [
		`This backend received synthetic data entered into the confirmed phishing page ${params.pageUrl}.`,
		`Observed at ${params.observedAt.toISOString()} via ${backend.method} ${backend.endpointUrl}.`,
		`${identity}.`,
		`Matched probe fields: ${backend.matchedCanaries.join(", ")}. The values were synthetic and unique to this controlled probe; no victim data was accessed.`,
	].join("\n");
}

export function buildExfiltrationBackendRequest(params: {
	submissionId: bigint;
	sourceReportId: bigint;
	backend: ExfiltrationBackend;
	pageUrl: string;
	observedAt: Date;
	/** The confirmed page's screenshot: provider forms often require one, and it shows what fed this backend. */
	pageScreenshot?: PageScreenshot;
} & LinkedBrand): ValidatedAbuseReportRequest {
	const target = backendTarget(params.backend);
	const reportDescription = description(params);
	const originalRequest = {
		kind: "exfiltration_backend",
		submissionId: params.submissionId.toString(),
		sourceReportId: params.sourceReportId.toString(),
		pageUrl: params.pageUrl,
		observedAt: params.observedAt.toISOString(),
		backend: params.backend,
	};
	const evidence = Buffer.from(stableJson(originalRequest), "utf8");
	const idempotencyKey = `exfil:${params.submissionId.toString()}:${sha256Hex(params.backend.key).slice(0, 32)}`;
	return {
		originalRequest,
		targets: [target],
		allegationCategory: "phishing",
		description: reportDescription,
		...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
		observedUrls: [{ target: target.normalizedTarget, urls: target.observedUrls }],
		evidence: [
			{ filename: "exfiltration-evidence.json", mimeType: "application/json", buffer: evidence, sha256: sha256Hex(evidence) },
			...(params.pageScreenshot ? [pageScreenshotEvidence(params.pageScreenshot)] : []),
		],
		idempotencyKey,
		requestPayloadHash: hashStableJson({ idempotencyKey, target, reportDescription, evidenceSha256: sha256Hex(evidence) }),
	};
}

/**
 * Deduplication subject for an exfiltration backend across submissions within
 * `REPORT_JOIN_WINDOW_MS`: repeated cases hitting the same Telegram bot,
 * Discord webhook, or collector site group join the existing open report
 * instead of filing duplicate reports.
 */
export function exfiltrationBackendSubject(backend: ExfiltrationBackend): Extract<ReportSubject, { keyPrefix: string }> {
	const target = backendTarget(backend);
	const group = target.targetType === "service_account"
		? undefined
		: siteGroupOf(target.observedUrls[0] ?? `https://${target.normalizedTarget}/`).key;
	return {
		keyPrefix: "exfil",
		target: target.normalizedTarget,
		...(group ? { group } : {}),
		windowMs: REPORT_JOIN_WINDOW_MS,
	};
}

export async function reportExfiltrationBackend(params: {
	submissionId: bigint;
	sourceReportId: bigint;
	backend: ExfiltrationBackend;
	pageUrl: string;
	observedAt: Date;
	pageScreenshot?: PageScreenshot;
	reporter: ReporterMetadata;
} & LinkedBrand): Promise<CreatedAbuseReport> {
	return AbuseRepository.createReport({
		request: buildExfiltrationBackendRequest(params),
		reporter: params.reporter,
		submissionId: params.submissionId,
		subject: exfiltrationBackendSubject(params.backend),
	});
}
