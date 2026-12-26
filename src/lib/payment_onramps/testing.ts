import type { PaymentOnrampDrop } from "./types";

/** One observed merchant shared by the payment report and its provider fixtures. */
export function banxaDrop(observedAt: Date): PaymentOnrampDrop {
	return {
		provider: "banxa",
		key: "banxa:or2",
		targetId: "or2",
		merchantId: "or2",
		endpointUrl: "https://or2.banxa.com/verification?coinType=BTC",
		hostname: "or2.banxa.com",
		walletAddresses: ["bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"],
		cryptoAsset: "BTC",
		observedAt: observedAt.toISOString(),
	};
}
