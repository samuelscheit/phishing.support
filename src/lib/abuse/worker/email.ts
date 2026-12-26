import { abuseEmailCaseUrl, allowedAbuseEmailDraftUrls, createAbuseEmailDraft, hostingAddress, readVerifiedEmailDraft, type AbuseEmailDraft, verifiedEmailProviderPayload } from "../mail/draft";
import { isSafeEmailDeliveryFailure, ROUTE_MAIL_ATTACHMENT_KINDS } from "../mail/types";
import { buildXarfReport, xarfAttachment, xarfMessageOf } from "../mail/xarf";
import { getProviderSubmissionProviderForMailbox } from "../providers";
import {
	attachmentsAsText,
	fitAttachmentsToBudget,
	isFilteredFile,
	isImageAttachment,
	isMessageSizeRejection,
	MAX_EMAIL_ATTACHMENTS_RAW_BYTES,
	MAX_XARF_ONLY_ATTACHMENTS_RAW_BYTES,
	refusesAttachedFiles,
	XARF_ATTACHMENT_RESERVE_BYTES,
} from "../mail/attachment_policy";
import { unlinkedDraft } from "../mail/content_refusal";
import { sendAbuseEmailRoute } from "../mail/send";
import { smtpRelay } from "../../mail/config";
import { serviceIdentity } from "../../network/service_identity";
import { AbuseRepository } from "../repository";
import { approvalDraftOf } from "../persistence/approvals";
import { holdEmailRouteForReview } from "../persistence/email_delivery";
import { boundedErrorText } from "../../util/error_text";
import { sha256Hex } from "../../util/hash";
import { RetryableDeliveryError, routeContext, UnknownExternalStateError, type WorkerServices } from "./shared";
import { DAY_MS } from "../../util/date_time";
import { asRecord } from "../../util/values";
import { isDown } from "../../liveness/layer";
import { listSiteChecksForTargets } from "../../liveness/repository";
import type { AbuseProviderRoute } from "../schema";

/**
 * A report our relay refused (mail/relay_refusal.ts) never reached the
 * provider. It is sent once more through each relay (`SMTP_HOST`), unless its
 * site is already down: right after a refusal, since a filtering relay may
 * accept the next attempt, and once the relay changes, for every route whose
 * last attempt the old relay refused. A relay that refuses it twice ends it
 * until the relay changes.
 */
export async function queueRelayResend(route: AbuseProviderRoute): Promise<void> {
	const relay = smtpRelay();
	if (!relay) return;
	const latest = (await listSiteChecksForTargets([route.targetId])).at(-1);
	if (latest && isDown(latest.state)) return;
	await AbuseRepository.enqueueJobOnce({
		jobType: "send_email",
		reportId: route.reportId,
		routeId: route.id,
		payload: { retryReason: "relay_refused", relay },
		dedupeKey: `relay-resend:${route.id.toString()}:${relay}`,
	});
}

/** At worker start: the resend due through the current relay of every route a relay refused. */
export async function ensureRelayRefusalResends(): Promise<void> {
	for (const route of await AbuseRepository.listRelayRefusedRoutes()) await queueRelayResend(route);
}

/** The draft a send would use failed its read-back: raised before the mail is handed to SMTP, so nothing was sent. */
export const EMAIL_DRAFT_INTEGRITY_FAILURE = "The durable email draft is missing or unsafe to resend; automatic SMTP delivery was stopped.";

/**
 * Send again the routes in `routeIds` whose draft failed its read-back once the
 * cause is fixed: each is drafted anew (requeueNeverSentEmailRuns). A route
 * whose run sent anything, or failed otherwise, is left as it is.
 */
export function requeueEmailRoutesWithUnreadableDraft(routeIds: readonly bigint[], reason: string): Promise<bigint[]> {
	return AbuseRepository.requeueNeverSentEmailRuns({ routeIds, neverSentFailure: EMAIL_DRAFT_INTEGRITY_FAILURE, reason });
}

