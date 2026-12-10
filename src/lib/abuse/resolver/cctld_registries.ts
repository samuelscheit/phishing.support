import { canonicalHost } from "../../network/url";

export type CctldRegistryFallback = {
	/** Official, reviewed abuse intake mailbox for the ccTLD registry or its designated national CERT. */
	email: string;
	/** Display name shown on the abuse route. */
	providerName: string;
	/** Official policy URL where this reporting channel is published. */
	policyUrl: string;
	/**
	 * When set, only report these allegation categories to this channel (e.g.
	 * phishing-only national CERT inboxes). Omit when the registry accepts all
	 * confirmed web abuse categories.
	 */
	allegationCategories?: readonly string[];
};

/**
 * Reviewed fallback contacts for RDAP-less ccTLDs when neither port-43 WHOIS
 * nor IANA registrar matching finds a verified registrar abuse route.
 *
 * Registries that explicitly refuse non-court takedowns (e.g. nic.at for .at,
 * DENIC for .de) or publish no open abuse intake email (e.g. EURid for .eu)
 * are intentionally omitted so reports are not sent to non-actionable support
 * addresses.
 */
const CCTLD_REGISTRY_FALLBACKS: Readonly<Record<string, CctldRegistryFallback>> = {
	// SWITCH (.ch / .li) directs phishing website reports to NCSC's antiphishing.ch
	// (https://www.nic.ch/security/malware/, https://switch.ch/phishing/report-phishing).
	ch: {
		email: "reports@antiphishing.ch",
		providerName: "NCSC antiphishing.ch (.ch)",
		policyUrl: "https://switch.ch/phishing/report-phishing",
		allegationCategories: ["phishing"],
	},
	li: {
		email: "reports@antiphishing.ch",
		providerName: "NCSC antiphishing.ch (.li)",
		policyUrl: "https://switch.ch/phishing/report-phishing",
		allegationCategories: ["phishing"],
	},
};

/**
 * Look up a reviewed ccTLD registry fallback for `domain` and optional
 * `allegationCategory`. Returns undefined when no verified channel exists for
 * the TLD or the category is outside that channel's scope.
 */
export function resolveCctldRegistryFallback(domain: string, allegationCategory?: string): CctldRegistryFallback | undefined {
	const host = canonicalHost(domain);
	const dot = host.lastIndexOf(".");
	if (dot <= 0) return undefined;
	const tld = host.slice(dot + 1);
	const entry = CCTLD_REGISTRY_FALLBACKS[tld];
	if (!entry) return undefined;
	if (entry.allegationCategories) {
		if (!allegationCategory || !entry.allegationCategories.includes(allegationCategory)) return undefined;
	}
	return entry;
}
