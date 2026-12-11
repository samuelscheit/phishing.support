import { describe, expect, test } from "bun:test";

import { resolveAbuseTarget } from "./index";
import { resolveServiceAccountTarget, shortLinkServiceAccount } from "./service_account";

describe("service account abuse routing", () => {
	test("routes Telegram bots only to Telegram's abuse mailbox", () => {
		const result = resolveServiceAccountTarget({
			normalizedTarget: "telegram-bot:123456789",
			targetType: "service_account",
			observedUrls: ["https://api.telegram.org/botTOKEN/sendMessage"],
		});
		expect(result.status).toBe("resolved");
		expect(result.routes).toHaveLength(1);
		expect(result.routes[0]).toMatchObject({
			routeType: "email",
			verifiedEmail: "abuse@telegram.org",
			providerDisplayName: "Telegram Abuse",
		});
	});

	test("never mails Discord, which reviews no abuse mail; its providers route a webhook", () => {
		const result = resolveServiceAccountTarget({
			normalizedTarget: "discord-webhook:987654321",
			targetType: "service_account",
			observedUrls: ["https://discord.com/api/webhooks/987654321/token"],
		});
		expect(result.routes).toEqual([expect.objectContaining({ routeType: "manual_unroutable" })]);
		expect(result.routes.some((route) => route.verifiedEmail)).toBe(false);
	});

	test("routes Banxa merchants to Banxa's native portal with fraud@banxa.com fallback", () => {
		const result = resolveServiceAccountTarget({
			normalizedTarget: "banxa-merchant:or2",
			targetType: "service_account",
			observedUrls: ["https://or2.banxa.com/verification"],
		});
		expect(result.status).toBe("resolved");
		expect(result.routes).toHaveLength(1);
		expect(result.routes[0]).toMatchObject({
			routeType: "provider_submission",
			providerRegistryKey: "banxa",
			verifiedEmail: "fraud@banxa.com",
			providerDisplayName: "Banxa Fraud & Scam Portal",
			resolverProvenance: {
				source: "service_account_registry",
				service: "banxa",
				accountType: "merchant",
				match: "exact_provider_abuse_mailbox",
				providerRegistryKey: "banxa",
			},
		});
	});

	test("routes Onramper merchants to support@onramper.com", () => {
		const result = resolveServiceAccountTarget({
			normalizedTarget: "onramper-merchant:pk_prod_01HXYZ9876543210",
			targetType: "service_account",
			observedUrls: ["https://buy.onramper.com/?apiKey=pk_prod_01HXYZ9876543210"],
		});
		expect(result.status).toBe("resolved");
		expect(result.routes).toHaveLength(1);
		expect(result.routes[0]).toMatchObject({
			routeType: "email",
			verifiedEmail: "support@onramper.com",
			providerDisplayName: "Onramper Compliance",
			resolverProvenance: {
				source: "service_account_registry",
				service: "onramper",
				accountType: "merchant",
			},
		});
	});

	test("rejects malformed payment onramp merchant identifiers as unknown_service_account", () => {
		for (const target of ["banxa-merchant:a", "banxa-merchant:bad/id", "onramper-merchant:"]) {
			const result = resolveServiceAccountTarget({
				normalizedTarget: target,
				targetType: "service_account",
				observedUrls: [],
			});
			expect(result.status).toBe("no_route");
			expect(result.disposition).toBe("unknown_service_account");
		}
	});

	test("routes supported shared short-link services directly to their own abuse mailboxes", () => {
		expect(shortLinkServiceAccount("https://tinyurl.com/abc123/extra")).toBe("short-link:tinyurl.com/abc123");
		expect(shortLinkServiceAccount("https://tinyurl.com/")).toBeUndefined();
		expect(shortLinkServiceAccount("https://bit.ly/3kitXyz")).toBeUndefined();

		const cases = [
			["short-link:tinyurl.com/abc123", "abuse@tinyurl.com", "TinyURL Abuse"],
			["short-link:rebrand.ly/xyz", "abuse@rebrandly.com", "Rebrandly Abuse"],
			["short-link:rb.gy/xyz", "abuse@rebrandly.com", "Rebrandly Abuse"],
			["short-link:is.gd/abc", "abuse@is.gd", "is.gd Abuse"],
			["short-link:v.gd/abc", "abuse@is.gd", "is.gd Abuse"],
			["short-link:t.ly/abc", "support@t.ly", "T.LY Support"],
			["short-link:qrco.de/abc", "support@qr-code-generator.com", "QR Code Generator Support"],
		] as const;

		for (const [normalizedTarget, verifiedEmail, providerDisplayName] of cases) {
			const result = resolveServiceAccountTarget({
				normalizedTarget,
				targetType: "service_account",
				observedUrls: [`https://${normalizedTarget.slice("short-link:".length)}`],
			});
			expect(result.status, normalizedTarget).toBe("resolved");
			expect(result.routes[0], normalizedTarget).toMatchObject({
				routeType: "email",
				verifiedEmail,
				providerDisplayName,
				resolverProvenance: { source: "service_account_registry", accountType: "short_link" },
			});
		}

		const unsupported = resolveServiceAccountTarget({
			normalizedTarget: "short-link:bit.ly/3kitXyz",
			targetType: "service_account",
			observedUrls: ["https://bit.ly/3kitXyz"],
		});
		expect(unsupported.status).toBe("no_route");
		expect(unsupported.disposition).toBe("unknown_service_account");
	});

	test("adds Netcraft supplemental route for short-link service accounts, never for Telegram bots", async () => {
		const shortLink = await resolveAbuseTarget({
			normalizedTarget: "short-link:tinyurl.com/abc123",
			targetType: "service_account",
			observedUrls: ["https://tinyurl.com/abc123"],
		});
		expect(shortLink.status).toBe("resolved");
		expect(shortLink.routes.map((route) => route.providerRegistryKey)).toEqual(["email:tinyurl.com", "netcraft"]);

		const telegram = await resolveAbuseTarget({
			normalizedTarget: "telegram-bot:123456789",
			targetType: "service_account",
			observedUrls: ["https://api.telegram.org/botTOKEN/sendMessage"],
		});
		expect(telegram.routes.map((route) => route.providerRegistryKey)).toEqual(["email:telegram.org"]);
	});
});
