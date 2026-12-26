import { randomUUID } from "node:crypto";

import { serviceIdentity } from "../../network/service_identity";
import { errorText as describeError } from "../../util/error_text";
import { asRecord } from "../../util/values";
import { hashStableJson } from "../../util/hash";
import { OperatorActionError } from "../approval/operator_error";
import { decisionFollowUpKey, questionReplyKey } from "../mail/correlation";
import { isFilteredFile } from "../mail/attachment_policy";
import { routeRequiresUnlinkedHosts, unlinkedTexts } from "../mail/content_refusal";
import { sendAbuseEmailRoute } from "../mail/send";
import { getProviderSubmissionProvider } from "../providers";
import { verifiedDomainsForEmailRoute } from "../providers/email";
import { ProviderSubmissionRejectedError, type DecisionAnswerChannel, type ProviderSubmittedAttachment } from "../providers/submission_contracts";
import { AbuseRepository } from "../repository";
import type { AbuseMailMessage, AbuseProviderRoute } from "../schema";
import { registrableDomain } from "../security/security";
import { UnknownExternalStateError } from "../worker/shared";
import type { AttachableFile } from "./tools";

const MAILBOX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const NO_REPLY_MAILBOX = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster)@/i;
/** How long one sender holds a notice's correlation key: longer than a browser form takes to file it. */
const NOTICE_CLAIM_MS = 30 * 60_000;

/** A message on a route after its report: an answer to the provider's decision, or news about the reported site. */
export type RouteMessage = {
	route: Pick<AbuseProviderRoute, "id" | "reportId" | "targetId">;
	runId: bigint;
	confirmationId: string;
	/** The URLs the route's report named. */
	reportedUrls: readonly string[];
	/** Public case page URL, when the report belongs to a case. */
	caseUrl?: string;
	subject: string;
	body: string;
	attachments: AttachableFile[];
	/** The message's idempotency marker: its outbound record carries it, so it is never sent twice. */
	correlationKey: string;
	/** Inbound message bodies already received on this route, oldest first. */
	inboundMessages?: readonly string[];
};

/**
 * The message as a mail on its route may carry it. A route whose report a
 * spam filter refused (via SMTP bounce `hostsUnlinked` on its `email-run`, or
 * via an inbound rejected reply flagging the message as suspicious/spam) sends
 * every later mail with the reported hosts unlinked and without the files that
 * hold them as links, or the same filter refuses it.
 */
async function asRouteMail(message: RouteMessage): Promise<Pick<RouteMessage, "subject" | "body" | "attachments">> {
	const run = await AbuseRepository.getProviderRunByCorrelationKey(`email-run:${message.route.id.toString()}`);
	const needsUnlink = asRecord(run?.providerPayload)?.hostsUnlinked === true
		|| routeRequiresUnlinkedHosts(run, await AbuseRepository.listMailForReport(message.route.reportId), message.route.id);
	const target = needsUnlink ? await AbuseRepository.getTarget(message.route.targetId) : undefined;
	if (!target) return message;
	const report = await AbuseRepository.getReport(message.route.reportId);
	const [subject, body] = unlinkedTexts([message.subject, message.body], { reported: [target.normalizedTarget, ...target.observedUrls], keepUrls: [serviceIdentity.url, report?.legalBrandUrl] });
	return { subject: subject!, body: body!, attachments: message.attachments.filter((file) => !isFilteredFile(file)) };
}

/** Mail the message; its outbound record, under its correlation key, keeps it from being sent twice. */
export async function messageByMail(
	message: RouteMessage & { recipient: string; replyAddress?: string; inReplyTo?: string; references?: string[] },
	send: typeof sendAbuseEmailRoute = sendAbuseEmailRoute,
): Promise<string | null> {
	return deliverMail({ ...message, ...await asRouteMail(message) }, send);
}

async function deliverMail(
	message: RouteMessage & { recipient: string; replyAddress?: string; inReplyTo?: string; references?: string[] },
	send: typeof sendAbuseEmailRoute = sendAbuseEmailRoute,
): Promise<string | null> {
	const result = await send({
		...(message.replyAddress ? { replyAddress: message.replyAddress } : {}),
		...(message.inReplyTo ? { inReplyTo: message.inReplyTo } : {}),
		...(message.references?.length ? { references: message.references } : {}),
		routeId: message.route.id,
		runId: message.runId,
		reportId: message.route.reportId,
		recipient: message.recipient,
		subject: message.subject,
		body: message.body,
		attachments: message.attachments,
		correlationKey: message.correlationKey,
	});
	if (result.status === "unknown_external_state") throw new UnknownExternalStateError(`The message to ${message.recipient} may have been sent: ${result.error ?? "SMTP outcome unknown"}`);
	if (result.status !== "sent") throw new Error(`The message to ${message.recipient} was not sent: ${result.error ?? "SMTP failure"}`);
	return result.rfcMessageId ?? null;
}

