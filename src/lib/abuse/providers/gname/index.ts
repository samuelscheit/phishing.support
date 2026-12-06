import { defineProvider } from "../kit/provider";
import { GNAME_PROVIDER, gnameReporter } from "./definition";
import { makeGnameDescription, storedGnameTarget } from "./payload";
import { reportAccess } from "../kit/report_payload";
import { gnameDraft, prepareGnameExternalSubmission, submitGnameSubmission } from "./submission";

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
	// GNAME mails its case number when it receives and when it settles a
	// complaint, to the reporter alias, from its system senders (gname@gname.net
	// sends its codes) or gname.com.
	inbound: {
		senderDomains: [...new Set(["gname.com", ...GNAME_PROVIDER.codeMail.senderDomains])],
		confirmationIds: (text) => [...new Set([...text.matchAll(/\bcase\s*(?:no\.?|number)\s*[:：]?\s*([A-Z0-9-]{6,40})\b/gi)].map((match) => match[1]!))],
	},
});
