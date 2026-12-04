import { defineProvider, registrarPreview } from "../kit/provider";
import { reportReferencesIn } from "../kit/report_reference";
import { SQUARESPACE_PROVIDER } from "./definition";
import { makeSquarespaceDescription, squarespaceReportUrls } from "./payload";
import { prepareSquarespaceExternalSubmission, squarespaceDraft, submitSquarespaceSubmission } from "./submission";

/** Match our tracking reference (`PS-...-R...`) or a Zendesk request/ticket number in Squarespace replies. */
export function squarespaceConfirmationIds(text: string): string[] {
	return [
		...new Set([
			...reportReferencesIn(text),
			...[...text.matchAll(/\b(?:request|ticket)\s*#\s*(\d{3,12})\b/gi)].map((match) => match[1]!),
		]),
	];
}

/**
 * Squarespace's abuse mailboxes (`abuse-complaints@squarespace.com`,
 * `abuse-network@squarespace.com`, `abuse@squarespace.com`) auto-reply with a
 * pointer to Squarespace's Reporting Abuse webforms. Reports are filed through
 * the Zendesk Phishing (`23532118441357`) or Malware (`23533543321357`) form
 * inside Browser Fabric Chrome with the required screenshot uploaded first.
 */
export const squarespaceProvider = defineProvider({
	definition: SQUARESPACE_PROVIDER,
	draft: squarespaceDraft,
	preview: registrarPreview({ urls: squarespaceReportUrls, make: makeSquarespaceDescription }),
	external: { prepare: prepareSquarespaceExternalSubmission, submit: submitSquarespaceSubmission },
	inbound: { messageKind: "reply", senderDomains: ["squarespace.com"], confirmationIds: squarespaceConfirmationIds },
});