/**
 * File the message through the provider's form. Its record is written right
 * before the request that files it, under its correlation key: a failure
 * before that is retried by the job, a failure of that request is never
 * repeated, and a named refusal settles the record as failed.
 */
export async function messageThroughForm(message: RouteMessage & { channel: Extract<DecisionAnswerChannel, { kind: "form" }> }): Promise<string> {
	let recorded: bigint | undefined;
	const markSending = async (uploaded?: ReadonlyArray<ProviderSubmittedAttachment>) => {
		const attachmentsToRecord = uploaded ?? message.attachments;
		const attachmentArtifactIds = await Promise.all(
			attachmentsToRecord.map((attachment) =>
				AbuseRepository.saveArtifact({
					reportId: message.route.reportId,
					routeId: message.route.id,
					runId: message.runId,
					name: attachment.filename,
					kind: "outbound_provider_attachment",
					mimeType: attachment.mimeType,
					buffer: attachment.content,
					metadata: { channel: message.channel.name, correlationKey: message.correlationKey },
				}),
			),
		);
		recorded = await AbuseRepository.createOutboundProviderMessage({
			reportId: message.route.reportId,
			routeId: message.route.id,
			runId: message.runId,
			to: message.channel.name,
			subject: message.subject,
			textBody: message.body,
			correlationKey: message.correlationKey,
			attachmentArtifactIds,
		});
	};
	try {
		await message.channel.submit({
			confirmationId: message.confirmationId,
			reportedUrls: message.reportedUrls,
			...(message.caseUrl ? { caseUrl: message.caseUrl } : {}),
			body: message.body,
			attachments: message.attachments,
			...(message.inboundMessages ? { inboundMessages: message.inboundMessages } : {}),
		}, markSending);
	} catch (error) {
		if (recorded === undefined) throw error;
		if (error instanceof ProviderSubmissionRejectedError) {
			await AbuseRepository.settleOutboundMail({ messageId: recorded, status: "failed", error: describeError(error) });
			throw error;
		}
		throw new UnknownExternalStateError(`The message through ${message.channel.name} may have been filed: ${describeError(error)}`);
	}
	if (recorded === undefined) throw new Error(`${message.channel.name} filed the message without recording it first.`);
	await AbuseRepository.settleOutboundMail({ messageId: recorded, status: "sent" });
	return recorded.toString();
}

/**
 * Where a route takes more evidence after its report, as the provider
 * itself named it: the mailbox a mail report went to (a reply to that
 * report), or the follow-up channel of a provider that defines one
 * (Cloudflare's abusereply@cloudflare.com, Eranet's supplement form) with
 * the receipt it names the report by. Undefined for a provider without one,
 * or a report not delivered yet.
 */
type NoticeChannel =
	| { kind: "email"; recipient: string; subject: string; runId: bigint; confirmationId: string; replyAddress?: string; inReplyTo?: string; references?: string[]; threadToken?: string }
	| { kind: "form"; recipient: string; channel: Extract<DecisionAnswerChannel, { kind: "form" }>; subject: string; runId: bigint; confirmationId: string; inboundMessages: string[] };

/** Accept an inbound reply address only when it belongs to the same registrable domain as the route's verified mailbox and is not a no-reply address. */
function verifiedSameDomainReplyAddress(verifiedEmail: string, candidate: string | null | undefined): string | undefined {
	if (!candidate) return undefined;
	const address = candidate.split(",")[0]?.trim().replace(/^<|>$/g, "").toLowerCase();
	if (!address || !MAILBOX.test(address) || NO_REPLY_MAILBOX.test(address)) return undefined;
	const allowed = verifiedDomainsForEmailRoute(verifiedEmail);
	const domain = address.slice(address.lastIndexOf("@") + 1);
	const root = registrableDomain(domain);
	return root && allowed.includes(root) ? address : undefined;
}

