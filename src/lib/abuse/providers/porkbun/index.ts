import { cleanDnsDefinition, cleanDnsProvider } from "../kit/cleandns_provider";

/**
 * Porkbun (IANA ID 1861). Since December 2026 abuse@porkbun.com answers that
 * it takes no reports by email: "everything will now be handled through the
 * form", CleanDNS's hosted one, which porkbun.com/abuse links to.
 */
export const PORKBUN_PROVIDER = cleanDnsDefinition({
	key: "porkbun",
	displayName: "Porkbun",
	version: "2026-12-31.1",
	exactMailboxes: ["abuse@porkbun.com"],
	registrarIds: [1861],
	client: "porkbun",
	clientName: "Porkbun",
});

export const porkbun = cleanDnsProvider(PORKBUN_PROVIDER, ["porkbun.com"]);
