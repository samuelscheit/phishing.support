import { cleanDnsReportIdsIn } from "../kit/cleandns";
import { defineProvider, registrarPreview } from "../kit/provider";
import { reportReferencesIn } from "../kit/report_reference";
import { NAME_COM_PROVIDER } from "./definition";
import { makeNameComDescription, nameComReportUrls } from "./payload";
import { prepareNameComExternalSubmission, nameComDraft, submitNameComSubmission } from "./submission";

/** Our reference and CleanDNS's report IDs (24 hex digits) a mail quotes. */
export function nameComConfirmationIds(text: string): string[] {
	return [...new Set([...reportReferencesIn(text), ...cleanDnsReportIdsIn(text)])];
}

/**
 * abuse@name.com is not monitored; the route files the report through
 * Name.com's Report Abuse form, CleanDNS's hosted form, from a real Chrome.
 * The report ID the form's client chooses becomes the confirmation id; mail
 * from Name.com or CleanDNS to the reporter address is read as replies,
 * matched by that ID or our reference.
 */
export const nameComProvider = defineProvider({
	definition: NAME_COM_PROVIDER,
	draft: nameComDraft,
	preview: registrarPreview({ urls: nameComReportUrls, make: makeNameComDescription }),
	external: { prepare: prepareNameComExternalSubmission, submit: submitNameComSubmission },
	inbound: { messageKind: "reply", senderDomains: ["name.com", "cleandns.com"], confirmationIds: nameComConfirmationIds },
});
