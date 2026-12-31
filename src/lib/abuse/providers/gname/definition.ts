import { serviceIdentity } from "../../../network/service_identity";
import { normalizeMailbox } from "../../mail/shared";
import { definePinned } from "../kit/pin";

/** The complaint types this service files: the form's `lx` values. */
export type GnameComplaintKind = "phishing" | "malware";

/** Accredited GNAME registrar IDs, reviewed against IANA registrar data. */
const GNAME_REGISTRAR_IDS = Object.freeze([
	1923,
	...range(3941, 3950),
	...range(3980, 4019),
	...range(4043, 4142),
	...range(4164, 4312),
	...range(4343, 4542),
]);

function range(start: number, end: number): number[] {
	return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

/**
 * Code-owned contract for GNAME's abuse complaint form (www.gname.com/abuse),
 * read from its page and `lyts.js` on 2026-11-07. GNAME's RDAP names
 * complaint@gname.com; the form is its documented channel and returns a
 * case number. A complaint needs a mailed code, and the code is sent only
 * after the form's behavioural slider passes, which the browser's own solver
 * does. Phishing is "Set up phishing
 * and fraud site" (category 2); the form has no malware type, so malware is
 * "Other issue" (category 4). The complaint is filed under the mailbox the
 * code went to, `gnameReporter`'s, not the service's.
 */
export const GNAME_PROVIDER = definePinned({
	key: "gname",
	displayName: "GNAME Abuse Complaint",
	version: "2026-12-31.1",
	/** When the form files nothing (its code mail may never arrive), complaint@gname.com still gets the report. */
	emailFallback: { format: "plain" } as const,
	exactMailboxes: ["complaint@gname.com"],
	registrarIds: [...GNAME_REGISTRAR_IDS],
	supplemental: false,
	origin: "https://www.gname.com",
	complaintTypes: {
		phishing: { lx: 8, pageUrl: "https://www.gname.com/abuse/category/2", caption: "Set up phishing and fraud site", legalBrandUrl: true },
		malware: { lx: 7, pageUrl: "https://www.gname.com/abuse/category/4", caption: "Other issue", legalBrandUrl: false },
	},
	/** The form's own slider before it mails a code: GnSliderVerify, scored at `/request/slideverify`, passed by the browser's own solver. */
	captcha: { solver: "browser_fabric" as const, kind: "gname_slider" as const },
	codeMail: {
		provider: "GNAME",
		// gname.com/help/396.html: its system mail comes from gname@gname.net,
		// gname@gname.vip, and noreply@share-dns.net. The code mail of
		// 2026-11-07 came from gname@gname.net through Aliyun DirectMail.
		senderDomains: ["gname.net", "gname.vip", "share-dns.net"],
		// "GNAME: Verify your email address"
		subjectPattern: "verify your email",
		// "Here's your verification code: <strong>752253</strong>"
		codePattern: "verification code:?\\s*(\\d{6})\\b",
		maxAgeMs: 10 * 60_000,
		waitMs: 4 * 60_000,
	},
	evidence: {
		acceptedMimeTypes: ["image/png", "image/jpeg"] as const,
		maximumBytes: 2 * 1024 * 1024,
	},
	/** `sm`: "1-1000 digits", as GNAME's server counts them (`gnameDescriptionLength`). */
	maximumDescriptionLength: 1_000,
	descriptionCount: "html_escaped_utf8_bytes" as const,
});

export type GnameReporter = { name: string; email: string };

/**
 * Who files GNAME's form: the service, at `GNAME_REPORTER_EMAIL`. GNAME mails
 * its code only to mainstream mail providers. Its form answered every request
 * for support@phishing.support "An e-mail has been sent" (both of its sending
 * lines, `fsxl` 1 and 2), yet no code mail ever arrived there, nor at
 * report@phishing.support, at another iCloud custom domain or at mail.tm,
 * while one for an @me.com address arrived within seconds (probe of
 * 2026-12-06). Alibaba Cloud's and Eranet's codes, sent through the same
 * Aliyun DirectMail, reach support@phishing.support, so the filter is
 * GNAME's. The address must be one at a mainstream provider that delivers
 * into the IMAP account the code reader searches (an @icloud.com alias of
 * it). Without it GNAME's domains are not routed to the form at all; they get
 * mail to the registrar's abuse mailbox (complaint@gname.com).
 */
export function gnameReporter(environment: Readonly<Record<string, string | undefined>> = process.env): GnameReporter | undefined {
	const configured = environment.GNAME_REPORTER_EMAIL?.trim();
	if (!configured) return undefined;
	const email = normalizeMailbox(configured);
	if (!email) throw new Error("GNAME_REPORTER_EMAIL must be one valid mailbox.");
	if (email.endsWith(`@${serviceIdentity.mailbox.split("@")[1]}`)) throw new Error("GNAME_REPORTER_EMAIL must be at a mainstream mail provider: GNAME sends no code to the service's own domain.");
	return { name: serviceIdentity.name, email };
}