/** Dedupe prefix for the single screenshot-free resend after a message-size rejection (`552 5.3.4` / `5.2.3`). */
export const SIZE_RESEND_DEDUPE_PREFIX = "size-resend";

export const sizeResendDedupeKey = (routeId: bigint) => `${SIZE_RESEND_DEDUPE_PREFIX}:${routeId.toString()}`;

/**
 * Queue the single screenshot-free resend for a route rejected for message
 * size (`552 5.3.4` / `5.2.3`). Returns `true` only when a runnable resend job
 * is queued or running; returns `false` if screenshots were already omitted,
 * none were sent, or a prior size-resend already finished (`completed`/`failed`).
 */
export async function queueSizeResendIfEligible(params: {
	route: Pick<AbuseProviderRoute, "id" | "reportId">;
	runId?: bigint;
	error: string;
	omitScreenshots: boolean;
	hasScreenshots: boolean;
}): Promise<boolean> {
	if (params.omitScreenshots || !params.hasScreenshots) return false;
	const dedupeKey = sizeResendDedupeKey(params.route.id);
	const existing = await AbuseRepository.latestJobByDedupeKey(dedupeKey);
	if (existing) return existing.status === "queued" || existing.status === "running";
	const queued = await AbuseRepository.enqueueJobOnce({
		jobType: "send_email",
		reportId: params.route.reportId,
		routeId: params.route.id,
		payload: { retryReason: "message_too_big" },
		dedupeKey,
	});
	if (queued.status !== "queued" && queued.status !== "running") return false;
	await AbuseRepository.appendEvent({
		reportId: params.route.reportId,
		routeId: params.route.id,
		...(params.runId !== undefined ? { runId: params.runId } : {}),
		eventType: "email.size_refusal_retry_queued",
		data: { error: params.error, omittedScreenshots: true },
	});
	return true;
}

/** A permanent 5xx SMTP refusal: retrying the same message will fail again (`worker/index.ts` fails immediately). */
export class PermanentDeliveryError extends Error {
	readonly retryable = false;

	constructor(message: string) {
		super(message);
		this.name = "PermanentDeliveryError";
	}
}

type EmailWorkerServices = Pick<WorkerServices, "markUnknownExternal"> & {
	/** Injectable for deterministic worker tests; production uses the canonical draft builder. */
	createDraft?: typeof createAbuseEmailDraft;
	/** Injectable for deterministic worker tests; production uses the canonical SMTP boundary. */
	send?: typeof sendAbuseEmailRoute;
	/** Injectable raw attachment byte budget override for deterministic tests. */
	maxAttachmentsRawBytes?: number;
};

/**
 * How a send job sends: `redraft` is the resend after our relay refused the
 * report (queueRelayResend), `attachmentsAsText` the resend after the
 * recipient's server refused an attached file (mail/attachment_policy.ts),
 * `hostsUnlinked` the redrafted resend after its spam filter refused the
 * report (mail/content_refusal.ts): the reported hosts unlinked, and none of
 * the files that hold them as links (the phishing mail, xarf.json),
 * `omitScreenshots` the single redrafted resend after a `552 5.3.4` size
 * rejection, shedding optional screenshot attachments.
 */
export type SendEmailOptions = { redraft?: boolean; attachmentsAsText?: boolean; hostsUnlinked?: boolean; omitScreenshots?: boolean };

export function readSendEmailPayload(payload: Record<string, unknown> | null | undefined): SendEmailOptions {
	if (payload?.retryReason === "relay_refused") return { redraft: true };
	if (payload?.retryReason === "attachment_refused") return { attachmentsAsText: true };
	if (payload?.retryReason === "content_refused") return { redraft: true, hostsUnlinked: true };
	if (payload?.retryReason === "message_too_big") return { redraft: true, omitScreenshots: true };
	return {};
}

