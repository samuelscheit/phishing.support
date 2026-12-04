import { definePinned, serviceReporter } from "../kit/pin";

/**
 * Squarespace's abuse mailboxes (`abuse-complaints@squarespace.com`,
 * `abuse-network@squarespace.com`, `abuse@squarespace.com`) return an automated
 * Zendesk notice directing reporters to the webforms listed in Squarespace's
 * Reporting Abuse guide (`hc/articles/11580957865869`).
 *
 * Domains registered via Squarespace Domains LLC (IANA 3827) and Squarespace
 * Domains II LLC (IANA 895, including domains migrated from Google Domains) as
 * well as sites hosted on Squarespace are reported through two dedicated
 * Zendesk Help Center forms (`23532118441357` for phishing/pharming and
 * `23533543321357` for malware). Both forms sit behind a Cloudflare managed
 * challenge and require an attached screenshot plus a visual-evidence
 * acknowledgement checkbox, with no CAPTCHA on the form itself.
 */
export const SQUARESPACE_PROVIDER = definePinned({
	key: "squarespace",
	displayName: "Squarespace",
	version: "2026-12-04.1",
	exactMailboxes: ["abuse-complaints@squarespace.com", "abuse-network@squarespace.com", "abuse@squarespace.com"],
	registrarIds: [895, 3827],
	supplemental: false,
	origin: "https://support.squarespace.com",
	locale: "en-us",
	forms: {
		phishing: {
			ticketFormId: "23532118441357",
			url: "https://support.squarespace.com/hc/en-us/requests/new?ticket_form_id=23532118441357",
		},
		malware: {
			ticketFormId: "23533543321357",
			url: "https://support.squarespace.com/hc/en-us/requests/new?ticket_form_id=23533543321357",
		},
	},
	/** Present once Cloudflare's challenge is passed and the React request form has mounted. */
	formSelector: 'form.request-form[action="/hc/en-us/requests"]',
	/** Native form action; accepts multipart FormData with `authenticity_token`. */
	submitUrl: "https://support.squarespace.com/hc/en-us/requests",
	submitPath: "/hc/en-us/requests",
	helpCenterPrefix: "/hc/en-us",
	/** Anonymous session endpoints used by Zendesk's Help Center React theme for CSRF tokens and binary uploads. */
	uploadCsrfUrl: "https://support.squarespace.com/api/v2/users/me.json",
	uploadUrl: "https://support.squarespace.com/api/v2/uploads.json",
	sessionCsrfUrl: "https://support.squarespace.com/api/v2/help_center/sessions.json",
	/** Matches the form's `request[...]` inputs verified during preflight. */
	fieldCheckPattern: "^request\\[",
	fields: {
		authenticityToken: "authenticity_token",
		ticketFormId: "request[ticket_form_id]",
		requesterEmail: "request[anonymous_requester_email]",
		/** Required `regexp` field ("Offending domain name(s)", `Format: http(s)://example.com`) shared by both forms. */
		offendingDomain: "request[custom_fields][30507547584653]",
		/** Optional text field ("Name of company or organization being impersonated") on the phishing form. */
		impersonatedBrand: "request[custom_fields][23533019222541]",
		/** Required text field ("Sender's email address(es)") on the malware form. */
		malwareSenderEmail: "request[custom_fields][23533822507149]",
		subject: "request[subject]",
		description: "request[description]",
		descriptionMimeType: "request[description_mimetype]",
		/** Required checkbox ("Acknowledgement of visual evidence") on both forms. */
		visualEvidenceAck: "request[custom_fields][25191291182349]",
		/** Hidden Locale tagger field rendered by Squarespace's theme (`la-en`). */
		locale: "request[custom_fields][21360278487053]",
		/** Hidden attachment field taking `JSON.stringify({ id, file_name, url })`. */
		attachments: "request[attachments][]",
	},
	descriptionMimeType: "text/plain",
	localeTag: "la-en",
	checkboxUnchecked: "off",
	checkboxChecked: "on",
	notApplicable: "N/A",
	subjectMaximumLength: 200,
	brandMaximumLength: 100,
	descriptionMaximumLength: 5_000,
	urlsMaximumLength: 1_500,
	urlMaximumLength: 500,
	maximumUrls: 10,
	hostingLineMaximumLength: 500,
	/** Below this the narrative has no room and the report is not drafted. */
	narrativeMinimumLength: 300,
	/** Zendesk Help Center attachment dropzone; required by the visual-evidence checkbox. */
	evidence: { acceptedMimeTypes: ["image/png", "image/jpeg", "image/gif"], maximumBytes: 20_000_000 },
	reporter: serviceReporter,
	timeoutMs: 30_000,
});
