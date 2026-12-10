import { defineProvider } from "../kit/provider";
import { BANXA_PROVIDER } from "./definition";
import { banxaPreview } from "./payload";
import { banxaDraft, prepareBanxaExternalSubmission, submitBanxaSubmission } from "./submission";

/**
 * Banxa's Freshdesk "Report a scam" web portal for `fraud@banxa.com` reports
 * (including `banxa-merchant:*` payment-onramp value-drop reports). When the
 * portal cannot settle (refused, CAPTCHA/human needed, or insufficient
 * evidence), `emailFallback` delivers a plain-text compliance email to
 * `fraud@banxa.com`.
 */
export const banxaProvider = defineProvider({
	definition: BANXA_PROVIDER,
	draft: banxaDraft,
	preview: banxaPreview,
	external: { prepare: prepareBanxaExternalSubmission, submit: submitBanxaSubmission },
	inbound: { messageKind: "reply", senderDomains: ["banxa.com", "freshdesk.com"] },
	channel: "web form",
});
