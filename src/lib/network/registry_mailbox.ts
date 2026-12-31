/**
 * The Regional Internet Registries' own mailboxes. A registry's covering
 * block lists them, and Cloudflare names one as a site's host when the
 * network publishes no abuse contact of its own, but every RIR states it
 * cannot investigate network abuse (APNIC's 14.0.0.0/8: "unable to
 * investigate complaints of network abuse"), so an abuse report never goes
 * to one.
 */
const REGISTRY_MAIL_DOMAINS = ["afrinic.net", "apnic.net", "arin.net", "lacnic.net", "ripe.net"];

export function isRegistryMailbox(email: string): boolean {
	const domain = email.split("@").at(-1)!.toLowerCase();
	return REGISTRY_MAIL_DOMAINS.some((registry) => domain === registry || domain.endsWith(`.${registry}`));
}
