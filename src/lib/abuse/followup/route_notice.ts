import { errorText as describeError } from "../../util/error_text";
import { sendAbuseEmailRoute } from "../mail/send";
import { getProviderSubmissionProvider } from "../providers";
import { verifiedDomainsForEmailRoute } from "../providers/email";
import { ProviderSubmissionRejectedError, type DecisionAnswerChannel } from "../providers/submission_contracts";
import { AbuseRepository } from "../repository";
import type { AbuseMailMessage, AbuseProviderRoute } from "../schema";
import { registrableDomain } from "../security/security";
import { UnknownExternalStateError } from "../worker/shared";
import type { AttachableFile } from "./tools";

const MAILBOX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const NO_REPLY_MAILBOX = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster)@/i;

/** A message on a route after its report: an answer to the provider's decision, or news about the reported site. */
export type RouteMessage = {
	route: Pick<AbuseProviderRoute, "id" | "reportId">;
	runId: bigint;
	confirmationId: string;
	subject: string;
	body: string;
	attachments: AttachableFile[];
	/** The message's idempotency marker: its outbound record carries it, so it is never sent twice. */
	correlationKey: string;
};

/** Mail the message; its outbound record, under its correlation key, keeps it from being sent twice. */
export async function messageByMail(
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
	const markSending = async () => {
		recorded = await AbuseRepository.createOutboundProviderMessage({
			reportId: message.route.reportId,
			routeId: message.route.id,
			runId: message.runId,
			to: message.channel.name,
			subject: message.subject,
			textBody: message.body,
			correlationKey: message.correlationKey,
		});
	};
	try {
		await message.channel.submit({ confirmationId: message.confirmationId, body: message.body, attachments: message.attachments }, markSending);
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
	| { kind: "email"; recipient: string; subject: string; runId: bigint; confirmationId: string; replyAddress?: string; inReplyTo?: string; references?: string[] }
	| { kind: "form"; channel: Extract<DecisionAnswerChannel, { kind: "form" }>; subject: string; runId: bigint; confirmationId: string };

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

/** The provider's own channel for more evidence on a report filed through it, when it defines one. */
export function providerNoticeChannel(route: Pick<AbuseProviderRoute, "routeType" | "providerRegistryKey">, providerFor: typeof getProviderSubmissionProvider = getProviderSubmissionProvider): DecisionAnswerChannel | undefined {
	return route.routeType === "provider_submission" ? providerFor(route.providerRegistryKey)?.decisionFollowUp?.channel : undefined;
}

/** Where a route's notice goes, as far as its record tells before sending: the mailbox of a mail report, or the provider's follow-up channel for a report it took with a receipt. */
export function noticeRecipient(route: Pick<AbuseProviderRoute, "routeType" | "providerRegistryKey" | "verifiedEmail">, confirmationId: string | null, providerFor?: typeof getProviderSubmissionProvider): string | undefined {
	if (route.routeType === "email") return route.verifiedEmail ?? undefined;
	const channel = providerNoticeChannel(route, providerFor);
	return channel && confirmationId ? (channel.kind === "email" ? channel.replyAddress : channel.name) : undefined;
}

async function noticeChannelOf(route: AbuseProviderRoute, providerFor: typeof getProviderSubmissionProvider = getProviderSubmissionProvider): Promise<NoticeChannel | undefined> {
	const run = await AbuseRepository.getLatestProviderRunForRoute(route.id);
	if (!run) return undefined;
	if (route.routeType === "email" && route.verifiedEmail) {
		const messages = (await AbuseRepository.listMailForReport(route.reportId)).filter((message) => message.routeId === route.id);
		const report = messages.find((message) => message.direction === "outbound" && message.status === "sent" && message.correlationKey === `email-run:${route.id.toString()}`);
		if (!report?.subject) return undefined;
		const thread = emailReplyThread(route, messages);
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
	const channel = providerNoticeChannel(route, providerFor);
	if (!channel || !run.confirmationId) return undefined;
	return channel.kind === "email"
		? { kind: "email", recipient: channel.replyAddress, subject: channel.subject(run.confirmationId), runId: run.id, confirmationId: run.confirmationId }
		: { kind: "form", channel, subject: `Additional evidence for report ${run.confirmationId}`, runId: run.id, confirmationId: run.confirmationId };
}

export type NoticeOutcome = { status: "sent"; to: string; messageId: string | null } | { status: "already_sent" } | { status: "no_channel" };

/**
 * Send news about the reported site on a route through its channel, once
 * per correlation key: a message recorded under the key as sent or in
 * flight is never sent again; one that definitely failed may be sent again.
 */
export async function sendRouteNotice(
	route: AbuseProviderRoute,
	notice: { body: string; attachments: AttachableFile[]; correlationKey: string },
	dependencies: { send?: typeof sendAbuseEmailRoute; providerFor?: typeof getProviderSubmissionProvider } = {},
): Promise<NoticeOutcome> {
	const mail = await AbuseRepository.listMailForReport(route.reportId);
	if (mail.some((message) => message.direction === "outbound" && message.correlationKey === notice.correlationKey && message.status !== "failed")) return { status: "already_sent" };
	const channel = await noticeChannelOf(route, dependencies.providerFor);
	if (!channel) return { status: "no_channel" };
	const message = { route, runId: channel.runId, confirmationId: channel.confirmationId, subject: channel.subject, ...notice };
	if (channel.kind === "email") {
		return {
			status: "sent",
			to: channel.recipient,
			messageId: await messageByMail({
				...message,
				recipient: channel.recipient,
				...(channel.replyAddress ? { replyAddress: channel.replyAddress } : {}),
				...(channel.inReplyTo ? { inReplyTo: channel.inReplyTo } : {}),
				...(channel.references?.length ? { references: channel.references } : {}),
			}, dependencies.send),
		};
	}
	return { status: "sent", to: channel.channel.name, messageId: await messageThroughForm({ ...message, channel: channel.channel }) };
}
