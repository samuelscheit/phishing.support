import { defineProvider } from "../kit/provider";
import { X_DSA_PROVIDER } from "./definition";
import { prepareXDsaExternalSubmission, submitXDsaSubmission, xDsaDraft } from "./submission";

/** Supplemental route that files a DSA notice about an X account's posts (ads) that lead to a confirmed phishing or malware site. */
export const xDsaProvider = defineProvider({
	definition: X_DSA_PROVIDER,
	draft: xDsaDraft,
	preview: () => "A Digital Services Act notice is filed through help.x.com's illegal content form about the account and its posts that send readers to the confirmed site, verified by a code X mails to the service mailbox.",
	external: {
		prepare: prepareXDsaExternalSubmission,
		submit: submitXDsaSubmission,
	},
});
