import type { Dossier, DossierSite } from "../referral/dossier";
import { registrableDomain } from "../abuse/security/security";

/**
 * The registrable domains a campaign itself uses: its sites' hosts and the
 * servers its forms send to. A host verified to be the brand's own (its real
 * API a kit relays to) is the brand's, not the campaign's.
 */
export function campaignOwnDomains(dossier: Pick<Dossier, "sites">): Set<string> {
	return new Set(dossier.sites.flatMap((site) => [site.host, ...(site.dataDestinations ?? []).filter((destination) => !destination.brandOwned).map((destination) => destination.url)])
		.filter((value): value is string => Boolean(value))
		.map(asciiRegistrableDomain)
		.filter((domain): domain is string => Boolean(domain)));
}

/**
 * The registrable domain of a URL or host, in ASCII (Punycode) as a URL's
 * hostname reads it, so `bücher.de` from a verdict and `xn--bcher-kva.de`
 * from a fetched page are one domain.
 */
export function asciiRegistrableDomain(value: string): string | undefined {
	let host = value;
	try {
		host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}/`).hostname;
	} catch {
		// Not a URL or host: left to registrableDomain to refuse.
	}
	return registrableDomain(host);
}

/**
 * The registrable domain of the official site a site's verdict says it
 * imitates. The official URL comes from analysing attacker-controlled pages,
 * so a domain the campaign itself uses (`own`) is never the brand's: it
 * would make the campaign's own server the brand.
 */
export function officialBrandDomain(site: Pick<DossierSite, "verdict">, own: ReadonlySet<string>): string | undefined {
	const officialUrl = site.verdict?.impersonates?.officialUrl;
	const domain = officialUrl ? asciiRegistrableDomain(officialUrl) : undefined;
	return domain && !own.has(domain) ? domain : undefined;
}
