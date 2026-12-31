import { cleanDnsDefinition, cleanDnsProvider } from "../kit/cleandns_provider";

/**
 * Tonic, the .to registry and its registrar. Since December 2026
 * hostmaster@tonic.to answers every report with "please complete this web
 * form": www.tonic.to/abuse, which embeds CleanDNS's hosted form of its
 * partner, the Internet Naming Company, whose configuration lists `to` among
 * the zones it watches (read 2026-12-31). The page's path is `inco`; the
 * configuration's own code, which the report names, opens the same form.
 */
export const TONIC_PROVIDER = cleanDnsDefinition({
	key: "tonic",
	displayName: "Tonic",
	version: "2026-12-31.1",
	exactMailboxes: ["hostmaster@tonic.to"],
	registrarIds: [],
	client: "internetnamingcompany",
	clientName: "Internet Naming Co",
});

export const tonic = cleanDnsProvider(TONIC_PROVIDER, ["tonic.to", "internetnaming.co"]);
