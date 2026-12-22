import crypto from "node:crypto";

import MailComposer from "nodemailer/lib/mail-composer";

import { replyDomain, smtpReturnPath, smtpSender, smtpTransport } from "../../mail/config";
import { AbuseRepository } from "../repository";
import { attachmentFilename } from "./shared";
import { XARF_CONTENT_TYPE, xarfAttachment, xarfMailParts } from "./xarf";
import {
	type AbuseMailAttachment,
	type AbuseMailSendResult,
	type AbuseMailTransport,
	type CanonicalAbuseMail,
	type DeliveryStatusRequest,
	type SmtpRejection,
	SafeEmailDeliveryFailure,
} from "./types";
import { errorText } from "../../util/error_text";

/**
 * A failure notice carries only the report's headers: a notice quoting the
 * report's phishing URLs and attachments is itself refused by the mailbox
 * it returns to (iCloud, `554 5.7.1 [HM08]`, 2026-11-19), and its bounce
 * would be lost. Success and delay notices are not wanted.
 */
const FAILURE_NOTICE_HEADERS_ONLY: DeliveryStatusRequest = { ret: "HDRS", notify: "FAILURE" };

const HEADER_BREAK = /[\r\n\u0000]/;
const MAILBOX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function safeHeader(name: string, value: string): string {
	if (HEADER_BREAK.test(value)) throw new Error(`${name} contains an invalid control character.`);
	const result = value.trim();
	if (!result) throw new Error(`${name} must not be empty.`);
	return result;
}

function normalizedMailbox(value: string): string {
	const candidate = safeHeader("Mailbox", value).replace(/^<|>$/g, "").toLowerCase();
	if (!MAILBOX.test(candidate)) throw new Error("Mailbox is invalid.");
	return candidate;
}

function createReplyIdentity(): { address: string; token: string } {
	const token = crypto.randomBytes(24).toString("hex");
	return { token, address: `abuse-${token}@${replyDomain()}` };
}

function createMessageId(): string {
	return `<abuse-${crypto.randomBytes(24).toString("hex")}@${replyDomain()}>`;
}

/**
 * Use quoted-printable for text and JSON attachments without NUL bytes so
 * nodemailer does not force `Content-Transfer-Encoding: base64` on 7-bit text
 * (which triggers rspamd's `MIME_BASE64_TEXT_BOGUS`). `message/rfc822` stays on
 * nodemailer's RFC 2046 `7bit` default and binary attachments stay `base64`.
 */
function attachmentTransferEncoding(contentType: string, content: Buffer): "quoted-printable" | undefined {
	const mediaType = contentType.split(";", 1)[0]!.trim().toLowerCase();
	const isTextOrJson = mediaType.startsWith("text/") || mediaType === "application/json" || mediaType.endsWith("+json");
	if (!isTextOrJson || content.includes(0)) return undefined;
	return "quoted-printable";
}

