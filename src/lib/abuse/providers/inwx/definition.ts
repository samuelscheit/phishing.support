import { definePinned, serviceReporter } from "../kit/pin";

/** The complaint types this service files with INWX. */
export type InwxReportKind = "phishing" | "malware";

/**
 * Code-owned contract for INWX's abuse report form
 * (https://www.inwx.com/en/abuse/report/phishing), read from the page and its
 * client bundle on 2026-12-14. INWX GmbH (IANA registrar ID 1420) retired
 * `abuse@inwx.com` and `abuse@inwx.de`, auto-replying to use this web form
 * exclusively. The form validates that INWX holds the domain via
 * `/api/v1/domain/check` (`status === "internal"`), gates submission behind
 * INWX's mCaptcha widget (`https://captcha.inwx.com`), and posts multipart
 * FormData to `/api/v1/abuse`, returning `{ ticketNumber }`.
 */
export const INWX_PROVIDER = definePinned({
	key: "inwx",
	displayName: "INWX Abuse Form",
	version: "2026-12-14.1",
	exactMailboxes: ["abuse@inwx.com", "abuse@inwx.de"],
	registrarIds: [1420],
	supplemental: false,
	formUrl: "https://www.inwx.com/en/abuse/report/phishing",
	/** Present once the Next.js form has hydrated. */
	formSelector: "#abuse-domain-field",
	domainCheckUrl: "https://www.inwx.com/api/v1/domain/check",
	submitUrl: "https://www.inwx.com/api/v1/abuse",
	/** Only `domain` ("Domain Registration"); adding `web` triggers `/api/v1/abuse/hosting-check`. */
	services: ["domain"] as const,
	/** INWX category slugs (`categorySlug`) with `hasUrlField: true`, no emailHeader/whoisInfo required. */
	categories: {
		phishing: "phishing",
		malware: "malware",
	} as const,
	locale: "en",
	/** `@mcaptcha/react-glue` widget mounted in the form's submit dialog, passed by Fabric's `mcaptcha` adapter. */
	captcha: {
		origin: "https://captcha.inwx.com",
		widgetUrl: "https://captcha.inwx.com/widget/?sitekey=bVkhW6GnH1TQwiHZtZhTzzNbPzJe3SZ6",
		widgetSelector: "#mcaptcha-widget__iframe",
		inputId: "mcaptcha__token",
		inputName: "mcaptcha__token",
		iframeId: "mcaptcha-widget__iframe",
		containerId: "inwx-mcaptcha-container",
	} as const,
	/** The form requires 1 to 5 files (JPG, PNG, PDF or TXT, up to 10 MB each). */
	evidence: {
		acceptedMimeTypes: ["image/png", "image/jpeg"] as const,
		maximumBytes: 10 * 1024 * 1024,
	},
	maximumDescriptionLength: 4_000,
	urlsMaximumLength: 900,
	urlMaximumLength: 500,
	maximumUrls: 10,
	hostingLineMaximumLength: 400,
	narrativeMinimumLength: 300,
	timeoutMs: 60_000,
	rateLimitRetryAfterMs: 15 * 60_000,
	reporter: serviceReporter,
});
