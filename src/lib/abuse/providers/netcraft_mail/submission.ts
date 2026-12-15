import { z } from "zod";

import { NetcraftSubmissionRejectedError, parseNetcraftSubmissionResponse } from "../netcraft/api";
import { serviceIdentity, serviceUserAgent } from "../../../network/service_identity";
import { normalizeMailbox } from "../../mail/shared";
import { createDraft, type VerifiedOf } from "../kit/draft";
import { preparedState } from "../kit/session";
import { payloadEnvelope, storedReader } from "../kit/stored";
import { ProviderSubmissionRejectedError, type ProviderSubmissionContext, type ProviderSubmissionPreflight, type ProviderSubmissionSuccess } from "../submission_contracts";
import { NETCRAFT_MAIL_PROVIDER } from "./definition";
import { pinnedReportedMessage, reportedMessageArtifact, reportedMessageShape } from "../kit/reported_message";
import { fetchAs, type FetchLike } from "../../../http/fetch";

const envelope = payloadEnvelope(NETCRAFT_MAIL_PROVIDER, "netcraft_report_mail_v3");

const payloadSchema = z.object({
	...envelope.shape,
	target: z.object({ normalizedTarget: z.string() }),
	message: reportedMessageShape,
	report: z.object({ reporterEmail: z.string().refine((email) => normalizeMailbox(email) === email) }),
});

type NetcraftMailSubmissionPayload = z.infer<typeof payloadSchema>;

export type NetcraftMailSubmissionDependencies = { fetch?: FetchLike };

const HEADER_END = /\r?\n\r?\n/;

function ensureAddressHeader(raw: string, headerName: "From" | "To", fallback: string): string {
	const headerEnd = raw.search(HEADER_END);
	const headerBlock = headerEnd >= 0 ? raw.slice(0, headerEnd) : raw;
	const bodyPart = headerEnd >= 0 ? raw.slice(headerEnd) : "";
	const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
	const matchHeader = new RegExp(`^${headerName}\\s*:`, "i");
	const existing = unfolded.split(/\r?\n/).find((line) => matchHeader.test(line));
	if (existing && /@/.test(existing)) return raw;
	const newline = raw.includes("\r\n") ? "\r\n" : "\n";
	const removeHeader = new RegExp(`^${headerName}\\s*:[^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*(?:\\r?\\n|$)`, "im");
	const cleanedHeaders = existing ? headerBlock.replace(removeHeader, "").replace(/\r?\n$/, "") : headerBlock;
	const prefix = `${headerName}: ${fallback}`;
	const nextHeaders = cleanedHeaders ? `${prefix}${newline}${cleanedHeaders}` : prefix;
	return `${nextHeaders}${bodyPart}`;
}

/**
 * Netcraft rejects a message without a parseable sender ("No valid from
 * address found in mail") or recipient ("No valid to address found in mail").
 * Bounce notifications, BCC-only copies, and recipient-redacted messages can
 * omit or empty those headers; the evidence is the message itself, so missing
 * or unparseable From/To headers are declared explicitly using RFC 2606
 * `.invalid` placeholders rather than dropping the report.
 */
export function netcraftMailMessage(raw: string): string {
	const withTo = ensureAddressHeader(raw, "To", "Redacted recipient <redacted-recipient@invalid>");
	return ensureAddressHeader(withTo, "From", "Unknown sender <unknown-sender@invalid>");
}

export const netcraftMailDraft = createDraft({
	definition: NETCRAFT_MAIL_PROVIDER,
	reasonPrefix: "netcraft_mail",
	targetTypes: ["email"],
	targetReason: "netcraft_mail_requires_an_email_target",
	read: storedReader(payloadSchema),
	input: ({ target, evidenceArtifacts }, stored: NetcraftMailSubmissionPayload | undefined) => {
		const intact = reportedMessageArtifact(evidenceArtifacts, stored?.message);
		return {
			target: target.normalizedTarget,
			artifact: intact,
			bytes: intact ? Buffer.byteLength(netcraftMailMessage(intact.blob.toString("utf-8")), "utf-8") : 0,
			reporterEmail: stored?.report.reporterEmail ?? serviceIdentity.mailbox,
		};
	},
	admit: (_data, input) => !input.artifact ? "netcraft_mail_requires_the_reported_message"
		: input.bytes > NETCRAFT_MAIL_PROVIDER.maximumMessageBytes ? "netcraft_mail_message_exceeds_20_mib"
		: undefined,
	build: ({ target, artifact, bytes, reporterEmail }) => artifact && {
		...envelope.stamp,
		target: { normalizedTarget: target },
		message: { artifactId: artifact.id.toString(), sha256: artifact.sha256, bytes },
		report: { reporterEmail },
	},
	targetOf: (payload) => payload.target.normalizedTarget,
});

/** Before the marker: verify the draft and read the message it pins, as Netcraft takes it. */
export async function prepareNetcraftMailExternalSubmission(_context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof netcraftMailDraft>): Promise<ProviderSubmissionPreflight> {
	return { state: netcraftMailMessage(pinnedReportedMessage(data.evidenceArtifacts, payload.message).blob.toString("utf-8")) };
}

export async function submitNetcraftMailSubmission(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
	dependencies: NetcraftMailSubmissionDependencies = {},
): Promise<ProviderSubmissionSuccess> {
	const payload = netcraftMailDraft.stored(context);
	const message = preparedState<string>(preflight, (state) => typeof state === "string", "Netcraft mail submission requires its prepared message.");
	const response = await fetchAs(serviceUserAgent, dependencies.fetch)(NETCRAFT_MAIL_PROVIDER.reportMailUrl, {
		method: "POST",
		redirect: "error",
		...(context.signal ? { signal: context.signal } : {}),
		headers: { accept: "application/json", "content-type": "application/json" },
		body: JSON.stringify({ email: payload.report.reporterEmail, message }),
	});
	try {
		const accepted = await parseNetcraftSubmissionResponse(response);
		return {
			confirmationId: accepted.uuid,
			confirmationText: accepted.message ?? "Netcraft accepted the email report.",
			finalUrl: accepted.submissionUrl,
			submittedTargets: [payload.target.normalizedTarget],
		};
	} catch (error) {
		if (error instanceof NetcraftSubmissionRejectedError) throw new ProviderSubmissionRejectedError(error.message);
		throw error;
	}
}
