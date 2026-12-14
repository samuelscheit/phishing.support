import { defineProvider, registrarPreview } from "../kit/provider";
import { INWX_PROVIDER } from "./definition";
import { inwxReportUrls, makeInwxDescription } from "./payload";
import { inwxDraft, prepareInwxExternalSubmission, submitInwxSubmission } from "./submission";

/** Ticket numbers INWX's mail subjects carry, e.g. `[IX#10220447]`. */
export function inwxConfirmationIds(text: string): string[] {
	return [...new Set([...text.matchAll(/\[IX#(\d+)\]/gi)].map((match) => match[1]!))];
}

/**
 * INWX GmbH (IANA registrar ID 1420) retired its abuse mailboxes and accepts
 * abuse reports only through its web form at `https://www.inwx.com/en/abuse/report`.
 */
export const inwxProvider = defineProvider({
	definition: INWX_PROVIDER,
	draft: inwxDraft,
	preview: registrarPreview({ urls: inwxReportUrls, make: makeInwxDescription }),
	external: { prepare: prepareInwxExternalSubmission, submit: submitInwxSubmission },
	inbound: { senderDomains: ["inwx.com"], confirmationIds: inwxConfirmationIds },
	channel: "web form",
});