export type EmailReplyThread = {
	recipient: string;
	subject: string;
	confirmationId?: string;
	replyAddress?: string;
	inReplyTo?: string;
	references: string[];
};

/**
 * Resolve the in-thread email reply target for an email route: `Re: <subject>`,
 * `In-Reply-To`, `References`, our own correlation `replyAddress`, and a
 * verified same-domain recipient (falling back to `route.verifiedEmail`).
 */
export function emailReplyThread(
	route: Pick<AbuseProviderRoute, "id" | "verifiedEmail">,
	messages: readonly AbuseMailMessage[],
	options: { triggerMessageId?: bigint; fallbackSubject?: string } = {},
): EmailReplyThread | undefined {
	if (!route.verifiedEmail) return undefined;
	const routeMessages = messages.filter((message) => message.routeId === route.id);
	const report = routeMessages.find((message) => message.direction === "outbound" && message.status === "sent" && message.correlationKey === `email-run:${route.id.toString()}`)
		?? routeMessages.find((message) => message.direction === "outbound" && message.status === "sent");
	const answer = (options.triggerMessageId !== undefined
		? routeMessages.find((message) => message.id === options.triggerMessageId && message.direction === "inbound")
		: undefined)
		?? routeMessages.findLast((message) => message.direction === "inbound" && message.kind !== "bounce" && message.classification !== "bounce" && message.classification !== "relay_refused");
	const threadSubject = answer?.subject?.trim() || report?.subject?.trim() || options.fallbackSubject?.trim();
	if (!threadSubject) return undefined;
	const subject = /^re:/i.test(threadSubject) ? threadSubject : `Re: ${threadSubject}`;
	const recipient = verifiedSameDomainReplyAddress(route.verifiedEmail, answer?.replyAddress)
		?? verifiedSameDomainReplyAddress(route.verifiedEmail, answer?.fromAddress)
		?? route.verifiedEmail;
	const inReplyTo = answer?.messageId?.trim() || report?.messageId?.trim() || undefined;
	const references = [...new Set([
		report?.messageId,
		...(answer?.references ?? []),
		answer?.inReplyTo,
		answer?.messageId,
	].map((ref) => ref?.trim()).filter((ref): ref is string => Boolean(ref)))];
	return {
		recipient,
		subject,
		...(report?.messageId ? { confirmationId: report.messageId } : {}),
		...(report?.replyAddress ? { replyAddress: report.replyAddress } : {}),
		...(inReplyTo ? { inReplyTo } : {}),
		references,
	};
}

/**
 * Resolve the inbound email thread for a `provider_submission` route whose
 * `noticeChannel` replies by email inside the provider's case thread (such as
 * Salesforce Email-to-Case). Prefers `triggerMessageId`, then the latest
 * non-bounce human reply (skipping no-reply auto-acks when a reply exists).
 */
export function providerInboundEmailThread(
	routeId: bigint,
	messages: readonly AbuseMailMessage[],
	options: { triggerMessageId?: bigint; fallbackSubject: string },
): { subject: string; inReplyTo?: string; references: string[] } {
	const inbound = messages.filter((message) =>
		message.routeId === routeId
		&& message.direction === "inbound"
		&& message.kind !== "bounce"
		&& message.classification !== "bounce"
		&& message.classification !== "relay_refused");
	const answer = (options.triggerMessageId !== undefined ? inbound.find((message) => message.id === options.triggerMessageId) : undefined)
		?? inbound.findLast((message) => {
			const sender = message.fromAddress?.split(",")[0]?.trim().replace(/^<|>$/g, "").toLowerCase();
			return Boolean(sender && !NO_REPLY_MAILBOX.test(sender));
		})
		?? inbound.at(-1);
	const rawSubject = answer?.subject?.trim() || options.fallbackSubject.trim();
	const subject = /^re:/i.test(rawSubject) ? rawSubject : `Re: ${rawSubject}`;
	const inReplyTo = answer?.messageId?.trim() || undefined;
	const references = [...new Set([
		...(answer?.references ?? []),
		answer?.inReplyTo,
		answer?.messageId,
	].map((ref) => ref?.trim()).filter((ref): ref is string => Boolean(ref)))];
	return { subject, ...(inReplyTo ? { inReplyTo } : {}), references };
}

