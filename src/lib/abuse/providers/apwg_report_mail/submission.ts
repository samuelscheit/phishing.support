import { z } from "zod";

import { serviceIdentity } from "../../../network/service_identity";
import { smtpConfigured } from "../../../mail/config";
import { envBool } from "../../../util/env";
import { abuseEmailCaseUrl } from "../../mail/draft";
import { sendAbuseEmailRoute } from "../../mail/send";
import { isSafeEmailDeliveryFailure, type AbuseMailAttachment, type AbuseMailTransport } from "../../mail/types";
import { createDraft, type VerifiedOf } from "../kit/draft";
import { reportReference } from "../kit/report_reference";
import { pinnedReportedMessage, reportedMessageArtifact, reportedMessageShape } from "../kit/reported_message";
import { preparedState } from "../kit/session";
import { payloadEnvelope, storedReader } from "../kit/stored";
import {
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionNotSentError,
	ProviderSubmissionRejectedError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { APWG_REPORT_MAIL_PROVIDER } from "./definition";

/** The operator's switch for mailing APWG; it also needs the relay every report leaves through. */
const APWG_REPORT_MAIL_FLAG = "APWG_REPORT_MAIL_ENABLED";

export function apwgReportMailAvailable(): boolean {
	return envBool(APWG_REPORT_MAIL_FLAG, false) && smtpConfigured();
}

const envelope = payloadEnvelope(APWG_REPORT_MAIL_PROVIDER, "apwg_report_mail_v1");

const payloadSchema = z.object({
	...envelope.shape,
	target: z.object({ normalizedTarget: z.string() }),
	message: reportedMessageShape,
	/** The mail exactly as it is sent; the message rides in it as its one attachment. */
	mail: z.object({ to: z.literal(APWG_REPORT_MAIL_PROVIDER.mailbox), subject: z.string(), body: z.string() }),
});

type ApwgReportMailPayload = z.infer<typeof payloadSchema>;

/** The cover note: what the attachment is and where the case is; the evidence is the message itself. */
function coverNote(reference: string, caseUrl: string | undefined): { subject: string; body: string } {
	return {
		subject: `Phishing email ${reference}`,
		body: [
			`The attached message (message/rfc822) is a phishing email a recipient reported to ${serviceIdentity.name}, which confirmed it as phishing. The recipient's own addresses in it are redacted.`,
			...(caseUrl ? ["", `Case: ${caseUrl}`] : []),
			"",
			`${serviceIdentity.name}, ${serviceIdentity.url}`,
		].join("\n"),
	};
}

export const apwgReportMailDraft = createDraft({
	definition: APWG_REPORT_MAIL_PROVIDER,
	reasonPrefix: "apwg_report_mail",
	targetTypes: ["email"],
	targetReason: "apwg_report_mail_requires_an_email_target",
	read: storedReader(payloadSchema),
	input: ({ route, report, target, evidenceArtifacts }, stored: ApwgReportMailPayload | undefined) => ({
		target: target.normalizedTarget,
		artifact: reportedMessageArtifact(evidenceArtifacts, stored?.message),
		note: coverNote(reportReference(report.id, route.id), abuseEmailCaseUrl(report.submissionId)),
	}),
	admit: (_data, { artifact }) => !artifact ? "apwg_report_mail_requires_the_reported_message"
		: artifact.blob.byteLength > APWG_REPORT_MAIL_PROVIDER.maximumMessageBytes ? "apwg_report_mail_message_exceeds_20_mib"
		: undefined,
	build: ({ target, artifact, note }) => artifact && {
		...envelope.stamp,
		target: { normalizedTarget: target },
		message: { artifactId: artifact.id.toString(), sha256: artifact.sha256, bytes: artifact.blob.byteLength },
		mail: { to: APWG_REPORT_MAIL_PROVIDER.mailbox, ...note },
	},
	targetOf: (payload) => payload.target.normalizedTarget,
});

type PreparedMail = { runId: bigint; reportId: bigint; attachment: AbuseMailAttachment };

/**
 * Before the marker: the switch is still on, and the attachment is the
 * stored recipient-redacted message, byte for byte, as `verify` proved it.
 * A switch turned off after the route was made stops it for a person.
 */
export async function prepareApwgReportMail(context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof apwgReportMailDraft>): Promise<ProviderSubmissionPreflight> {
	if (!apwgReportMailAvailable()) throw new ProviderSubmissionNeedsHumanError(`Mailing APWG is off (${APWG_REPORT_MAIL_FLAG}) or SMTP is not configured.`);
	if (context.runId === undefined) throw new Error("An APWG report mail is sent only within its durable run.");
	const message = pinnedReportedMessage(data.evidenceArtifacts, payload.message);
	const state: PreparedMail = { runId: context.runId, reportId: data.report.id, attachment: { filename: message.name, mimeType: "message/rfc822", content: message.blob } };
	return { state };
}

export type ApwgReportMailDependencies = { transport?: AbuseMailTransport };

/**
 * The one irreversible call: the cover note with the message attached, through
 * the outbound mail path every report takes (canonical MIME stored before
 * SMTP, from the service's sender). A send that provably never left is
 * retried, an explicit permanent refusal settles the route, and a send that
 * may have crossed the relay is never repeated.
 */
export async function submitApwgReportMail(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
	dependencies: ApwgReportMailDependencies = {},
): Promise<ProviderSubmissionSuccess> {
	const payload = apwgReportMailDraft.stored(context);
	const prepared = preparedState<PreparedMail>(preflight, (state) => typeof state.runId === "bigint" && Buffer.isBuffer(state.attachment?.content), "The APWG report mail requires its prepared attachment.");
	let result: Awaited<ReturnType<typeof sendAbuseEmailRoute>>;
	try {
		result = await sendAbuseEmailRoute({
			routeId: context.routeId,
			runId: prepared.runId,
			reportId: prepared.reportId,
			recipient: payload.mail.to,
			subject: payload.mail.subject,
			body: payload.mail.body,
			attachments: [prepared.attachment],
			correlationKey: `provider-submission:${APWG_REPORT_MAIL_PROVIDER.key}:${context.routeId.toString()}`,
			...(dependencies.transport ? { transport: dependencies.transport } : {}),
		});
	} catch (error) {
		// Building or storing the mail failed before SMTP: nothing left.
		if (isSafeEmailDeliveryFailure(error)) throw new ProviderSubmissionNotSentError(error.message);
		throw error;
	}
	if (result.status === "sent") {
		return {
			confirmationId: result.rfcMessageId,
			confirmationText: `Mailed to ${payload.mail.to} with the phishing email attached.`,
			submittedTargets: [payload.target.normalizedTarget],
		};
	}
	if (result.status === "failed") {
		const reason = `SMTP refused the APWG report mail: ${result.error ?? "no reason given"}`;
		// A permanent refusal would be refused again; a temporary one, or no relay, never left.
		throw result.rejection === "permanent" ? new ProviderSubmissionRejectedError(reason) : new ProviderSubmissionNotSentError(reason);
	}
	throw new Error(`The APWG report mail may have reached the relay: ${result.error ?? "its answer was lost"}`);
}
