import { serviceIdentity } from "../../../network/service_identity";
import { definePinned } from "../kit/pin";

/** The form's "Google Cloud Platform Service" radio values. */
export const GOOGLE_CLOUD_SERVICES = ["n_a", "google_app_engine", "compute_engine", "cloud_storage"] as const;
export type GoogleCloudService = (typeof GOOGLE_CLOUD_SERVICES)[number];

/**
 * Code-owned contract for Google's "Report suspected abuse on Google Cloud
 * Platform" form. Google's IP abuse mailboxes route here: network-abuse@
 * auto-replies with the form link, google-cloud-compliance@ asks for the date
 * and address the form collects, and ripe-contact@ / lacnic-contact@ are
 * Google's regional RIR abuse-c contacts on its IPv6 blocks (e.g.
 * 2a00:1450:4000::/37 for script.google.com), which do not act on abuse mail
 * and otherwise open a duplicate email route beside the IPv4 form route.
 */
export const GOOGLE_CLOUD_PROVIDER = definePinned({
	key: "google_cloud",
	displayName: "Google Cloud Abuse Report",
	version: "2026-12-03.1",
	exactMailboxes: [
		"network-abuse@google.com",
		"google-cloud-compliance@google.com",
		"ripe-contact@google.com",
		"lacnic-contact@google.com",
	],
	supplemental: false,
	reportPageUrl: "https://support.google.com/code/contact/cloud_platform_report?hl=en",
	/** The help-center endpoint the form posts to; its JSON response says whether a case was created. */
	submitEndpointPath: "/apis/cufinsert",
	/** The checkbox reCAPTCHA the form falls back to when its invisible check does not pass. */
	captcha: {
		solver: "browser_fabric" as const,
		kind: "recaptcha" as const,
		/** The checkbox widget's own response field; the invisible check keeps another one. */
		tokenSelector: ".g-recaptcha-v2 textarea[name='g-recaptcha-response']",
	},
	abuseDetailsMaximumLength: 1_000,
	reporter: {
		email: serviceIdentity.mailbox,
	},
});

