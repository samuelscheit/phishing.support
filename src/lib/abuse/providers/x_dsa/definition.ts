import { definePinned } from "../kit/pin";

/** An X post URL as a case keeps it (`xPostUrl`): what the form's content field takes. */
export const X_POST_URL = /^https:\/\/x\.com\/[A-Za-z0-9_]{1,15}\/status\/\d{1,20}$/;

/**
 * Code-owned contract for X's Digital Services Act notice form
 * (help.x.com/en/forms/dsa/report, "Report Illegal Content in the EU"), read
 * on 2026-12-11. X takes no abuse mail for ads; this form is its documented
 * channel for illegal content in the EU and accepts reports without an X
 * account, once the reporter's email is verified by a code X mails
 * ("594136 ist Ihr X-Bestätigungscode" from verify@x.com: the subject follows
 * the egress' country). The form names the account and up to five of its
 * posts, all of which must be that account's.
 *
 * Its Cloudflare Turnstile, which the form runs before it sends the code and
 * again before it files, fails from the server's address ("We couldn’t send
 * a code to that email address"): the session leaves through the residential
 * egress, where Fabric's solver passes it.
 */
export const X_DSA_PROVIDER = definePinned({
	key: "x_dsa",
	displayName: "X Safety (DSA illegal content notice)",
	version: "2026-12-11.1",
	exactMailboxes: [],
	supplemental: true,
	supplementalTargets: [{
		targetType: "service_account" as const,
		requiresObservedUrl: true,
		normalizedTargetPattern: "^x-account:[a-z0-9_]{1,15}$",
		observedUrlPattern: X_POST_URL.source,
		allegationCategories: ["phishing", "malware"],
	}],
	reportUrl: "https://help.x.com/en/forms/dsa/report",
	codeMail: {
		provider: "X",
		senderDomains: ["x.com"],
		// The subject is localized ("… ist Ihr X-Bestätigungscode", "… is your X verification code"); the code leads it.
		subjectPattern: "x",
		codePattern: "^(\\d{6})\\b",
		codeSource: "subject" as const,
		maxAgeMs: 10 * 60_000,
		waitMs: 3 * 60_000,
	},
	/** The form's own captions and values, in the order a report passes them. */
	form: {
		contentType: { ad: "Ad", post: "Post" },
		reason: "Scams and fraud",
		/** The reason's subcategory per allegation: malware has none of its own under scams and fraud. */
		subcategory: { phishing: "Phishing", malware: "Other" },
		maximumDetailsLength: 1000,
		maximumPosts: 5,
		success: "We’ve received your report",
	},
	/** The form's "This content violates the laws in" options by country code, as it lists them. */
	countries: {
		AT: "Austria", BE: "Belgium", BG: "Bulgaria", CY: "Cyprus", CZ: "Czech Republic", DE: "Germany", DK: "Denmark", EE: "Estonia", ES: "Spain",
		FI: "Finland", FR: "France", GR: "Greece", HR: "Croatia", HU: "Hungary", IE: "Ireland", IT: "Italy", LT: "Lithuania", LU: "Luxembourg",
		LV: "Latvia", MT: "Malta", NL: "Netherlands", PL: "Poland", PT: "Portugal", RO: "Romania", SE: "Sweden", SI: "Slovenia", SK: "Slovakia",
	},
});
