import { normalizeDomain, registrableDomain } from "../security/security";

/**
 * Known cross-domain abuse portal boundaries owned by the same provider
 * (e.g. Openprovider operates registrar.eu / abuse@registrar.eu and directs
 * reporters to https://www.openprovider.com/company/contact-us/report-abuse).
 */
const VERIFIED_PROVIDER_DOMAIN_ALIASES: Readonly<Record<string, readonly string[]>> = {
	"registrar.eu": ["openprovider.com"],
};

/** Expand verified provider domains with any known same-operator portal domains. */
export function expandVerifiedProviderDomains(domains: readonly string[]): string[] {
	const expanded: string[] = [];
	for (const domain of domains) {
		const normalized = normalizeDomain(domain);
		if (!normalized) continue;
		expanded.push(normalized);
		const root = registrableDomain(normalized) ?? normalized;
		for (const alias of VERIFIED_PROVIDER_DOMAIN_ALIASES[root] ?? []) {
			const normalizedAlias = normalizeDomain(alias);
			if (normalizedAlias) expanded.push(normalizedAlias);
		}
	}
	return [...new Set(expanded)];
}

/** For an explicit abuse mailbox, its registrable provider domain (and any known same-operator portal alias) is the verified web boundary. */
export function verifiedDomainsForEmailRoute(email: string): string[] {
	const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
	const root = registrableDomain(domain);
	return root ? expandVerifiedProviderDomains([root]) : [];
}

/** Validates an explicit email-route link against only its verified domains. */
export function isVerifiedEmailRouteOriginAllowed(verifiedDomains: string[], url: URL): boolean {
	if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return false;
	const host = normalizeDomain(url.hostname);
	if (!host) return false;
	return verifiedDomains.some((domain) => {
		const normalized = normalizeDomain(domain);
		return Boolean(normalized && (host === normalized || host.endsWith(`.${normalized}`)));
	});
}