/** Append a provider threading marker (e.g. Salesforce `thread::...::`) when not already present in the body. */
export function withThreadToken(body: string, token: string | undefined): string {
	const trimmed = token?.trim();
	if (!trimmed || body.includes(trimmed)) return body;
	return `${body.trimEnd()}\n\n${trimmed}`;
}

/**
 * The provider's own channel for more messages on a report it took with a
 * receipt, when it defines one and it takes this message: a form that refuses
 * a message without a file takes none that has none.
 */
function providerNoticeChannel(
	route: Pick<AbuseProviderRoute, "routeType" | "providerRegistryKey">,
	receipt: string | null,
	withAttachments: boolean,
	providerFor: typeof getProviderSubmissionProvider = getProviderSubmissionProvider,
	inboundMessages?: readonly string[],
): DecisionAnswerChannel | undefined {
	const channel = route.routeType === "provider_submission" ? providerFor(route.providerRegistryKey)?.noticeChannel : undefined;
	if (!channel || !receipt) return undefined;
	if (channel.kind === "form" && channel.requiresAttachment && !withAttachments) return undefined;
	if (channel.available && (!inboundMessages || !channel.available({ inboundMessages }))) return undefined;
	return channel;
}

/** Whom a channel reaches: a mailbox, or the provider's form by name. */
const channelRecipient = (channel: DecisionAnswerChannel): string => (channel.kind === "email" ? channel.replyAddress : channel.name);

/**
 * Where a route's text-only notice goes, as far as its record tells before
 * sending: the mailbox of a mail report, or the provider's follow-up channel
 * for a report it took with a receipt.
 */
export function noticeRecipient(route: Pick<AbuseProviderRoute, "routeType" | "providerRegistryKey" | "verifiedEmail">, confirmationId: string | null, providerFor?: typeof getProviderSubmissionProvider): string | undefined {
	if (route.routeType === "email") return route.verifiedEmail ?? undefined;
	const channel = providerNoticeChannel(route, confirmationId, false, providerFor);
	return channel && channelRecipient(channel);
}

function inboundMessagesOf(routeId: bigint, mail: readonly AbuseMailMessage[]): string[] {
	return mail
		.filter((message) => message.routeId === routeId && message.direction === "inbound")
		.map((message) => message.textBody ?? "")
		.filter(Boolean);
}

/**
 * Where a route's notice goes. `subject` names a message to a provider's own
 * channel by the report's receipt (a mail route answers in its report's
 * thread instead). A form that refuses a message without a file takes no
 * notice that has none.
 */
async function noticeChannelOf(
	route: AbuseProviderRoute,
	notice: { subject?: (receipt: string) => string; attachments: readonly AttachableFile[]; questionId?: bigint },
	mail: readonly AbuseMailMessage[],
	providerFor: typeof getProviderSubmissionProvider = getProviderSubmissionProvider,
): Promise<NoticeChannel | undefined> {
	const run = await AbuseRepository.getLatestProviderRunForRoute(route.id);
	if (!run) return undefined;
	if (route.routeType === "email" && route.verifiedEmail) {
		const messages = mail.filter((message) => message.routeId === route.id);
		const report = messages.find((message) => message.direction === "outbound" && message.status === "sent" && message.correlationKey === `email-run:${route.id.toString()}`);
		if (!report?.subject) return undefined;
		const thread = emailReplyThread(route, messages, { triggerMessageId: notice.questionId });
		if (!thread) return undefined;
		// Replies come back on the route's own reply address, like the provider's answer to the report did.
		return {
			kind: "email",
			recipient: thread.recipient,
			subject: thread.subject,
			runId: run.id,
			confirmationId: thread.confirmationId ?? run.correlationKey,
			...(thread.replyAddress ? { replyAddress: thread.replyAddress } : {}),
			...(thread.inReplyTo ? { inReplyTo: thread.inReplyTo } : {}),
			...(thread.references.length ? { references: thread.references } : {}),
		};
	}
	const inboundMessages = inboundMessagesOf(route.id, mail);
	const channel = providerNoticeChannel(route, run.confirmationId, notice.attachments.length > 0, providerFor, inboundMessages);
	if (!channel) return undefined;
	const receipt = run.confirmationId!;
	if (channel.kind === "email") {
		const thread = channel.threadInbound
			? providerInboundEmailThread(route.id, mail, { triggerMessageId: notice.questionId, fallbackSubject: notice.subject?.(receipt) ?? channel.subject(receipt) })
			: undefined;
		const threadToken = channel.threadToken?.(inboundMessages);
		return {
			kind: "email",
			recipient: channelRecipient(channel),
			subject: notice.subject?.(receipt) ?? thread?.subject ?? channel.subject(receipt),
			runId: run.id,
			confirmationId: receipt,
			...(thread?.inReplyTo ? { inReplyTo: thread.inReplyTo } : {}),
			...(thread?.references.length ? { references: thread.references } : {}),
			...(threadToken ? { threadToken } : {}),
		};
	}
	return { kind: "form", recipient: channelRecipient(channel), channel, subject: notice.subject?.(receipt) ?? `Additional evidence for report ${receipt}`, runId: run.id, confirmationId: receipt, inboundMessages };
}

