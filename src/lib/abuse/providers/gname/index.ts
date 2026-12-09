import { defineProvider } from "../kit/provider";
import { GNAME_PROVIDER, gnameReporter } from "./definition";
import { makeGnameDescription, storedGnameTarget } from "./payload";
import { reportAccess } from "../kit/report_payload";
import { gnameDraft, prepareGnameExternalSubmission, submitGnameSubmission } from "./submission";
import { gnameSupplementTokenUrlFromMessages, submitGnameSupplement } from "./supplement";

/**
 * GNAME (IANA 1923 and its sibling accreditations) takes abuse complaints
 * through its own form, gated by a slider and a mailed code; only with a
 * reporter mailbox its code reaches (`gnameReporter`), otherwise its domains
 * are mailed to complaint@gname.com.
 */
export const gnameProvider = defineProvider({
	definition: GNAME_PROVIDER,
	available: () => gnameReporter() !== undefined,
	reporterMailbox: () => gnameReporter()?.email,
	draft: gnameDraft,
	preview: (context) => makeGnameDescription({
		target: context.target,
		observedUrl: context.observedUrls[0],
		description: context.description,
		...reportAccess(context),
		...(context.allegationCategory ? { allegationCategory: context.allegationCategory } : {}),
	}),
	// The code lives in the preflight's browser session.
	external: { prepare: prepareGnameExternalSubmission, submit: submitGnameSubmission },
	// A complaint is about its domain: GNAME refuses a second one while the first is under review.
	reportedUrls: (payload) => {
		const target = storedGnameTarget(payload);
		return target ? [target.domain] : [];
	},
	// GNAME mails its case number when it receives, asks to supplement, or settles a
	// complaint, to the reporter alias, from its system senders (gname@gname.net
	// sends its codes) or gname.com.
	inbound: {
		senderDomains: [...new Set(["gname.com", ...GNAME_PROVIDER.codeMail.senderDomains])],
		confirmationIds: (text) => [...new Set([...text.matchAll(/(?:\bcase\s*(?:\(\s*)?(?:no\.?|number)|案件回执编号)\s*[:：]?\s*([A-Z0-9-]{6,40})\b/gi)].map((match) => match[1]!))],
	},
	noticeChannel: {
		kind: "form",
		name: "GNAME's supplement form",
		requirements: "The supplement form takes screenshots (PNG/JPG up to 2 MB, up to 15 images) and sometimes supporting documents (PDF up to 10 MB, up to 8 files); attach at least one screenshot and any technical JSON evidence artifacts (such as hidden-frame-*.json or offered-download-*.json) when relevant. Your written explanation (and any attached technical JSON evidence) is placed in the text field if requested, attached as a PDF if documents are accepted, or rendered as readable PNG evidence sheet(s) alongside the screenshots on screenshot-only forms—keep your message clear, structured, and self-contained with the case URL, exact IOCs, hashes, and key code/evidence excerpts.",
		requiresAttachment: true,
		available: ({ inboundMessages }) => gnameSupplementTokenUrlFromMessages(inboundMessages) !== undefined,
		submit: submitGnameSupplement,
	},
	decisionFollowUp: {
		contestedStates: ["needs_more_information"],
		addressee: "GNAME",
	},
});
