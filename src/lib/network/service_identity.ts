import { isIP } from "node:net";
import { domainToASCII } from "node:url";

/**
 * The identity every provider sees for a report this service files: Netcraft,
 * Cloudflare, Tencent, and abuse mailboxes. A public submitter is only named
 * in the report text, never as the provider-facing reporter.
 */
export const serviceIdentity = {
	name: "Phishing Support",
	mailbox: "support@phishing.support",
	url: "https://phishing.support",
	countryCode: "DE",
	countryName: "Germany",
} as const;

/** E.164: `+` and 7 to 15 digits, the first not 0; single spaces or hyphens may group them. */
const INTERNATIONAL_PHONE = /^\+[1-9](?:[ -]?\d){6,14}$/;

/**
 * The service's contact phone, for a provider form that requires one
 * (Juming's `lxdh`): `ABUSE_REPORTER_PHONE` in international format, or
 * undefined while it is unset or not such a number.
 */
export function serviceContactPhone(environment: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
	const phone = environment.ABUSE_REPORTER_PHONE?.trim();
	return phone && INTERNATIONAL_PHONE.test(phone) ? phone : undefined;
}

function canonicalServiceDomain(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim().replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "");
	if (!trimmed || /[\u0000-\u001f\u007f\s/@:\\]/.test(trimmed) || isIP(trimmed)) return undefined;
	const ascii = domainToASCII(trimmed).toLowerCase();
	return ascii && ascii.includes(".") ? ascii : undefined;
}

function urlHost(value: string | undefined): string | undefined {
	if (!value || !URL.canParse(value)) return undefined;
	const parsed = new URL(value);
	if (parsed.protocol === "blob:") return urlHost(parsed.pathname);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	return parsed.hostname;
}

/**
 * Domains owned by this service: its canonical site, its mailbox domain, and
 * any deployment-configured `NEXT_PUBLIC_SITE_URL` or `REPLY_DOMAIN`. Neither
 * website visits nor abuse reports may ever target them or their subdomains.
 */
export function ownServiceDomains(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
	const candidates = [
		urlHost(serviceIdentity.url),
		serviceIdentity.mailbox.slice(serviceIdentity.mailbox.lastIndexOf("@") + 1),
		urlHost(env.NEXT_PUBLIC_SITE_URL),
		env.REPLY_DOMAIN,
	];
	return [...new Set(candidates.map(canonicalServiceDomain).filter((domain): domain is string => Boolean(domain)))];
}

/** Whether `host` is one of this service's own domains or a subdomain of one. */
export function isOwnServiceHost(host: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	const normalized = canonicalServiceDomain(host);
	if (!normalized) return false;
	return ownServiceDomains(env).some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
}

/** Whether `value` is an http(s) or `blob:` URL pointing at this service's own domain or a subdomain. */
export function isOwnServiceUrl(value: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	const host = urlHost(value.trim());
	return host ? isOwnServiceHost(host, env) : false;
}

/** CDP `Network.setBlockedURLs` wildcard patterns covering every own-service domain, subdomain, and port. */
export function ownServiceBlockedUrlPatterns(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
	return ownServiceDomains(env).flatMap((domain) => [
		`*://${domain}/*`,
		`*://${domain}:*/*`,
		`*://*.${domain}/*`,
		`*://*.${domain}:*/*`,
	]);
}

/**
 * The User-Agent of a desktop browser, for requests a provider's own web page
 * normally makes (its form, portal or console endpoints, a link it mails):
 * those sit behind gateways and WAFs that deny non-browser clients. AWS's
 * abuse form denies `Bun/…`, `curl`, bare `Mozilla/5.0` and `HeadlessChrome`
 * with 403 (probed 2026-11-22), so it must stay a full, non-headless desktop
 * Chrome UA.
 */
export const browserUserAgent =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

/**
 * The honest User-Agent for APIs meant for programs (a provider's keyed or
 * public API, RDAP, RIPEstat, urlscan, …): it names the service and where to
 * reach its operator, instead of the runtime's anonymous `Bun/…`.
 */
export const serviceUserAgent = `${serviceIdentity.name.replace(/\s+/g, "")}/1 (+${serviceIdentity.url})`;

/** Discord's HTTP API requires `DiscordBot ($url, $versionNumber)`, optionally followed by more; requests without a valid UA may be blocked. */
export const discordUserAgent = `DiscordBot (${serviceIdentity.url}, 1) ${serviceUserAgent}`;

/**
 * The headers of a page request from that desktop browser, for plain HTTP
 * visits to a reported site: a kit answers a client without them with a
 * decoy or nothing.
 */
export const browserRequestHeaders: Readonly<Record<string, string>> = {
	"user-agent": browserUserAgent,
	accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
	"accept-language": "en-US,en;q=0.9",
};
