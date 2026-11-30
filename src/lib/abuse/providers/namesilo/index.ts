import { defineProvider } from "../kit/provider";
import { NAMESILO_PROVIDER } from "./definition";
import { NAMESILO_INBOUND_MAIL, nameSiloDecision } from "./inbound";
import { makeNameSiloExplanation } from "./payload";
import { reportAccess } from "../kit/report_payload";
import { prepareNameSiloExternalSubmission, nameSiloDraft, submitNameSiloSubmission } from "./submission";

/** NameSilo owns its exact mailboxes, form contract, CSRF state, and upload. */
export const nameSiloProvider = defineProvider({
	definition: NAMESILO_PROVIDER,
	draft: nameSiloDraft,
	preview: (context) => makeNameSiloExplanation({
		target: context.target,
		observedUrl: context.observedUrls[0],
		description: context.description,
		...reportAccess(context),
		...(context.allegationCategory ? { allegationCategory: context.allegationCategory } : {}),
		...(context.legalBrandUrl ? { realWebsite: context.legalBrandUrl } : {}),
	}),
	external: {
		prepare: prepareNameSiloExternalSubmission,
		submit: submitNameSiloSubmission,
	},
	inbound: NAMESILO_INBOUND_MAIL,
	decisionOf: nameSiloDecision,
	channel: "web form",
});
