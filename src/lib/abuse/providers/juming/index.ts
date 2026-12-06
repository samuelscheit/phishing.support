import { defineProvider } from "../kit/provider";
import { reportAccess } from "../kit/report_payload";
import { JUMING_PROVIDER } from "./definition";
import { makeJumingDescription } from "./payload";
import { jumingDraft, prepareJumingExternalSubmission, submitJumingSubmission } from "./submission";

/** The receipt numbers ("回执编号") Juming's complaint mail names. */
export function jumingConfirmationIds(text: string): string[] {
	return [...new Set([...text.matchAll(/回执编号\s*[:：]?\s*([A-Za-z0-9-]{4,40})/g)].map((match) => match[1]!))];
}

/** Juming (IANA 3758) takes abuse complaints only through its own form, gated by a slider and a mailed code. */
export const jumingProvider = defineProvider({
	definition: JUMING_PROVIDER,
	draft: jumingDraft,
	preview: (context) => makeJumingDescription({
		target: context.target,
		observedUrl: context.observedUrls[0],
		description: context.description,
		...reportAccess(context),
		...(context.allegationCategory ? { allegationCategory: context.allegationCategory } : {}),
	}),
	// The code lives in the preflight's browser session.
	external: { prepare: prepareJumingExternalSubmission, submit: submitJumingSubmission },
	// Juming mails its receipt number to the contact address; its code mail comes from the same sender and names none.
	inbound: { senderDomains: ["juming.com", "chaicp.com"], confirmationIds: jumingConfirmationIds },
});