export type RouteNotice = {
	/** Pin an explicitly reviewed answer to a particular inbound question. */
	questionId?: bigint;
	approvedRevision?: string;
	body: string;
	attachments: AttachableFile[];
	correlationKey: string;
	/** The URLs a form message is about: the route's target's by default, every route's of a submission told at once. */
	reportedUrls?: readonly string[];
	/** The subject of a message to a provider's own channel, by the report's receipt; the channel's own by default. */
	subject?: (receipt: string) => string;
};

/** `in_flight`: another sender holds the notice's claim right now; whether it goes out is not known yet. */
export type NoticeOutcome = { status: "sent"; to: string; messageId: string | null } | { status: "already_sent" } | { status: "in_flight" } | { status: "no_channel" };

/** What sending a notice would do, without sending it: where it goes and under which subject. */
export type NoticePlan = { status: "would_send"; to: string; subject: string; channel: "email" | "form"; review?: { body: string; revision: string } } | { status: "already_sent" } | { status: "no_channel" };

type NoticeDependencies = { send?: typeof sendAbuseEmailRoute; providerFor?: typeof getProviderSubmissionProvider; signal?: AbortSignal };

/** The notice's channel, unless a message under its correlation key was sent or may be in flight (one that definitely failed may go again). */
async function pendingNotice(route: AbuseProviderRoute, notice: RouteNotice, providerFor?: typeof getProviderSubmissionProvider): Promise<NoticeChannel | "already_sent" | "no_channel"> {
	const mail = await AbuseRepository.listMailForReport(route.reportId);
	if (mail.some((message) => message.direction === "outbound" && message.correlationKey === notice.correlationKey && message.status !== "failed")) return "already_sent";
	if (notice.questionId !== undefined && !mail.some((message) => message.id === notice.questionId && message.routeId === route.id && message.direction === "inbound")) return "no_channel";
	return (await noticeChannelOf(route, notice, mail, providerFor)) ?? "no_channel";
}

/** Resolve the text once, including provider thread markers and address formatting.
 * The reviewing operator and the sender see exactly the same message. */
async function prepareNotice(route: AbuseProviderRoute, notice: RouteNotice, channel: NoticeChannel) {
	const target = await AbuseRepository.getTarget(route.targetId);
	const message: RouteMessage = {
		route, runId: channel.runId, confirmationId: channel.confirmationId,
		reportedUrls: notice.reportedUrls ?? target?.observedUrls ?? [],
		subject: channel.subject, body: channel.kind === "email" ? withThreadToken(notice.body, channel.threadToken) : notice.body,
		attachments: notice.attachments, correlationKey: notice.correlationKey,
	};
	if (channel.kind === "email") Object.assign(message, await asRouteMail(message));
	const revision = notice.questionId === undefined ? undefined : hashStableJson({
		routeId: route.id, questionId: notice.questionId, runId: channel.runId, confirmation: channel.confirmationId,
		to: channel.recipient, channel: channel.kind, subject: message.subject, body: message.body, urls: message.reportedUrls,
		...(channel.kind === "email" ? { inReplyTo: channel.inReplyTo, replyAddress: channel.replyAddress, references: channel.references } : {}),
	});
	return { message, revision };
}

/** Where a notice would go, read like `sendRouteNotice` reads it; nothing is sent or recorded. */
export async function planRouteNotice(route: AbuseProviderRoute, notice: RouteNotice, dependencies: Pick<NoticeDependencies, "providerFor"> = {}): Promise<NoticePlan> {
	const channel = await pendingNotice(route, notice, dependencies.providerFor);
	if (typeof channel === "string") return { status: channel };
	const { message, revision } = await prepareNotice(route, notice, channel);
	return { status: "would_send", to: channel.recipient, subject: message.subject, channel: channel.kind,
		...(revision ? { review: { body: message.body, revision } } : {}) };
}

