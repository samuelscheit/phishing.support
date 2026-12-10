import { defineProvider, registrarPreview } from "../kit/provider";
import { GLOBAL_DOMAIN_GROUP_PROVIDER } from "./definition";
import { globalDomainGroupReportUrls, makeGlobalDomainGroupComments } from "./payload";
import { prepareGlobalDomainGroupExternalSubmission, globalDomainGroupDraft, submitGlobalDomainGroupSubmission } from "./submission";

/**
 * Global Domain Group's abuse mailbox is not monitored; the route files the
 * report through its abuse form from a real Chrome. Any follow-up mail is read
 * as a reply and matched by our reference.
 */
export const globalDomainGroupProvider = defineProvider({
	definition: GLOBAL_DOMAIN_GROUP_PROVIDER,
	draft: globalDomainGroupDraft,
	preview: registrarPreview({ urls: globalDomainGroupReportUrls, make: makeGlobalDomainGroupComments }),
	external: { prepare: prepareGlobalDomainGroupExternalSubmission, submit: submitGlobalDomainGroupSubmission },
	inbound: { messageKind: "reply", senderDomains: ["globaldomaingroup.com"] },
});
