import { getDomain } from "tldts";

import { canonicalHost } from "./url";

/**
 * Analytics and customer-data products that sites report their visitors to
 * as a matter of course: customer-data platforms, product and web
 * analytics, session replay, attribution. The collector a page talks to
 * (cdp-eu.customer.io, api.segment.io) is the vendor's, shared by every
 * customer; what arrives there lands in the analytics account of whoever
 * runs the page and goes nowhere else. Such a host is never a site
 * operator's server: its registrar and its hosting (Customer.io's on Google
 * Cloud) take down nothing, and the brand's own page using it hands nothing
 * to a stranger. Products that deliver what they receive onwards (form
 * backends, marketing automation such as HubSpot forms, chat, webhooks) are
 * not listed: a kit uses them as its drop. By registrable domain (ICANN
 * section), with the product as visitors know it. SpinPanda Casino's own
 * mirror identified sign-ups to Customer.io's CDP, which was reported to
 * Google Cloud as a phishing data drop (case 387671090689743857).
 */
const DATA_SERVICES: Readonly<Record<string, string>> = {
	// Customer-data platforms.
	"customer.io": "Customer.io",
	"segment.io": "Segment",
	"segment.com": "Segment",
	"rudderstack.com": "RudderStack",
	"rudderlabs.com": "RudderStack",
	// Product and web analytics, session replay, experiments.
	"mixpanel.com": "Mixpanel",
	"amplitude.com": "Amplitude",
	"heapanalytics.com": "Heap",
	"posthog.com": "PostHog",
	"google-analytics.com": "Google Analytics",
	"googletagmanager.com": "Google Tag Manager",
	"doubleclick.net": "Google Marketing Platform",
	"clarity.ms": "Microsoft Clarity",
	"hotjar.com": "Hotjar",
	"hotjar.io": "Hotjar",
	"fullstory.com": "FullStory",
	"logrocket.io": "LogRocket",
	"lr-ingest.io": "LogRocket",
	"mouseflow.com": "Mouseflow",
	"smartlook.com": "Smartlook",
	"optimizely.com": "Optimizely",
	"visualwebsiteoptimizer.com": "VWO",
	// Mobile and marketing attribution.
	"appsflyer.com": "AppsFlyer",
	"adjust.com": "Adjust",
	"branch.io": "Branch",
};

/** The registrable domains of every data service, for lists of hosts whose files or requests prove nothing about a site. */
export const DATA_SERVICE_DOMAINS: readonly string[] = Object.keys(DATA_SERVICES);

/** The data service a host is a collector of, by its product name; undefined for any other host. */
export function dataServiceOf(hostname: string): string | undefined {
	const domain = getDomain(canonicalHost(hostname));
	return domain ? DATA_SERVICES[domain] : undefined;
}