/**
 * Send a message about the reported site on a route through its channel,
 * once per correlation key: a message recorded under the key as sent or in
 * flight is never sent again; one that definitely failed may be sent again.
 * The key is claimed (`abuse_locks`) from the check to the record, so two
 * senders at once (a double click, the script beside the API) send it once:
 * the one that finds it claimed is told it is in flight, since the holder may
 * still fail.
 */
export async function sendRouteNotice(route: AbuseProviderRoute, notice: RouteNotice, dependencies: NoticeDependencies = {}): Promise<NoticeOutcome> {
	const claim = `notice:${notice.correlationKey}`;
	const owner = randomUUID();
	if (!(await AbuseRepository.tryAcquireLock(claim, owner, NOTICE_CLAIM_MS))) return { status: "in_flight" };
	try {
		const channel = await pendingNotice(route, notice, dependencies.providerFor);
		if (typeof channel === "string") return { status: channel };
		const { message, revision } = await prepareNotice(route, notice, channel);
		if (revision && revision !== notice.approvedRevision) throw new OperatorActionError("The provider thread changed. Review the reply again.");
		dependencies.signal?.throwIfAborted();
		const messageId = channel.kind === "email"
			? await deliverMail({
				...message,
				recipient: channel.recipient,
				...(channel.replyAddress ? { replyAddress: channel.replyAddress } : {}),
				...(channel.inReplyTo ? { inReplyTo: channel.inReplyTo } : {}),
				...(channel.references?.length ? { references: channel.references } : {}),
			}, dependencies.send)
			: await messageThroughForm({ ...message, channel: channel.channel, inboundMessages: channel.inboundMessages });
		return { status: "sent", to: channel.recipient, messageId };
	} finally {
		await AbuseRepository.releaseLock(claim, owner);
	}
}

/**
 * An operator's own message on a route, through the route's channel like
 * every notice (its report's mail thread, or the provider's own channel by
 * its receipt), recorded on the case: `provider_decision.followed_up` when it
 * answers a provider decision (`decisionState`, shown on the case page), else
 * `route.follow_up_sent`. One answer per route and decision; a plain
 * follow-up is keyed by when it was asked for. A dry run sends and records
 * nothing and says where the message would go.
 */
export async function sendOperatorFollowUp(
	params: { routeId: bigint; summary: string; body: string; attachments?: AttachableFile[]; subject?: string; decisionState?: string; dryRun?: boolean; questionId?: bigint; approvedRevision?: string },
	dependencies: NoticeDependencies & { now?: () => Date } = {},
): Promise<NoticePlan | NoticeOutcome> {
	const route = await AbuseRepository.getRoute(params.routeId);
	if (!route) throw new Error(`Route ${params.routeId.toString()} does not exist.`);
	const at = (dependencies.now?.() ?? new Date()).toISOString();
	const subject = params.subject;
	const notice: RouteNotice = {
		body: params.body,
		attachments: params.attachments ?? [],
		correlationKey: params.questionId !== undefined ? questionReplyKey(route.id, params.questionId)
			: params.decisionState ? decisionFollowUpKey(route.id, params.decisionState) : `follow-up:${route.id.toString()}:${at}`,
		...(params.questionId !== undefined ? { questionId: params.questionId, approvedRevision: params.approvedRevision } : {}),
		...(subject ? { subject: () => subject } : {}),
	};
	if (params.dryRun) return planRouteNotice(route, notice, dependencies);
	const outcome = await sendRouteNotice(route, notice, dependencies);
	if (outcome.status !== "sent") return outcome;
	const run = await AbuseRepository.getLatestProviderRunForRoute(route.id);
	await AbuseRepository.appendEvent({
		reportId: route.reportId,
		routeId: route.id,
		eventType: params.decisionState ? "provider_decision.followed_up" : "route.follow_up_sent",
		data: {
			...(params.decisionState ? { state: params.decisionState, detail: null, confirmationId: run?.confirmationId ?? null } : {}),
			...(params.questionId !== undefined ? { questionId: String(params.questionId), revision: params.approvedRevision } : {}),
			to: outcome.to,
			summary: params.summary,
			messageId: outcome.messageId,
		},
	});
	return outcome;
}
