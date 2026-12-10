import { definePinned, serviceReporter } from "../kit/pin";

/**
 * Code-owned contract for Banxa's Freshdesk "Report a scam" web portal
 * (https://support.banxa.com/en/support/tickets/new).
 *
 * Reports routed to `fraud@banxa.com` (including `banxa-merchant:*` payment
 * on-ramp value-drop reports) are submitted natively through Banxa's Freshdesk
 * ticket form under `ticket_type = "Report a scam"`. When the portal rejects
 * the report, needs human intervention (e.g. CAPTCHA block), or cannot draft,
 * `emailFallback` sends a plain-text compliance email to `fraud@banxa.com`.
 */
export const BANXA_PROVIDER = definePinned({
	key: "banxa",
	displayName: "Banxa Fraud & Scam Portal",
	version: "2026-12-10.1",
	exactMailboxes: ["fraud@banxa.com"],
	supplemental: false,
	emailFallback: { format: "plain" } as const,
	reportUrl: "https://support.banxa.com/en/support/tickets/new",
	submitUrl: "https://support.banxa.com/en/support/tickets",
	formSelector: "#new_helpdesk_ticket",
	formId: "1388",
	ticketType: "Report a scam",
	defaultCountry: "N/A Not Available",
	defaultOrderReference: "N/A",
	selectors: {
		ticketType: 'select[name="helpdesk_ticket[ticket_type]"]',
		country: 'select[name="helpdesk_ticket[custom_field][cf_country191415_1051165]"]',
		recaptcha: '#recaptcha-frame, iframe[src*="/recaptcha/"], textarea[name="g-recaptcha-response"]',
	},
	fields: {
		utf8: "utf8",
		authenticityToken: "authenticity_token",
		formId: "helpdesk_ticket[form_id]",
		email: "helpdesk_ticket[email]",
		name: "helpdesk_ticket[name]",
		ticketType: "helpdesk_ticket[ticket_type]",
		orderReference: "helpdesk_ticket[custom_field][cf_order_reference_1051165]",
		country: "helpdesk_ticket[custom_field][cf_country191415_1051165]",
		descriptionHtml: "helpdesk_ticket[ticket_body_attributes][description_html]",
		attachments: "helpdesk_ticket[attachments][][resource]",
		recaptcha: "g-recaptcha-response",
	},
	/** Required inputs that must be rendered on the form before submitting. */
	requiredRenderedFields: [
		"authenticity_token",
		"helpdesk_ticket[form_id]",
		"helpdesk_ticket[ticket_type]",
		"helpdesk_ticket[email]",
		"helpdesk_ticket[ticket_body_attributes][description_html]",
	] as const,
	/** Conditional / optional inputs that are included whenever rendered. */
	conditionalFields: {
		orderReference: "helpdesk_ticket[custom_field][cf_order_reference_1051165]",
		country: "helpdesk_ticket[custom_field][cf_country191415_1051165]",
		name: "helpdesk_ticket[name]",
	} as const,
	descriptionMaximumLength: 8_000,
	orderReferenceMaximumLength: 64,
	urlMaximumLength: 500,
	maximumUrls: 10,
	/** Screenshots accepted by Freshdesk's ticket attachment input. */
	evidence: { acceptedMimeTypes: ["image/png", "image/jpeg", "image/gif"] as const, maximumBytes: 5_000_000 },
	/** Maximum size of an optional `payment-onramp-evidence.json` attachment. */
	maximumJsonEvidenceBytes: 512_000,
	timeoutMs: 60_000,
	reporter: serviceReporter,
});
