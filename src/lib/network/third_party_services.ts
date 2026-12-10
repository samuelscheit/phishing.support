import { getDomain } from "tldts";

import { canonicalHost } from "./url";

export type ThirdPartyServiceKind = "analytics" | "payment" | "telemetry" | "captcha";

export type ThirdPartyService = {
	name: string;
	kind: ThirdPartyServiceKind;
};

const service = (name: string, kind: ThirdPartyServiceKind): ThirdPartyService => ({ name, kind });

/**
 * Shared multi-tenant third-party services that websites routinely transmit
 * visitor form or checkout data to:
 * - `analytics`: customer-data platforms, product/web analytics, session
 *   replay, attribution (SpinPanda Casino's own mirror identified sign-ups to
 *   Customer.io's CDP, which was reported to Google Cloud as a phishing data
 *   drop, case 387671090689743857);
 * - `payment`: payment processors, embedded checkout SDKs and 3-D Secure
 *   gateways (BlueHammer Drive's Stripe Elements checkout sent synthetic card
 *   BIN metadata and payment-intent confirmations to `api.stripe.com` and
 *   `r.stripe.com`, both reported to Safenames, AWS, Netcraft and Spamhaus as
 *   phishing data drops, case 388188036476702722);
 * - `telemetry`: error tracking and real-user monitoring;
 * - `captcha`: bot-protection and challenge providers.
 *
 * Their collectors and APIs are shared across every customer: reporting their
 * domain to a registrar, cloud host, Netcraft, or Spamhaus takes down no
 * single customer's account, and a brand's own site using them hands nothing
 * to a stranger. Products kits abuse directly as exfiltration drops (form
 * backends, request bins, chat webhooks, user-owned databases) are NOT listed
 * here. Keyed by registrable domain (ICANN section).
 */
