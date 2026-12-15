import { normalizeDomain } from "../../security/security";
import type { ProviderInboundMail } from "../submission_contracts";

/** "Subject: Website - Phishing - bigelephant009.com" (auto-response subject & body). */
const SUBJECT_DOMAIN = /\bSubject:\s*Website\s*-\s*[^-\r\n]+-\s*([^\s<>,;]+)/gi;
/** "Website - Phishing - bigelephant009.com - Case #: 53771629" (human follow-up subject). */
const CASE_SUBJECT_DOMAIN = /^Website\s*-\s*[^-\r\n]+-\s*([^\s<>,;]+)\s*-\s*Case\s*#/gim;
/** "Domain Name: bigelephant009.com" (quoted form submission). */
const BODY_DOMAIN = /\bDomain Name:\s*([^\s<>,;]+)/gi;
/** Salesforce Lightning Threading token carried by PDR's case replies. */
const SALESFORCE_THREAD_TOKEN = /\bthread::[A-Za-z0-9_-]{8,64}::/;
/** PDR Salesforce case number in auto-responses ("Case Number : 53771629") or replies ("Case #: 53771629"). */
const CASE_NUMBER = /\bCase\s*(?:#|Number)\s*[:：]?\s*\d{4,15}\b/i;

/**
 * The domains a PublicDomainRegistry mail names: its auto-response omits our
 * `PS-...` reference and names only the reported registrable domain in
 * `Subject: Website - Phishing - <domain>`.
 */
export function publicDomainRegistryReportedDomains(text: string): string[] {
	const named = [
		...text.matchAll(SUBJECT_DOMAIN),
		...text.matchAll(CASE_SUBJECT_DOMAIN),
		...text.matchAll(BODY_DOMAIN),
	].map((match) => normalizeDomain(match[1]!));
	return [...new Set(named.filter((domain): domain is string => Boolean(domain)))];
}

/** Extract the latest Salesforce Lightning Threading token from PDR's inbound mail. */
export function publicDomainRegistryThreadToken(inboundMessages: readonly string[]): string | undefined {
	for (let i = inboundMessages.length - 1; i >= 0; i--) {
		const match = SALESFORCE_THREAD_TOKEN.exec(inboundMessages[i]!);
		if (match) return match[0];
	}
	return undefined;
}

/** PDR only accepts email replies on an already-opened Salesforce case thread. */
export function hasPublicDomainRegistryCaseThread(inboundMessages: readonly string[]): boolean {
	return inboundMessages.some((text) => SALESFORCE_THREAD_TOKEN.test(text) || CASE_NUMBER.test(text));
}

export const PUBLIC_DOMAIN_REGISTRY_INBOUND_MAIL = {
	messageKind: "reply",
	senderDomains: ["publicdomainregistry.com"],
	targetsNamed: publicDomainRegistryReportedDomains,
} satisfies Omit<ProviderInboundMail, "confirmationIds">;
