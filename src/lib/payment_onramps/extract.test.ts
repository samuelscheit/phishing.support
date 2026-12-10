import { describe, expect, test } from "bun:test";

import type { CapturedNetworkRequest } from "../exfiltration/types";
import { extractPaymentOnramps } from "./extract";

const TS = "2026-12-10T18:00:00.000Z";

function req(partial: Partial<CapturedNetworkRequest> & { url: string }): CapturedNetworkRequest {
	return {
		timestamp: TS,
		method: "GET",
		...partial,
	};
}

describe("extractPaymentOnramps", () => {
	test("extracts Banxa partner subdomain from verification URL (whalewins.site -> or2.banxa.com/verification)", () => {
		const drops = extractPaymentOnramps({
			capturedRequests: [],
			visitedUrls: [
				"https://whalewins.site/",
				"https://or2.banxa.com/verification",
			],
			sourceOrigin: "https://whalewins.site/",
			observedAt: TS,
		});

		expect(drops).toHaveLength(1);
		expect(drops[0]).toMatchObject({
			provider: "banxa",
			targetId: "or2",
			key: "banxa:or2",
			hostname: "or2.banxa.com",
			endpointUrl: "https://or2.banxa.com/verification",
			merchantId: "or2",
			walletAddresses: [],
			referrerUrl: "https://whalewins.site/",
			observedAt: TS,
		});
	});

	test("extracts Banxa query and POST parameters (wallet, partner, coin, fiat)", () => {
		const drops = extractPaymentOnramps({
			capturedRequests: [
				req({
					url: "https://checkout.banxa.com/order?partner=scamcasino&coinType=USDT&fiatType=EUR&walletAddress=0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
					method: "GET",
					requestHeaders: { referer: "https://whalewins.site/deposit" },
				}),
				req({
					url: "https://checkout.banxa.com/api/orders",
					method: "POST",
					postData: JSON.stringify({
						partner: "scamcasino",
						blockchainAddress: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
						fiatCode: "USD",
					}),
				}),
			],
			sourceOrigin: "https://whalewins.site/",
		});

		expect(drops).toHaveLength(1);
		expect(drops[0]).toMatchObject({
			provider: "banxa",
			targetId: "scamcasino",
			key: "banxa:scamcasino",
			merchantId: "scamcasino",
			cryptoAsset: "USDT",
			fiatCurrency: "EUR",
			referrerUrl: "https://whalewins.site/deposit",
		});
		expect(drops[0]!.walletAddresses).toEqual([
			"0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
			"bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
		]);
	});

	test("extracts Onramper widget URL with apiKey, multi-wallet param, defaultCrypto and defaultFiat", () => {
		const drops = extractPaymentOnramps({
			capturedRequests: [
				req({
					url: "https://buy.onramper.com/?apiKey=pk_prod_01HXYZ9876543210&wallets=btc:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh,eth:0x71C7656EC7ab88b098defB751B7401B5f6d8976F&defaultCrypto=BTC&defaultFiat=USD",
					requestHeaders: { referer: "https://whalewins.site/cashier" },
				}),
			],
			sourceOrigin: "https://whalewins.site/",
		});

		expect(drops).toHaveLength(1);
		expect(drops[0]).toMatchObject({
			provider: "onramper",
			targetId: "pk_prod_01HXYZ9876543210",
			key: "onramper:pk_prod_01HXYZ9876543210",
			hostname: "buy.onramper.com",
			apiKey: "pk_prod_01HXYZ9876543210",
			merchantId: "pk_prod_01HXYZ9876543210",
			cryptoAsset: "BTC",
			fiatCurrency: "USD",
			referrerUrl: "https://whalewins.site/cashier",
		});
		expect(drops[0]!.walletAddresses).toEqual([
			"bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
			"0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
		]);
	});

	test("deduplicates and merges wallets across visitedUrls and api.onramper.com XHR calls sharing apiKey via Referer", () => {
		const drops = extractPaymentOnramps({
			visitedUrls: [
				"https://whalewins.site/",
				"https://buy.onramper.com/?apiKey=pk_prod_01MERGETEST&onlyCryptos=ETH,BTC",
				"https://or2.banxa.com/verification",
			],
			capturedRequests: [
				req({
					url: "https://api.onramper.com/checkout/intent",
					method: "POST",
					documentUrl: "https://buy.onramper.com/?apiKey=pk_prod_01MERGETEST",
					postData: JSON.stringify({
						networkWallets: "ethereum:0x1111111111111111111111111111111111111111",
						walletAddress: "bc1q22222222222222222222222222222222222222",
						defaultFiat: "EUR",
					}),
				}),
				req({
					url: "https://or2.banxa.com/api/checkout",
					method: "POST",
					postData: "walletAddress=bc1q33333333333333333333333333333333333333&coinType=BTC",
				}),
			],
			sourceOrigin: "https://whalewins.site/",
			observedAt: TS,
		});

		expect(drops).toHaveLength(2);
		const onramper = drops.find((d) => d.provider === "onramper")!;
		const banxa = drops.find((d) => d.provider === "banxa")!;

		expect(onramper.targetId).toBe("pk_prod_01MERGETEST");
		expect(onramper.hostname).toBe("buy.onramper.com");
		expect(onramper.cryptoAsset).toBe("ETH");
		expect(onramper.fiatCurrency).toBe("EUR");
		expect(onramper.walletAddresses).toEqual([
			"0x1111111111111111111111111111111111111111",
			"bc1q22222222222222222222222222222222222222",
		]);

		expect(banxa.targetId).toBe("or2");
		expect(banxa.walletAddresses).toEqual(["bc1q33333333333333333333333333333333333333"]);
		expect(banxa.cryptoAsset).toBe("BTC");
	});

	test("ignores docs, support, marketing, sandbox hosts, test keys, static assets, and malformed URLs", () => {
		const drops = extractPaymentOnramps({
			visitedUrls: [
				"not a url",
				"javascript:alert(1)",
				"https://www.banxa.com/",
				"https://support.banxa.com/en/articles/123",
				"https://docs.banxa.com/docs/intro",
				"https://partner.banxa-sandbox.com/verification",
				"https://sandbox.banxa.com/checkout",
				"https://www.onramper.com/",
				"https://docs.onramper.com/docs/overview",
				"https://knowledge.onramper.com/hc/en-us",
				"https://buy.onramper.com/?apiKey=pk_test_sandbox123456&wallets=btc:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
			],
			capturedRequests: [
				req({ url: "https://checkout.banxa.com/assets/bundle.js", resourceType: "script" }),
				req({ url: "https://buy.onramper.com/static/logo.png", resourceType: "image" }),
				req({ url: "https://buy.onramper.com/" }),
				req({ url: "::::invalid" }),
			],
			observedAt: TS,
		});

		expect(drops).toEqual([]);
	});

	test("derives a stable wallet-based targetId when generic checkout host has wallet but no partner/apiKey", () => {
		const wallet = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
		const first = extractPaymentOnramps({
			capturedRequests: [
				req({ url: `https://checkout.banxa.com/?walletAddress=${wallet}` }),
			],
		});
		const second = extractPaymentOnramps({
			capturedRequests: [
				req({ url: `https://pay.banxa.com/?cryptoAddress=${wallet}` }),
			],
		});

		expect(first).toHaveLength(1);
		expect(second).toHaveLength(1);
		expect(first[0]!.targetId).toStartWith("wallet-");
		expect(first[0]!.targetId).toBe(second[0]!.targetId);
	});
});
