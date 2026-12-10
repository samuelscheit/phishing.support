import type { ResolvedRouteInput } from "../route_contracts";
import type { AbuseTargetType } from "../schema";
import type { IanaRegistrarLookup } from "../../network/iana_registrars";
import type { RdapLocator } from "../../network/rdap_bootstrap";

import type { JsonRecord } from "../../util/values";
import { type FetchLike } from "../../http/fetch";

export type { JsonRecord };

export type ResolverDependencies = {
	/** Injectable for deterministic resolver tests. Production uses global fetch. */
	fetch?: FetchLike;
	/** Bounds each HTTP response, including body reads. Production defaults to 12 seconds. */
	httpTimeoutMs?: number;
	/** Number of bounded RDAP/RIPE HTTP attempts. Defaults to two. */
	httpRetryAttempts?: number;
	/** Bounds each authoritative port-43 WHOIS attempt. Production defaults to 12 seconds. */
	port43TimeoutMs?: number;
	/** Number of bounded authoritative port-43 WHOIS attempts. Production defaults to two. */
	port43Attempts?: number;
	/** Injectable because authoritative port-43 services cannot be used in unit tests. */
	port43Query?: (server: string, query: string) => Promise<string>;
	/** Injectable SSRF guard for deterministic tests. Production resolves every host. */
	assertPublicHost?: (hostname: string) => Promise<void>;
	/** Injectable A/AAAA lookup used to discover hosting-network abuse routes for a domain. */
	resolveDomainAddresses?: (domain: string) => Promise<string[]>;
	/** Finds the authoritative RDAP server. Production reads IANA's bootstrap registries. */
	rdapLocator?: RdapLocator;
	/** Matches a WHOIS registrar name or ID against IANA's accredited registrar registry. */
	lookupIanaRegistrar?: IanaRegistrarLookup;
	/**
	 * Looks up previously RDAP-verified abuse mailboxes for an IANA registrar ID
	 * (e.g. when a ccTLD WHOIS names an ICANN-accredited registrar whose own RDAP
	 * does not serve that ccTLD).
	 */
	lookupVerifiedRegistrarMailboxes?: (registrarId: number) => Promise<string[]>;
};

export type ResolverTarget = {
	normalizedTarget: string;
	targetType: AbuseTargetType;
	observedUrls: string[];
	/** Report allegation category, so supplemental feeds skip categories they have no threat code for. */
	allegationCategory?: string;
};

export type ResolvedAbuseTarget = {
	status: "resolved" | "no_route" | "failed";
	disposition?: string;
	resolverSnapshot: JsonRecord;
	routes: ResolvedRouteInput[];
	/**
	 * Lookups that failed rather than finding nothing (an HTTP 429, a timeout,
	 * a server error). A route they would have found may be missing, so the
	 * resolution is worth repeating.
	 */
	lookupFailures?: string[];
};

/**
 * Where a deceptive funnel's recipient was found (abuse/funnel/recipients.ts):
 * the business's security.txt, its own web pages, the holder contacts of its
 * domain registration, or the vendor of the tracking platform it runs.
 */
export type FunnelContactSource = "funnel_security_txt" | "funnel_website" | "funnel_holder_rdap" | "funnel_holder_whois" | "funnel_platform_vendor";

export type AbuseMailbox = {
	email: string;
	source:
		| "registrar_rdap" | "domain_rdap" | "domain_whois" | "cctld_registry" | "ip_rdap" | "ip_whois" | "parent_ip_rdap" | "asn_rdap" | "upstream_asn_rdap"
		| FunnelContactSource;
	/** The page or record that publishes the mailbox, when it is not the resolver's own lookup. */
	foundAt?: string;
	entityHandle?: string;
	entityName?: string;
	roles?: string[];
	/** The organization that publishes the mailbox, when its record names one (an ASN's holder). */
	organization?: string;
	/** For an upstream's mailbox: whose traffic it carries. */
	transit?: TransitRelation;
};

/** An upstream reached because its customer network's own abuse contacts failed. */
type TransitRelation = {
	upstreamAsn: number;
	customerAsn: number;
	customerOrganization?: string;
	/** The announced prefix that holds the reported address. */
	customerPrefix?: string;
};
