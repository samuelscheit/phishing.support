import { defineProvider, registrarPreview } from "../kit/provider";
import { PUBLIC_DOMAIN_REGISTRY_PROVIDER } from "./definition";
import {
	hasPublicDomainRegistryCaseThread,
	PUBLIC_DOMAIN_REGISTRY_INBOUND_MAIL,
	publicDomainRegistryThreadToken,
} from "./inbound";
import { makePublicDomainRegistryComplaint, publicDomainRegistryReportUrls } from "./payload";
import {
	preparePublicDomainRegistryExternalSubmission,
	publicDomainRegistryDraft,
	submitPublicDomainRegistrySubmission,
} from "./submission";

/**
 * PDR's abuse mailboxes are not monitored for new reports (the auto-reply says
 * no action is taken until the online form is used); the route files the report
 * through its phishing form from a real Chrome. PDR then mails a Salesforce
 * case auto-response (naming the reported domain) and case replies from
 * `abuse@publicdomainregistry.com` (quoting our reference and carrying a
 * Salesforce `thread::...::` token); contested replies are answered in-thread.
 */
export const publicDomainRegistryProvider = defineProvider({
	definition: PUBLIC_DOMAIN_REGISTRY_PROVIDER,
	draft: publicDomainRegistryDraft,
	preview: registrarPreview({ urls: publicDomainRegistryReportUrls, make: makePublicDomainRegistryComplaint }),
	external: { prepare: preparePublicDomainRegistryExternalSubmission, submit: submitPublicDomainRegistrySubmission },
	inbound: PUBLIC_DOMAIN_REGISTRY_INBOUND_MAIL,
	noticeChannel: {
		kind: "email",
		replyAddress: "abuse@publicdomainregistry.com",
		subject: (confirmationId) => `Re: PublicDomainRegistry Abuse Report [${confirmationId}]`,
		threadInbound: true,
		threadToken: publicDomainRegistryThreadToken,
		available: ({ inboundMessages }) => hasPublicDomainRegistryCaseThread(inboundMessages),
	},
	decisionFollowUp: {
		contestedStates: ["needs_more_information", "rejected"],
		addressee: "PublicDomainRegistry",
	},
});