/** Build the exact MIME bytes that will be handed to SMTP. */
async function buildCanonicalAbuseMail(params: {
	to: string[];
	subject: string;
	textBody: string;
	attachments?: AbuseMailAttachment[];
	from?: string;
	correlationKey?: string;
	/** Reuse the route-owned reply address when retrying a known delivery failure. */
	replyAddress?: string;
	/** RFC 5322 Message-ID being replied to, for in-thread provider replies. */
	inReplyTo?: string;
	/** RFC 5322 References chain for in-thread provider replies. */
	references?: string[];
	/** Send as an XARF-only report: the text, its feedback report and xarf.json, instead of the attachments. */
	xarf?: Record<string, unknown>;
}): Promise<CanonicalAbuseMail> {
	const from = normalizedMailbox(params.from ?? smtpSender());
	const to = [...new Set(params.to.map(normalizedMailbox))];
	if (to.length === 0) throw new Error("At least one abuse recipient is required.");
	const subject = safeHeader("Subject", params.subject);
	const textBody = params.textBody.replace(/\u0000/g, " ").trim();
	if (!textBody) throw new Error("Abuse message body must not be empty.");
	const identity = params.replyAddress
		? { address: normalizedMailbox(params.replyAddress), token: "" }
		: createReplyIdentity();
	const messageId = createMessageId();
	const correlationKey = safeHeader("Correlation key", params.correlationKey ?? identity.token);
	const inReplyTo = params.inReplyTo ? safeHeader("In-Reply-To", params.inReplyTo) : undefined;
	const references = [...new Set((params.references ?? []).filter(Boolean).map((ref) => safeHeader("References", ref)))];
	const composer = new MailComposer({
		from,
		to,
		replyTo: identity.address,
		messageId,
		...(inReplyTo ? { inReplyTo } : {}),
		...(references.length ? { references } : {}),
		subject,
		text: `${textBody}\n`,
		headers: {
			"X-Abuse-Report-Correlation": correlationKey,
		},
		attachments: params.xarf ? xarfMailParts(params.xarf) : (params.attachments ?? []).map((attachment) => {
			const contentType = safeHeader("Attachment MIME type", attachment.mimeType);
			const contentTransferEncoding = attachmentTransferEncoding(contentType, attachment.content);
			return {
				filename: attachmentFilename(attachment.filename),
				content: attachment.content,
				contentType,
				...(contentTransferEncoding ? { contentTransferEncoding } : {}),
				// Nodemailer shows a message/rfc822 part inline, inside the report's text;
				// the reported mail is forwarded as an attachment, as abuse desks ask.
				contentDisposition: "attachment" as const,
			};
		}),
		disableFileAccess: true,
		disableUrlAccess: true,
	});
	const root = composer.compile();
	if (params.xarf) root.setHeader("Content-Type", XARF_CONTENT_TYPE);
	return {
		from,
		to,
		subject,
		textBody,
		replyAddress: identity.address,
		correlationKey,
		messageId,
		rawMime: await root.build(),
	};
}

/**
 * Nodemailer's refusals of the mail itself before anything left (no
 * recipients, a malformed message or address): the same mail fails again.
 */
const PERMANENT_LOCAL_CODES = ["EENVELOPE", "EMESSAGE", "EINVALIDRECIPIENT"];
/** Our own socket could not be set up: nothing left, a later attempt may work. */
const TEMPORARY_LOCAL_CODES = ["EADDRINUSE", "EADDRNOTAVAIL"];

/**
 * An explicit SMTP rejection, and whether the same mail would be refused
 * again: a 5xx reply or a refusal of the mail by nodemailer is permanent, a
 * 4xx reply or a local socket failure temporary. Anything else is no known
 * rejection: the mail may have been taken.
 */
export function smtpRejection(error: unknown): SmtpRejection | undefined {
	const candidate = error as { responseCode?: unknown; code?: unknown } | undefined;
	if (typeof candidate?.responseCode === "number") {
		const responseCode = candidate.responseCode;
		return responseCode >= 500 && responseCode < 600 ? "permanent" : responseCode >= 400 && responseCode < 500 ? "temporary" : undefined;
	}
	const code = typeof candidate?.code === "string" ? candidate.code.toUpperCase() : "";
	return PERMANENT_LOCAL_CODES.includes(code) ? "permanent" : TEMPORARY_LOCAL_CODES.includes(code) ? "temporary" : undefined;
}

/**
 * Persist canonical MIME before SMTP. A transport error after `DATA` is not
 * reliably distinguishable from successful provider acceptance, so only an
 * explicit SMTP rejection is marked safe-to-retry.
 */
