import { cleanDnsDefinition } from "../kit/cleandns_provider";

/**
 * Name.com's Report Abuse form. Since early December 2026 www.name.com/abuse
 * (behind a Cloudflare challenge) only embeds CleanDNS's hosted form for the
 * client `namecom`, so the route files the report there, from a real Chrome
 * on CleanDNS's own page, which has no challenge. Name.com acts only as
 * registrar (IANA ID 625) or hosting provider. abuse@name.com is quoted by
 * third parties but auto-replies "not monitored".
 */
export const NAME_COM_PROVIDER = cleanDnsDefinition({
	key: "name_com",
	displayName: "Name.com",
	version: "2026-12-06.1",
	exactMailboxes: ["abuse@name.com"],
	registrarIds: [625],
	client: "namecom",
	clientName: "Name.com",
});
