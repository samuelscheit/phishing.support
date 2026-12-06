import { definePinned } from "../kit/pin";
import { MAX_REPORTED_EMAIL_BYTES } from "../../submission_reports";

/**
 * APWG's machine intake for phishing mail (https://apwg.org/reportphishing/):
 * "forward the suspected phishing email … Forward As Attachment". APWG members
 * process it and re-lodge it on the eCrime eXchange; it sends no
 * acknowledgement, so a report is outbound only and its receipt is the
 * Message-ID our relay accepted. Website URLs go through APWG's web form, not
 * this mailbox, so only email targets are mailed.
 */
export const APWG_REPORT_MAIL_PROVIDER = definePinned({
	key: "apwg_report_mail",
	displayName: "APWG",
	version: "2026-12-06.1",
	exactMailboxes: [],
	supplemental: true,
	supplementalTargets: [{ targetType: "email" as const }],
	mailbox: "reportphishing@apwg.org",
	sourceUrl: "https://apwg.org/reportphishing/",
	maximumMessageBytes: MAX_REPORTED_EMAIL_BYTES,
});
