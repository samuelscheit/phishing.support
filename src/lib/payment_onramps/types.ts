export type PaymentOnrampProviderKey = "banxa" | "onramper";

export type PaymentOnrampProviderMeta = {
	key: PaymentOnrampProviderKey;
	displayName: string;
	targetPrefix: `${PaymentOnrampProviderKey}-merchant`;
	complianceEmail: string;
};

export const PAYMENT_ONRAMP_PROVIDERS: Readonly<Record<PaymentOnrampProviderKey, PaymentOnrampProviderMeta>> = {
	banxa: {
		key: "banxa",
		displayName: "Banxa",
		targetPrefix: "banxa-merchant",
		complianceEmail: "fraud@banxa.com",
	},
	onramper: {
		key: "onramper",
		displayName: "Onramper",
		targetPrefix: "onramper-merchant",
		complianceEmail: "support@onramper.com",
	},
};

export type PaymentOnrampDrop = {
	provider: PaymentOnrampProviderKey;
	/** Stable deduplication key: `<provider>:<targetId>`. */
	key: string;
	/** URL-safe, stable merchant/partner identifier used as the suffix of `<provider>-merchant:<targetId>`. */
	targetId: string;
	endpointUrl: string;
	hostname: string;
	merchantId?: string;
	apiKey?: string;
	walletAddresses: string[];
	fiatCurrency?: string;
	cryptoAsset?: string;
	referrerUrl?: string;
	observedAt: string;
};
