import { cleanDnsForm } from "../kit/cleandns";
import { definePinned, serviceReporter } from "../kit/pin";

/**
 * Code-owned contract for Name.com's Report Abuse form. Since early December
 * 2026 www.name.com/abuse (behind a Cloudflare challenge) only embeds
 * CleanDNS's hosted form for the client `namecom`, so the route files the
 * report there, from a real Chrome on CleanDNS's own page, which has no
 * challenge. Name.com acts only as registrar (IANA ID 625) or hosting
 * provider. abuse@name.com is quoted by third parties but auto-replies "not
 * monitored".
 */
export const NAME_COM_PROVIDER = definePinned({
	key: "name_com",
	displayName: "Name.com",
	version: "2026-12-06.1",
	exactMailboxes: ["abuse@name.com"],
	registrarIds: [625],
	supplemental: false,
	form: cleanDnsForm("namecom", "Name.com"),
	descriptionMaximumLength: 2_000,
	urlsMaximumLength: 700,
	urlMaximumLength: 500,
	maximumUrls: 10,
	hostingLineMaximumLength: 400,
	/** Below this the narrative has no room and the report is not drafted. */
	narrativeMinimumLength: 300,
	/** "Brand or Company Being Imitated", which a phishing report needs. */
	brandMaximumLength: 100,
	/** The form requires a screenshot ("You must provide evidence"); it takes files up to 32 MiB. */
	evidence: { acceptedMimeTypes: ["image/png", "image/jpeg"], maximumBytes: 32 * 1024 * 1024 },
	reporter: serviceReporter,
});