export async function sendEmail(routeId: bigint, worker: EmailWorkerServices, options: SendEmailOptions = {}): Promise<void> {
	const { route, report, target, evidenceArtifacts, accessSteps } = await routeContext(routeId);
	if (route.routeType !== "email" || !route.verifiedEmail) return;
	if (route.status === "running") {
		// A stale/replayed job can observe the route after the durable email run
		// was claimed but before SMTP settlement. There is no safe way to infer
		// whether DATA crossed the provider boundary, so fail closed instead of
		// silently completing the job and leaving the route stranded in `running`.
		const activeRun = await AbuseRepository.getLatestActiveProviderRunForRoute(route.id);
		const message = "Email delivery was interrupted after its durable run record was created; delivery reconciliation is required before retrying.";
		await worker.markUnknownExternal({ routeId: route.id, runId: activeRun?.id, error: message, reason: "outbound_delivery_interrupted" });
		throw new UnknownExternalStateError(message);
	}
	if (!["verified", "delivery_failed"].includes(route.status)) return;
	const correlationKey = `email-run:${route.id.toString()}`;
	const caseUrl = abuseEmailCaseUrl(report.submissionId);
	const existing = route.status === "delivery_failed" ? await AbuseRepository.getProviderRunByCorrelationKey(correlationKey) : undefined;
	// Once unlinked or screenshot-stripped, a route's report stays so: a plain retry (e.g. a temporary 4xx bounce) must not bring the refused links or oversized screenshots back.
	const hostsUnlinked = options.hostsUnlinked || asRecord(existing?.providerPayload)?.hostsUnlinked === true;
	const omitScreenshots = options.omitScreenshots || asRecord(existing?.providerPayload)?.omitScreenshots === true;
	const approved = Boolean(approvalDraftOf(route));
	let routeArtifacts: Awaited<ReturnType<typeof AbuseRepository.listRouteArtifacts>>;
	try {
		routeArtifacts = await AbuseRepository.listRouteArtifacts(route.id, ROUTE_MAIL_ATTACHMENT_KINDS);
	} catch (error) {
		if (!approved) throw error;
		const diagnostic = `Mandatory approved referral attachment could not be read before SMTP: ${boundedErrorText(error)}`;
		await holdEmailRouteForReview({
			routeId: route.id,
			correlationKey,
			reason: "mandatory_attachment_integrity_failure",
			error: diagnostic,
		});
		throw new PermanentDeliveryError(diagnostic);
	}
	const mandatoryArtifacts = approved
		? routeArtifacts.filter((artifact) => artifact.kind === "referral_attachment")
		: [];
	for (const artifact of mandatoryArtifacts) {
		if (artifact.blob.byteLength !== artifact.size || sha256Hex(artifact.blob) !== artifact.sha256) {
			const diagnostic = `Mandatory approved referral attachment (${artifact.name}) failed integrity verification before SMTP; delivery was stopped for operator review.`;
			await holdEmailRouteForReview({
				routeId: route.id,
				correlationKey,
				reason: "mandatory_attachment_integrity_failure",
				error: diagnostic,
				data: { filename: artifact.name, expectedSize: artifact.size, actualSize: artifact.blob.byteLength },
			});
			throw new PermanentDeliveryError(diagnostic);
		}
	}
	const mandatoryIds = new Set(mandatoryArtifacts.map((artifact) => artifact.id));
	const mandatoryFiles = mandatoryArtifacts.map((artifact) => ({ filename: artifact.name, mimeType: artifact.mimeType, content: artifact.blob }));
	const optionalFiles = [...routeArtifacts, ...evidenceArtifacts]
		.filter((artifact, index, all) => !mandatoryIds.has(artifact.id) && all.findIndex((candidate) => candidate.id === artifact.id) === index)
		.slice(0, Math.max(0, 15 - mandatoryFiles.length))
		.map((artifact) => ({ filename: artifact.name, mimeType: artifact.mimeType, content: artifact.blob }))
		.filter((file) => !hostsUnlinked || !isFilteredFile(file))
		.filter((file) => !omitScreenshots || !isImageAttachment(file));
	const rawEvidence = [...mandatoryFiles, ...optionalFiles];
	const mandatoryCount = mandatoryFiles.length;
	// Derive XARF messaging headers from the unreduced original `.eml` before
	// budgeting so an oversized `.eml` replaced with a header excerpt still yields
	// a complete XARF messaging/spam report.
	const message = await xarfMessageOf(rawEvidence);
	const xarfOnly = getProviderSubmissionProviderForMailbox(route.verifiedEmail)?.definition.emailFallback?.format === "xarf";
	const defaultBudget = xarfOnly
		? MAX_XARF_ONLY_ATTACHMENTS_RAW_BYTES
		: Math.max(0, MAX_EMAIL_ATTACHMENTS_RAW_BYTES - (hostsUnlinked ? 0 : XARF_ATTACHMENT_RESERVE_BYTES));
	const attachmentBudget = worker.maxAttachmentsRawBytes ?? defaultBudget;
	const { attachments: evidence, droppedMandatory } = await fitAttachmentsToBudget(rawEvidence, {
		maxRawBytes: attachmentBudget,
		...(mandatoryCount > 0 ? { isMandatory: (_attachment, index) => index < mandatoryCount } : {}),
	});
	if (droppedMandatory?.length) {
		const missingNames = droppedMandatory.map((file) => file.filename).join(", ");
		const diagnostic = `Mandatory approved referral attachment(s) (${missingNames}) cannot fit intact within the ${attachmentBudget} byte outbound email attachment budget; SMTP delivery was stopped for operator review.`;
		await holdEmailRouteForReview({
			routeId: route.id,
			correlationKey,
			reason: "mandatory_attachment_budget_exceeded",
			error: diagnostic,
			data: {
				maxRawBytes: attachmentBudget,
				droppedMandatory: droppedMandatory.map((file) => ({ filename: file.filename, bytes: file.content.byteLength })),
			},
		});
		throw new PermanentDeliveryError(diagnostic);
	}
	const allowedDraftUrls = await allowedAbuseEmailDraftUrls({
		report,
		target,
		route,
		evidence: rawEvidence,
		...(accessSteps ? { accessSteps } : {}),
	});
	const asText = options.attachmentsAsText || refusesAttachedFiles(route.verifiedEmail);
	const asSent = (files: typeof evidence) => asText ? attachmentsAsText(files) : files;
	const attachments = mandatoryCount > 0
		? [...evidence.slice(0, mandatoryCount), ...asSent(evidence.slice(mandatoryCount))]
		: asSent(evidence);
	let draft: AbuseEmailDraft | undefined;
	let providerPayload: Record<string, unknown>;
	// A resend after our relay refused the report is drafted anew: the provider never received the
	// first one, and a report drafted before the case tag and hosting address existed went out without them.
	if (route.status === "delivery_failed" && !options.redraft) {
		const persisted = existing && readVerifiedEmailDraft(existing.providerPayload, {
			recipient: route.verifiedEmail,
			description: report.description,
			target: target.normalizedTarget,
			observedUrls: target.observedUrls,
			allowedUrls: allowedDraftUrls,
		});
		if (!existing || !persisted) {
			await worker.markUnknownExternal({ routeId: route.id, runId: existing?.id, error: EMAIL_DRAFT_INTEGRITY_FAILURE, reason: "email_draft_integrity_failure" });
			throw new UnknownExternalStateError(EMAIL_DRAFT_INTEGRITY_FAILURE);
		}
		draft = persisted;
		providerPayload = existing.providerPayload;
	} else {
		const created = await (worker.createDraft ?? createAbuseEmailDraft)({
			report,
			target,
			route,
			recipient: route.verifiedEmail,
			attachmentNames: attachments.map((attachment) => attachment.filename),
			attachmentMimeTypes: rawEvidence.map((attachment) => attachment.mimeType),
			evidence: attachments,
			...(accessSteps ? { accessSteps } : {}),
		});
		draft = hostsUnlinked ? unlinkedDraft(created, { reported: [target.normalizedTarget, ...target.observedUrls], keepUrls: [serviceIdentity.url, report.legalBrandUrl] }) : created;
		providerPayload = verifiedEmailProviderPayload({
			target: target.normalizedTarget,
			observedUrls: target.observedUrls,
			recipient: route.verifiedEmail,
			email: draft,
			hostsUnlinked,
			omitScreenshots,
		});
	}
	// Every report with an XARF type carries it as xarf.json beside its files, for desks
	// whose tooling reads XARF. A mailbox whose provider names XARF as its mail format is
	// run by tooling that reads nothing else: its mail is the XARF report, files inside.
	const sourceIp = hostingAddress(route, target);
	const xarf = hostsUnlinked ? undefined : buildXarfReport({
		reportId: crypto.randomUUID(),
		allegationCategory: report.allegationCategory,
		observedAt: report.createdAt,
		target: target.normalizedTarget,
		observedUrls: target.observedUrls,
		...(sourceIp ? { sourceIp } : {}),
		legalBrandUrl: report.legalBrandUrl,
		description: draft.subject,
		...(caseUrl ? { caseUrl } : {}),
		...(message ? { message } : {}),
		...(xarfOnly ? { evidence } : {}),
	});
	const sentAttachments = xarf && !xarfOnly ? [...attachments, ...asSent([xarfAttachment(xarf)])] : attachments;
	const delivery = await AbuseRepository.beginEmailDelivery({
		routeId: route.id,
		correlationKey,
		providerPayload,
	});
	if (!delivery) return;
	const run = delivery.run;
	// A delivery retry uses the draft the run holds: the first attempt's for a
	// plain retry, so recipient-facing prose is never regenerated once a
	// provider may have read it.
	const persistedDraft = readVerifiedEmailDraft(run.providerPayload, {
		recipient: route.verifiedEmail,
		description: report.description,
		target: target.normalizedTarget,
		observedUrls: target.observedUrls,
		allowedUrls: allowedDraftUrls,
	});
	if (!persistedDraft) {
		await worker.markUnknownExternal({ routeId: route.id, runId: run.id, error: EMAIL_DRAFT_INTEGRITY_FAILURE, reason: "email_draft_integrity_failure" });
		throw new UnknownExternalStateError(EMAIL_DRAFT_INTEGRITY_FAILURE);
	}
	let retryReplyAddress: string | undefined;
	if (!delivery.created) {
		const outbound = await AbuseRepository.getOutboundMailForRun(run.id);
		if (delivery.previousDeliveryFailed && outbound?.status === "failed") {
			// SMTP explicitly reported the prior delivery failure. Retrying that
			// outcome is safe only with the same durable correlation/reply identity.
			retryReplyAddress = outbound.replyAddress ?? undefined;
		} else if (delivery.preparationFailedWithoutOutbound && !outbound) {
			// `recoverEmailPreparationFailure` proved the prior attempt failed before
			// persisting any outbound message or touching SMTP, so retrying on the
			// same run with a fresh reply identity is safe.
			retryReplyAddress = undefined;
		} else {
			const message = "Email delivery was interrupted after its durable run record was created; resend is unsafe without delivery reconciliation.";
			await worker.markUnknownExternal({ routeId: route.id, runId: run.id, error: message, reason: "outbound_delivery_interrupted" });
			throw new UnknownExternalStateError(message);
		}
	}
	let result: Awaited<ReturnType<typeof sendAbuseEmailRoute>>;
	try {
		result = await (worker.send ?? sendAbuseEmailRoute)({
			routeId: route.id,
			runId: run.id,
			reportId: report.id,
			recipient: route.verifiedEmail,
			subject: persistedDraft.subject,
			body: persistedDraft.body,
			attachments: sentAttachments,
			correlationKey,
			replyAddress: retryReplyAddress,
			...(xarf && xarfOnly ? { xarf } : {}),
		});
	} catch (error) {
		// MIME construction, local artifact persistence, and outbound-message
		// persistence all happen before SMTP. Those failures are therefore
		// safely retryable, but only after the claimed route/run are atomically
		// returned to the known delivery-failed state. Do not let a normal job
		// retry strand this route in `running`.
		const failure = boundedErrorText(error);
		if (isSafeEmailDeliveryFailure(error) && await AbuseRepository.recoverEmailPreparationFailure({ runId: run.id, error: failure })) {
			throw new RetryableDeliveryError(failure);
		}

		// A correlated bounce can settle the same run between local persistence
		// and this catch block. That is a stronger, known outcome; leave its
		// durable retry job in charge instead of downgrading it to an ambiguity.
		const [currentRun, currentRoute] = await Promise.all([
			AbuseRepository.getProviderRun(run.id),
			AbuseRepository.getRoute(route.id),
		]);
		if (currentRun?.executionStatus === "failed" && currentRoute?.status === "delivery_failed") return;

		const message = `Email delivery failed after the route was claimed but could not be safely recovered: ${failure}`;
		await worker.markUnknownExternal({ routeId: route.id, runId: run.id, error: message, reason: "email_preparation_recovery_conflict" });
		throw new UnknownExternalStateError(message);
	}
	if (result.status === "sent") {
		const settled = await AbuseRepository.settleEmailDelivery({
			runId: run.id,
			expectedRunStatus: "starting",
			expectedRouteStatus: "running",
			outcome: "sent",
		});
		if (settled) {
			await AbuseRepository.enqueueJob({ jobType: "monitor_provider_reply", reportId: report.id, routeId: route.id, runId: run.id, payload: {}, dedupeKey: `monitor:${run.id.toString()}`, nextAttemptAt: new Date(Date.now() + DAY_MS) });
		} else {
			const [currentRun, currentRoute] = await Promise.all([
				AbuseRepository.getProviderRun(run.id),
				AbuseRepository.getRoute(route.id),
			]);
			if (currentRun?.executionStatus === "delivered" && ["awaiting_provider_reply", "acknowledged"].includes(currentRoute?.status ?? "")) return;
			if (currentRun?.executionStatus === "failed" && currentRoute?.status === "delivery_failed") return;
			const message = "SMTP accepted the abuse report, but its durable delivery settlement could not be verified.";
			await worker.markUnknownExternal({ routeId: route.id, runId: run.id, error: message, reason: "email_delivery_settlement_conflict" });
			throw new UnknownExternalStateError(message);
		}
	} else if (result.status === "unknown_external_state") {
		const message = `SMTP delivery may have crossed the provider boundary: ${result.error ?? "transport response was lost"}`;
		await worker.markUnknownExternal({ routeId: route.id, runId: run.id, error: message, reason: "smtp_delivery_ambiguous" });
		throw new UnknownExternalStateError(message);
	} else {
		const settled = await AbuseRepository.settleEmailDelivery({
			runId: run.id,
			expectedRunStatus: "starting",
			expectedRouteStatus: "running",
			outcome: "failed",
			failureReason: result.error,
		});
		if (!settled) {
			const [currentRun, currentRoute] = await Promise.all([
				AbuseRepository.getProviderRun(run.id),
				AbuseRepository.getRoute(route.id),
			]);
			if (currentRun?.executionStatus === "failed" && currentRoute?.status === "delivery_failed") return;
			const message = "SMTP rejected the abuse report, but its durable failure settlement could not be verified.";
			await worker.markUnknownExternal({ routeId: route.id, runId: run.id, error: message, reason: "email_delivery_settlement_conflict" });
			throw new UnknownExternalStateError(message);
		}
		const failure = result.error ?? "SMTP delivery was rejected before provider acceptance.";
		if (result.rejection === "permanent") {
			if (isMessageSizeRejection(failure) && await queueSizeResendIfEligible({
				route,
				runId: run.id,
				error: failure,
				omitScreenshots,
				hasScreenshots: evidence.some(isImageAttachment),
			})) {
				return;
			}
			throw new PermanentDeliveryError(failure);
		}
		throw new RetryableDeliveryError(failure);
	}
}
