import { websiteSite } from "../../website/info/site";
import type { ResolvedAbuseTarget, ResolverTarget } from "./types";
import { contactRoute } from "./routes";

const TELEGRAM_BOT = /^telegram-bot:(\d{1,20})$/;
const DISCORD_WEBHOOK = /^discord-webhook:(\d{1,20})$/;
const X_ACCOUNT = /^x-account:[a-z0-9_]{1,15}$/;
const BANXA_MERCHANT = /^banxa-merchant:([A-Za-z0-9._-]{2,80})$/;
const ONRAMPER_MERCHANT = /^onramper-merchant:([A-Za-z0-9._-]{2,80})$/;
const SHORT_LINK = /^short-link:([a-z0-9.-]+)\/([^\s/]+)$/;

type ShortLinkService = { email: string; providerName: string; service: string };

/**
 * Shared path-tenant URL shorteners with verified abuse mailboxes. Links on
 * these hosts are reported as `service_account` targets (`short-link:<host>/<code>`)
 * so they go only to the shortener's own abuse desk, never its registrar or CDN.
 */
const SHORT_LINK_SERVICES: Record<string, ShortLinkService> = {
	"tinyurl.com": { email: "abuse@tinyurl.com", providerName: "TinyURL Abuse", service: "tinyurl" },
	"rebrand.ly": { email: "abuse@rebrandly.com", providerName: "Rebrandly Abuse", service: "rebrandly" },
	"rb.gy": { email: "abuse@rebrandly.com", providerName: "Rebrandly Abuse", service: "rebrandly" },
	"is.gd": { email: "abuse@is.gd", providerName: "is.gd Abuse", service: "isgd" },
	"v.gd": { email: "abuse@is.gd", providerName: "is.gd Abuse", service: "isgd" },
	"t.ly": { email: "support@t.ly", providerName: "T.LY Support", service: "tly" },
	"qrco.de": { email: "support@qr-code-generator.com", providerName: "QR Code Generator Support", service: "qrcodegenerator" },
};

export function shortLinkServiceForHost(hostname: string): ShortLinkService | undefined {
	const host = hostname.toLowerCase();
	return Object.hasOwn(SHORT_LINK_SERVICES, host) ? SHORT_LINK_SERVICES[host] : undefined;
}

/** The `service_account` target for a link on a supported shared shortener, or undefined if none applies. */
export function shortLinkServiceAccount(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase();
		if (!shortLinkServiceForHost(host)) return undefined;
		const site = websiteSite(parsed);
		if (site === host || !site.startsWith(`${host}/`)) return undefined;
		return `short-link:${site}`;
	} catch {
		return undefined;
	}
}

/** Route shared-service identities to the service, never to its registrar or hosting network. */
export function resolveServiceAccountTarget(target: ResolverTarget): ResolvedAbuseTarget {
	const snapshot = {
		target: target.normalizedTarget,
		targetType: target.targetType,
		observedUrls: target.observedUrls,
	};
	if (TELEGRAM_BOT.test(target.normalizedTarget)) {
		return {
			status: "resolved",
			resolverSnapshot: snapshot,
			routes: [contactRoute({
				email: "abuse@telegram.org",
				providerName: "Telegram Abuse",
				provenance: { source: "service_account_registry", service: "telegram", accountType: "bot" },
				snapshot,
			})],
		};
	}
	// Discord reviews no abuse mail ("We're unable to review email submissions
	// to abuse@discord.com"). Its routes are the supplemental providers that
	// match the webhook URL: `discord_webhook` deletes the webhook and
	// `discord_dsa` files a DSA notice about its server; this placeholder only
	// stands in until they replace it.
	if (DISCORD_WEBHOOK.test(target.normalizedTarget)) {
		return {
			status: "no_route",
			disposition: "discord_webhook_handled_by_its_providers",
			resolverSnapshot: snapshot,
			routes: [{
				routeKey: `manual:${target.normalizedTarget}`,
				providerRegistryKey: "manual_unroutable",
				providerDisplayName: "Discord",
				routeType: "manual_unroutable",
				resolverProvenance: { source: "service_account_registry", service: "discord", reason: "discord_reviews_no_abuse_mail" },
				resolutionSnapshot: snapshot,
				status: "no_route",
			}],
		};
	}
	// X takes no abuse mail about an account's posts; its route is the
	// supplemental `x_dsa` provider, which files a DSA notice through X's form.
	if (X_ACCOUNT.test(target.normalizedTarget)) {
		return {
			status: "no_route",
			disposition: "x_account_handled_by_its_provider",
			resolverSnapshot: snapshot,
			routes: [{
				routeKey: `manual:${target.normalizedTarget}`,
				providerRegistryKey: "manual_unroutable",
				providerDisplayName: "X",
				routeType: "manual_unroutable",
				resolverProvenance: { source: "service_account_registry", service: "x", reason: "x_reports_through_its_dsa_form" },
				resolutionSnapshot: snapshot,
				status: "no_route",
			}],
		};
	}
	if (BANXA_MERCHANT.test(target.normalizedTarget)) {
		return {
			status: "resolved",
			resolverSnapshot: snapshot,
			routes: [contactRoute({
				email: "fraud@banxa.com",
				providerName: "Banxa Compliance",
				provenance: { source: "service_account_registry", service: "banxa", accountType: "merchant" },
				snapshot,
			})],
		};
	}
	if (ONRAMPER_MERCHANT.test(target.normalizedTarget)) {
		return {
			status: "resolved",
			resolverSnapshot: snapshot,
			routes: [contactRoute({
				email: "support@onramper.com",
				providerName: "Onramper Compliance",
				provenance: { source: "service_account_registry", service: "onramper", accountType: "merchant" },
				snapshot,
			})],
		};
	}
	const shortLinkMatch = SHORT_LINK.exec(target.normalizedTarget);
	if (shortLinkMatch) {
		const shortenerHost = shortLinkMatch[1]!;
		const service = shortLinkServiceForHost(shortenerHost);
		if (service) {
			return {
				status: "resolved",
				resolverSnapshot: snapshot,
				routes: [contactRoute({
					email: service.email,
					providerName: service.providerName,
					provenance: { source: "service_account_registry", service: service.service, accountType: "short_link", shortenerHost },
					snapshot,
				})],
			};
		}
	}
	return {
		status: "no_route",
		disposition: "unknown_service_account",
		resolverSnapshot: snapshot,
		routes: [{
			routeKey: `manual:${target.normalizedTarget}`,
			providerRegistryKey: "manual_unroutable",
			providerDisplayName: "No verified service abuse route",
			routeType: "manual_unroutable",
			resolverProvenance: { reason: "unknown_service_account" },
			resolutionSnapshot: snapshot,
			status: "no_route",
		}],
	};
}
