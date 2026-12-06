import { defineProvider } from "../kit/provider";
import { APWG_REPORT_MAIL_PROVIDER } from "./definition";
import { apwgReportMailAvailable, apwgReportMailDraft, prepareApwgReportMail, submitApwgReportMail } from "./submission";

/** Supplemental route that forwards every confirmed phishing email to APWG's intake mailbox as an attachment. */
export const apwgReportMailProvider = defineProvider({
	definition: APWG_REPORT_MAIL_PROVIDER,
	available: apwgReportMailAvailable,
	draft: apwgReportMailDraft,
	preview: () => `The recipient-redacted original phishing email (RFC 822 source) is forwarded as an attachment to ${APWG_REPORT_MAIL_PROVIDER.mailbox}.`,
	external: { prepare: prepareApwgReportMail, submit: submitApwgReportMail },
	channel: "intake mailbox",
});
