import { describe, expect, test } from "bun:test";

import { resolveServiceAccountTarget } from "./service_account";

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
});
