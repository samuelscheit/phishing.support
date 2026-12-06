import { z } from "zod";

export const abuseReplyClassifications = [
	"acknowledged",
	"action_taken",
	"not_monitored",
	"needs_more_information",
	"rejected",
	"ambiguous",
] as const;

/** Whether a classified answer takes the report on: a receipt, or a stated action. */
export function acceptsReport(classification: string | null | undefined): boolean {
	return classification === "acknowledged" || classification === "action_taken";
}

export const abuseReplyClassificationSchema = z
	.object({
		classification: z.enum(abuseReplyClassifications),
		confidence: z.number().min(0).max(1),
		rationale: z.string().max(2_000),
	})
	.strict();

export type AbuseReplyClassification = z.infer<typeof abuseReplyClassificationSchema>;

/** Route-owned artifacts every mail of the route attaches beside the report's evidence. */
export const ROUTE_MAIL_ATTACHMENT_KINDS = ["origin_host_evidence", "host_move_evidence", "referral_attachment"];

export type AbuseMailAttachment = {
	filename: string;
	mimeType: string;
	content: Buffer;
};

/** The delivery status notification asked of the relay (RFC 3461): on failure only, with the report's headers but not its body. */
export type DeliveryStatusRequest = { ret: "HDRS"; notify: "FAILURE" };

export type AbuseMailTransport = {
	sendMail(params: { raw: Buffer; envelope: { from: string; to: string[] }; dsn: DeliveryStatusRequest }): Promise<{ messageId?: string }>;
};

export type SmtpRejection = "temporary" | "permanent";

export type AbuseMailSendResult = {
	messageId: bigint;
	status: "sent" | "failed" | "unknown_external_state";
	error?: string;
	/** Of a `failed` send: whether the same mail would be refused again (`smtpRejection`). */
	rejection?: SmtpRejection;
	rfcMessageId: string;
};

/**
 * A retryable failure that is durably known to have happened before the
 * provider could accept the message. This is deliberately distinct from an
 * arbitrary exception: once SMTP has returned success, a later local database
 * failure is ambiguous and must never be retried as if no message was sent.
 */
export class SafeEmailDeliveryFailure extends Error {
	readonly safeToRetry = true;

	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "SafeEmailDeliveryFailure";
	}
}

export function isSafeEmailDeliveryFailure(error: unknown): error is SafeEmailDeliveryFailure {
	return error instanceof SafeEmailDeliveryFailure
		|| (Boolean(error) && typeof error === "object" && (error as { safeToRetry?: unknown }).safeToRetry === true);
}

export type CanonicalAbuseMail = {
	from: string;
	to: string[];
	subject: string;
	textBody: string;
	replyAddress: string;
	correlationKey: string;
	messageId: string;
	rawMime: Buffer;
};
