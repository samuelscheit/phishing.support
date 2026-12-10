import { definePinned, serviceReporter } from "../kit/pin";

/**
 * Code-owned contract for Global Domain Group's abuse form
 * (https://www.globaldomaingroup.com/report-abuse).
 * Global Domain Group's abuse@ mailbox is not monitored and auto-replies
 * directing reporters to this web form. The form carries a Cloudflare
 * Turnstile widget (`#challenge-report-abuse`) and submits multipart
 * FormData to `/controller/report/abuse`. IANA registrar ID 3956 is
 * Global Domain Group LLC.
 */
export const GLOBAL_DOMAIN_GROUP_PROVIDER = definePinned({
	key: "globaldomaingroup",
	displayName: "Global Domain Group",
	version: "2026-12-10.1",
	exactMailboxes: ["abuse@globaldomaingroup.com"],
	registrarIds: [3956],
	supplemental: false,
	formUrl: "https://www.globaldomaingroup.com/report-abuse",
	/** The native `<select>` that switches the active abuse form. */
	abuseTypeSelector: 'select[name="abuseType"]',
	/** Abuse type values offered by `select[name="abuseType"]`. */
	abuseTypes: {
		phishing: "2",
		malware: "8",
	} as const,
	/** The active `<form>` for each supported abuse type. */
	formSelectors: {
		phishing: ".abuse-form.phishing form",
		malware: ".abuse-form.malware form",
	} as const,
	/** The one multipart endpoint the form's `submitAbuse()` posts to. */
	submitUrl: "https://www.globaldomaingroup.com/controller/report/abuse",
	/** The Turnstile container initialized by `cloudflare-turnstile.js`. */
	turnstileWidgetSelector: "#challenge-report-abuse",
	fields: {
		name: "fullName",
		email: "emailAddress",
		emailConfirmation: "confirmEmailAddress",
		phone: "phone",
		domain: "domain",
		officialWebsite: "officialWebsite",
		proxyLocations: "vpnProxy",
		domainPath: "fullDomainPath",
		comments: "comments",
		files: "files",
		abuseType: "abuseType",
		turnstile: "cf-turnstile-response",
		dateOfMaliciousEncounter: "dateOfMaliciousEncounter",
		nameOfMaliciousFile: "nameOfMaliciousFile",
		briefDescriptionOfTheIssue: "briefDescriptionOfTheIssue",
	},
	/** Answer for the form's "not applicable" inputs. */
	notApplicable: "N/A",
	/** Safe length limit for single-line text inputs. */
	inputMaximumLength: 255,
	commentsMaximumLength: 3_000,
	urlsMaximumLength: 900,
	maximumUrls: 10,
	hostingLineMaximumLength: 400,
	/** Below this the narrative has no room and the comment is not drafted. */
	narrativeMinimumLength: 300,
	/** The form accepts image screenshots (`fileTypes` in `report-abuse.js`). */
	evidence: { acceptedMimeTypes: ["image/png", "image/jpeg", "image/gif"] as const, maximumBytes: 5_000_000 },
	timeoutMs: 60_000,
	reporter: serviceReporter,
});