export async function sendAbuseEmailRoute(params: {
	routeId: bigint;
	runId: bigint;
	reportId: bigint;
	recipient: string;
	subject: string;
	body: string;
	attachments?: AbuseMailAttachment[];
	transport?: AbuseMailTransport;
	correlationKey: string;
	replyAddress?: string;
	inReplyTo?: string;
	references?: string[];
	/** The XARF-only report this mail is, instead of its attachments, which ride inside it. */
	xarf?: Record<string, unknown>;
}): Promise<AbuseMailSendResult> {
	let mail: CanonicalAbuseMail;
	let storedMessageId: bigint;
	const sentAttachments = params.xarf ? [xarfAttachment(params.xarf)] : params.attachments ?? [];
	const inReplyTo = params.inReplyTo?.trim() || undefined;
	const references = [...new Set((params.references ?? []).map((ref) => ref.trim()).filter(Boolean))];
	try {
		mail = await buildCanonicalAbuseMail({
			to: [params.recipient],
			subject: params.subject,
			textBody: params.body,
			attachments: params.attachments,
			correlationKey: params.correlationKey,
			replyAddress: params.replyAddress,
			...(inReplyTo ? { inReplyTo } : {}),
			...(references.length ? { references } : {}),
			...(params.xarf ? { xarf: params.xarf } : {}),
		});
		const rawArtifactId = await AbuseRepository.saveArtifact({
			reportId: params.reportId,
			routeId: params.routeId,
			runId: params.runId,
			name: `outbound-${mail.messageId.slice(1, -1)}.eml`,
			kind: "outbound_mail_mime",
			mimeType: "message/rfc822",
			buffer: mail.rawMime,
			metadata: { messageId: mail.messageId, correlationKey: mail.correlationKey },
		});
		const attachmentArtifactIds = await Promise.all(
			sentAttachments.map((attachment) =>
				AbuseRepository.saveArtifact({
					reportId: params.reportId,
					routeId: params.routeId,
					runId: params.runId,
					name: attachmentFilename(attachment.filename),
					kind: "outbound_mail_attachment",
					mimeType: attachment.mimeType,
					buffer: attachment.content,
				}),
			),
		);
		storedMessageId = await AbuseRepository.createOutboundMail({
			reportId: params.reportId,
			routeId: params.routeId,
			runId: params.runId,
			fromAddress: mail.from,
			toAddresses: mail.to,
			subject: mail.subject,
			textBody: mail.textBody,
			messageId: mail.messageId,
			...(inReplyTo ? { inReplyTo } : {}),
			...(references.length ? { references } : {}),
			replyAddress: mail.replyAddress,
			correlationKey: mail.correlationKey,
			rawArtifactId,
			attachmentArtifactIds,
		});
	} catch (error) {
		throw new SafeEmailDeliveryFailure(
			`Unable to prepare the canonical abuse email before SMTP: ${errorText(error)}`,
			{ cause: error },
		);
	}

	const transport = params.transport ?? smtpTransport();
	if (!transport) {
		try {
			await AbuseRepository.settleOutboundMail({ messageId: storedMessageId, status: "failed", error: "SMTP transport is not configured." });
		} catch (error) {
			throw new SafeEmailDeliveryFailure(
				`SMTP is not configured and the local failed-delivery record could not be stored: ${errorText(error)}`,
				{ cause: error },
			);
		}
		return { messageId: storedMessageId, status: "failed", error: "SMTP transport is not configured.", rfcMessageId: mail.messageId, rejection: "temporary" };
	}

	let result: { messageId?: string };
	try {
		result = await transport.sendMail({ raw: mail.rawMime, envelope: { from: smtpReturnPath(), to: mail.to }, dsn: FAILURE_NOTICE_HEADERS_ONLY });
	} catch (error) {
		const message = errorText(error);
		const rejection = smtpRejection(error);
		if (rejection) {
			try {
				await AbuseRepository.settleOutboundMail({ messageId: storedMessageId, status: "failed", error: message });
			} catch (settlementError) {
				// The SMTP server explicitly rejected this message, so a local write
				// failure here remains safe to recover and retry with the same route
				// correlation identity.
				throw new SafeEmailDeliveryFailure(
					`SMTP rejected the message but the local failed-delivery record could not be stored: ${errorText(settlementError)}`,
					{ cause: settlementError },
				);
			}
			return { messageId: storedMessageId, status: "failed", error: message, rfcMessageId: mail.messageId, rejection };
		}
		return { messageId: storedMessageId, status: "unknown_external_state", error: message, rfcMessageId: mail.messageId };
	}

	try {
		// A `false` result means a correlated bounce won the race and already
		// recorded the stronger known failure. SMTP did accept this attempt, but
		// the worker's subsequent compare-and-set will harmlessly leave that
		// bounced route untouched.
		await AbuseRepository.settleOutboundMail({ messageId: storedMessageId, status: "sent" });
		return { messageId: storedMessageId, status: "sent", rfcMessageId: result.messageId ?? mail.messageId };
	} catch (error) {
		// This happens after `sendMail` fulfilled, so provider acceptance is
		// possible even though our local sent marker was not persisted. It must
		// cross the ambiguity boundary instead of entering the retry path above.
		return {
			messageId: storedMessageId,
			status: "unknown_external_state",
			error: `SMTP accepted the message but local settlement failed: ${errorText(error)}`,
			rfcMessageId: result.messageId ?? mail.messageId,
		};
	}
}
