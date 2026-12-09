import { definePinned } from "../kit/pin";
import { SPAMHAUS_API_BASE } from "./api";

/**
 * Code-owned contract for Spamhaus Threat Intel Community submissions: a
 * supplemental blocklist feed beside the takedown routes, for every web
 * target with an observed URL and every phishing email.
 *
 * `threatTypes` are Spamhaus's codes per submission kind and report
 * allegation, as its public `GET lookup/threats-types` lists them (read
 * 2026-12-06, kept in `threat_types.fixture.json`): `phish` for domain, URL
 * and email, `scam` for domain and URL. `ip` has neither, so IP targets go
 * as URLs. An allegation without a code (malware, copyright, other) is not
 * submitted: no code says it, and Spamhaus would list it as something it is
 * not. A 400 naming the threat type sends the route to a person
 * (`postSpamhausSubmission`).
 *
 * `maximumMessageBytes`: "max raw content length: 150Kb", read as decimal
 * kilobytes so a message at the boundary is never cut by a binary reading.
 */
export const SPAMHAUS_PROVIDER = definePinned({
	key: "spamhaus",
	displayName: "Spamhaus",
	version: "2026-12-06.1",
	exactMailboxes: [],
	supplemental: true,
	supplementalTargets: [
		{ targetType: "domain" as const, requiresObservedUrl: true as const, allegationCategories: ["phishing", "impersonation", "fraud"] as const },
		{ targetType: "ip" as const, requiresObservedUrl: true as const, allegationCategories: ["phishing", "impersonation", "fraud"] as const },
		{ targetType: "email" as const, allegationCategories: ["phishing", "impersonation"] as const },
	],
	apiBase: SPAMHAUS_API_BASE,
	threatTypes: {
		domain: { phishing: "phish", impersonation: "phish", fraud: "scam" },
		url: { phishing: "phish", impersonation: "phish", fraud: "scam" },
		email: { phishing: "phish", impersonation: "phish" },
	},
	maximumReasonLength: 3_999,
	maximumMessageBytes: 150_000,
});

/** Spamhaus's code for a report's allegation as one kind of submission; undefined when it has none. */
export function spamhausThreatType(kind: keyof typeof SPAMHAUS_PROVIDER.threatTypes, allegation: string | undefined): string | undefined {
	const codes: Readonly<Record<string, string>> = SPAMHAUS_PROVIDER.threatTypes[kind];
	return allegation && Object.hasOwn(codes, allegation) ? codes[allegation] : undefined;
}