const THIRD_PARTY_SERVICES: Readonly<Record<string, ThirdPartyService>> = {
	// Customer-data platforms.
	"customer.io": service("Customer.io", "analytics"),
	"segment.io": service("Segment", "analytics"),
	"segment.com": service("Segment", "analytics"),
	"rudderstack.com": service("RudderStack", "analytics"),
	"rudderlabs.com": service("RudderStack", "analytics"),
	// Product and web analytics, session replay, experiments, marketing telemetry.
	"mixpanel.com": service("Mixpanel", "analytics"),
	"amplitude.com": service("Amplitude", "analytics"),
	"heapanalytics.com": service("Heap", "analytics"),
	"posthog.com": service("PostHog", "analytics"),
	"google-analytics.com": service("Google Analytics", "analytics"),
	"googletagmanager.com": service("Google Tag Manager", "analytics"),
	"doubleclick.net": service("Google Marketing Platform", "analytics"),
	"clarity.ms": service("Microsoft Clarity", "analytics"),
	"hotjar.com": service("Hotjar", "analytics"),
	"hotjar.io": service("Hotjar", "analytics"),
	"fullstory.com": service("FullStory", "analytics"),
	"logrocket.io": service("LogRocket", "analytics"),
	"lr-ingest.io": service("LogRocket", "analytics"),
	"mouseflow.com": service("Mouseflow", "analytics"),
	"smartlook.com": service("Smartlook", "analytics"),
	"optimizely.com": service("Optimizely", "analytics"),
	"visualwebsiteoptimizer.com": service("VWO", "analytics"),
	"plausible.io": service("Plausible", "analytics"),
	"pendo.io": service("Pendo", "analytics"),
	"braze.com": service("Braze", "analytics"),
	"klaviyo.com": service("Klaviyo", "analytics"),
	// Mobile and marketing attribution.
	"appsflyer.com": service("AppsFlyer", "analytics"),
	"adjust.com": service("Adjust", "analytics"),
	"branch.io": service("Branch", "analytics"),
	// Payment processors, checkout SDKs, and 3-D Secure gateways.
	"stripe.com": service("Stripe", "payment"),
	"stripe.network": service("Stripe", "payment"),
	"paypal.com": service("PayPal", "payment"),
	"paypalobjects.com": service("PayPal", "payment"),
	"braintreegateway.com": service("Braintree", "payment"),
	"braintree-api.com": service("Braintree", "payment"),
	"adyen.com": service("Adyen", "payment"),
	"adyenpayments.com": service("Adyen", "payment"),
	"checkout.com": service("Checkout.com", "payment"),
	"squareup.com": service("Square", "payment"),
	"squareupsandbox.com": service("Square", "payment"),
	"paddle.com": service("Paddle", "payment"),
	"klarna.com": service("Klarna", "payment"),
	"klarnacdn.net": service("Klarna", "payment"),
	"mollie.com": service("Mollie", "payment"),
	"worldpay.com": service("Worldpay", "payment"),
	"authorize.net": service("Authorize.Net", "payment"),
	"razorpay.com": service("Razorpay", "payment"),
	"cybersource.com": service("CyberSource", "payment"),
	"cardinalcommerce.com": service("CardinalCommerce", "payment"),
	"chargebee.com": service("Chargebee", "payment"),
	"recurly.com": service("Recurly", "payment"),
	"fastspring.com": service("FastSpring", "payment"),
	"lemonsqueezy.com": service("Lemon Squeezy", "payment"),
	"2checkout.com": service("2Checkout", "payment"),
	"payu.com": service("PayU", "payment"),
	"mercadopago.com": service("Mercado Pago", "payment"),
	"shop.app": service("Shop Pay", "payment"),
	"shopify.com": service("Shopify", "payment"),
	"ebanx.com": service("EBANX", "payment"),
	"dlocal.com": service("dLocal", "payment"),
	"bluesnap.com": service("BlueSnap", "payment"),
	"paystack.com": service("Paystack", "payment"),
	"flutterwave.com": service("Flutterwave", "payment"),
	"sumup.com": service("SumUp", "payment"),
	"revolut.com": service("Revolut", "payment"),
	"payoneer.com": service("Payoneer", "payment"),
	"nmi.com": service("NMI", "payment"),
	"primer.io": service("Primer", "payment"),
	"spreedly.com": service("Spreedly", "payment"),
	"solidgate.com": service("Solidgate", "payment"),
	"banxa.com": service("Banxa", "payment"),
	"onramper.com": service("Onramper", "payment"),
	// Error tracking and real-user monitoring.
	"sentry.io": service("Sentry", "telemetry"),
	"datadoghq.com": service("Datadog", "telemetry"),
	"datadoghq.eu": service("Datadog", "telemetry"),
	"nr-data.net": service("New Relic", "telemetry"),
	"newrelic.com": service("New Relic", "telemetry"),
	"bugsnag.com": service("Bugsnag", "telemetry"),
	"rollbar.com": service("Rollbar", "telemetry"),
	"cloudflareinsights.com": service("Cloudflare Web Analytics", "telemetry"),
	// Bot protection and CAPTCHA providers.
	"recaptcha.net": service("reCAPTCHA", "captcha"),
	"hcaptcha.com": service("hCaptcha", "captcha"),
	"arkoselabs.com": service("Arkose Labs", "captcha"),
	"funcaptcha.com": service("Arkose Labs", "captcha"),
	"geetest.com": service("GeeTest", "captcha"),
	"datadome.co": service("DataDome", "captcha"),
};

/** The registrable domains of every curated third-party service, for lists of hosts whose files or requests prove nothing about a site. */
export const THIRD_PARTY_SERVICE_DOMAINS: readonly string[] = Object.keys(THIRD_PARTY_SERVICES);

/** The shared third-party service a host belongs to; undefined for any other host. */
export function thirdPartyServiceOf(hostname: string): ThirdPartyService | undefined {
	const domain = getDomain(canonicalHost(hostname));
	return domain ? THIRD_PARTY_SERVICES[domain] : undefined;
}

const SERVICE_KIND_PHRASE: Readonly<Record<ThirdPartyServiceKind, string>> = {
	analytics: "an analytics service",
	payment: "a payment processor",
	telemetry: "a telemetry service",
	captcha: "a bot-protection service",
};

/** Plain-language description of a third-party service for skip events and report descriptions. */
export function thirdPartyServicePhrase(entry: ThirdPartyService): string {
	return `${SERVICE_KIND_PHRASE[entry.kind]} (${entry.name})`;
}
