import type { ProviderDecision, ProviderDecisionSource, ProviderInboundMail } from "../submission_contracts";
import { notificationVerdict } from "../kit/notification_verdict";
import { normalizeDomain } from "../../security/security";
import { sentenceContaining } from "../../../util/text";

/** "Phishing Report: #492125 [trylevo.app]" */
const SUBJECT_DOMAIN = /^Phishing Report:\s*#\d+\s*\[([^\]\s]+)\]/gim;
/** "Thank you for reporting domain: trylevo.app" */
const BODY_DOMAIN = /\breporting domain:\s*([^\s<>,;]+)/gi;
/**
 * A registrar's suspension: "We have placed the domain on ClientHold status",
 * "the domain has been suspended".
 */
const SUSPENDED = /\b(?:placed|put|set)\s+(?:the\s+|this\s+)?domain\s+(?:on|in|to|into)\s+(?:client|server)?\s?hold\b|\b(?:suspended|deactivated|disabled)\s+(?:the|this)\s+domain\b|\bdomain\s+(?:has\s+been|was|is\s+now)\s+(?:suspended|deactivated|disabled|placed\s+on\s+(?:client|server)?\s?hold)\b/i;
/**
 * The clause that says it, from its subject to its end: NameSilo writes no
 * punctuation at all ("…domain: x.com We have placed the domain on
 * ClientHold status Hello, …"), so its sentence runs on past it.
 */
const SUSPENSION_CLAUSE = new RegExp(`(?:\\b(?:we|the|this)\\s+(?:have\\s+)?(?:domain\\s+)?)?(?:${SUSPENDED.source})(?:\\s+status)?`, "i");

/** The domains a NameSilo phishing-report result names, in its subject and its "reporting domain:" line. */
export function nameSiloReportedDomains(text: string): string[] {
	const named = [...text.matchAll(SUBJECT_DOMAIN), ...text.matchAll(BODY_DOMAIN)].map((match) => normalizeDomain(match[1]!));
	return [...new Set(named.filter((domain): domain is string => Boolean(domain)))];
}

/** What NameSilo decided, from its "Phishing Report: #N [domain]" result mail: a ClientHold is a suspension of the domain. */
export function nameSiloDecision({ text }: ProviderDecisionSource): ProviderDecision | undefined {
	const suspended = text ? sentenceContaining(text, SUSPENDED) : undefined;
	if (!suspended) return undefined;
	const clause = SUSPENSION_CLAUSE.exec(suspended)?.[0];
	return {
		outcome: "action_taken",
		label: "Domain suspended",
		sentence: suspended,
		...(clause && clause !== suspended.replace(/[.!?]$/, "") ? { excerpt: `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.` } : {}),
	};
}

/**
 * NameSilo's form gives no receipt; it mails its result from namesilo.com,
 * naming the reported domain. Its abuse team's human replies come from its
 * Freshdesk (namesiloabuse.freshdesk.com) in the thread of our mail.
 */
export const NAMESILO_INBOUND_MAIL = {
	senderDomains: ["namesilo.com"],
	targetsNamed: nameSiloReportedDomains,
	verdictOf: notificationVerdict(nameSiloDecision),
} satisfies Omit<ProviderInboundMail, "confirmationIds">;
