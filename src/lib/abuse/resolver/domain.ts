import { getProviderSubmissionProviderForRegistrarId, providerRegistrarRoute } from "../providers";
import type { ResolvedRouteInput } from "../route_contracts";
import { isOnionHost } from "../security/security";
import { resolveCctldRegistryFallback } from "./cctld_registries";
import { finalizeDomainRouteResolution, resolveDomainInfrastructure, type DomainInfrastructureResolution } from "./domain_infrastructure";
import { safeJsonFetch } from "./http";
import {
	dedupeMailboxes,
	entityOrganization,
	extractPort43,
	extractRegistrarIdFromRdap,
	explicitAbuseMailboxes,
	firstEntityWithRole,
	registrarRdapUrl,
} from "./rdap";
import { normalizeMailbox } from "./records";
import { contactChainProvenance } from "./contact_chain";
import { contactRoute, unroutableRoute } from "./routes";
import { queryPort43, resolveTldWhoisServer } from "./port43";
import { parseExplicitWhoisAbuseMailboxes, parseWhoisNetworkMetadata, parseWhoisRegistrarId, parseWhoisRegistrarName } from "./whois";
import type { AbuseMailbox, JsonRecord, ResolvedAbuseTarget, ResolverDependencies, ResolverTarget } from "./types";
import { defaultIanaRegistrarLookup, type IanaRegistrar } from "../../network/iana_registrars";
import { defaultRdapLocator } from "../../network/rdap_bootstrap";
import { hostRegistration } from "../../network/registered_domain";
import { errorText } from "../../util/error_text";
import { sha256Hex } from "../../util/hash";

/**
 * What the domain's registration contributes: its part of the resolver
 * snapshot, and the registrar's route, built on the complete snapshot, or why
 * the registrar has none.
 */
type RegistrarResolution = {
	snapshot: JsonRecord;
	route: ((snapshot: JsonRecord) => ResolvedRouteInput) | { reason: string; status: "no_route" | "failed" };
	lookupFailures?: string[];
};

/** A domain is reported to its registrar and, independently, to every network hosting it. */
export async function resolveDomainTarget(target: ResolverTarget, dependencies: ResolverDependencies): Promise<ResolvedAbuseTarget> {
	if (isOnionHost(target.normalizedTarget)) {
		const snapshot: JsonRecord = { target: target.normalizedTarget, reason: "onion_hidden_service" };
		return {
			status: "no_route",
			disposition: "onion_hidden_service",
			resolverSnapshot: snapshot,
			routes: [unroutableRoute("onion_hidden_service", snapshot)],
		};
	}
	// Hosting stays reportable when the registry is unavailable, so both run at once.
	const infrastructurePromise = resolveDomainInfrastructure(target, dependencies).catch((error): DomainInfrastructureResolution => ({
		routes: [],
		snapshot: { error: errorText(error) },
		lookupFailures: [`hosting: ${errorText(error)}`],
	}));
	const registration = hostRegistration(target.normalizedTarget) ?? { domain: target.normalizedTarget };
	const registrar: RegistrarResolution = "platformTenant" in registration
		// A tenant's registrar is the platform's: only its hosting takes it down.
		? { snapshot: { platformTenant: registration.platformTenant }, route: { reason: "platform_tenant", status: "no_route" } }
		: await resolveRegistrar(registration.domain, dependencies, target.allegationCategory);
	const infrastructure = await infrastructurePromise;

	const snapshot: JsonRecord = { target: target.normalizedTarget, ...registrar.snapshot, infrastructure: infrastructure.snapshot };
	const resolved = typeof registrar.route === "function"
		? finalizeDomainRouteResolution({
			resolverSnapshot: snapshot,
			domainRoutes: [registrar.route(snapshot)],
			infrastructureRoutes: infrastructure.routes,
			baseStatus: "resolved",
		})
		: finalizeDomainRouteResolution({
			resolverSnapshot: snapshot,
			domainRoutes: [unroutableRoute(registrar.route.reason, snapshot, registrar.route.status)],
			infrastructureRoutes: infrastructure.routes,
			baseStatus: registrar.route.status,
			baseDisposition: registrar.route.reason,
		});
	const lookupFailures = [...(registrar.lookupFailures ?? []), ...infrastructure.lookupFailures];
	return lookupFailures.length > 0 ? { ...resolved, lookupFailures } : resolved;
}

/** The registrar of a registered domain and its abuse route, from the registry's and registrar's RDAP and port-43 WHOIS. */
async function resolveRegistrar(domain: string, dependencies: ResolverDependencies, allegationCategory?: string): Promise<RegistrarResolution> {
	let rdapUrl: string | undefined;
	try {
		rdapUrl = await (dependencies.rdapLocator ?? defaultRdapLocator)("domain", domain);
	} catch (error) {
		const message = errorText(error);
		return {
			snapshot: { registeredDomain: domain, domainRdap: { error: message } },
			route: { reason: "resolver_failed", status: "failed" },
			lookupFailures: [`domain RDAP bootstrap: ${message}`],
		};
	}

	if (!rdapUrl) {
		return resolveRegistrarWithoutRdap(domain, dependencies, allegationCategory);
	}

	let rdap: JsonRecord | undefined;
	try {
		rdap = await safeJsonFetch(rdapUrl, dependencies);
	} catch (error) {
		const message = errorText(error);
		return {
			snapshot: { registeredDomain: domain, domainRdap: { error: message } },
			route: { reason: "resolver_failed", status: "failed" },
			lookupFailures: [`domain RDAP: ${message}`],
		};
	}
	if (!rdap) {
		return { snapshot: { registeredDomain: domain, domainRdap: { result: "not_found" } }, route: { reason: "no_verified_abuse_contact", status: "no_route" } };
	}

	// Registry responses frequently wrap the registrar below a top-level
	// organizational entity. Search the complete RDAP entity tree while still
	// requiring the explicit `registrar` role; display names are never routing
	// input.
	const registrar = firstEntityWithRole(rdap, "registrar");
	const registrarId = extractRegistrarIdFromRdap(registrar);
	// The registry's record names the registrar's abuse mailbox as the registrar
	// last reported it, which can be stale: keychainagent.pro's registry RDAP
	// names abuse@eranet.com, a mailbox that no longer exists, while Eranet's own
	// RDAP names support@tnet.hk. The registrar's own record is asked first.
	const registrarRdap = await fetchRegistrarRdap(rdap, dependencies);
	const registrarRdapContacts = registrarRdap.record
		? explicitAbuseMailboxes(firstEntityWithRole(registrarRdap.record, "registrar") ?? registrarRdap.record, "registrar_rdap")
		: [];
	const rdapContacts = dedupeMailboxes([...registrarRdapContacts, ...explicitAbuseMailboxes(registrar, "domain_rdap")]);
	const port43 = extractPort43(rdap);
	const whois = rdapContacts.length === 0 ? await queryPort43(port43, domain, dependencies) : {};
	const whoisContacts = dedupeMailboxes(
		(whois.raw ? parseExplicitWhoisAbuseMailboxes(whois.raw) : []).map((email) => ({ email, source: "domain_whois" as const })),
	);
	const contacts = rdapContacts.length > 0 ? rdapContacts : whoisContacts;
	const snapshot: JsonRecord = {
		registeredDomain: domain,
		registrar: {
			id: registrarId,
			identity: entityOrganization(registrar),
			explicitAbuseMailboxes: rdapContacts,
		},
		domainRdap: rdap,
		registrarRdap: registrarRdap.record ? { url: registrarRdap.url, record: registrarRdap.record } : { url: registrarRdap.url, error: registrarRdap.error },
		port43Whois: {
			server: port43,
			sha256: whois.raw ? sha256Hex(whois.raw) : undefined,
			explicitAbuseMailboxes: whoisContacts,
			networkMetadata: whois.raw ? parseWhoisNetworkMetadata(whois.raw) : undefined,
			error: whois.error,
		},
	};

	const registrarForm = getProviderSubmissionProviderForRegistrarId(registrarId, allegationCategory);
	if (registrarForm) {
		// A registrar that takes abuse reports through its own form gets that
		// form, whatever its RDAP mailboxes say. The mailboxes stay recorded.
		return {
			snapshot,
			route: (resolutionSnapshot) => providerRegistrarRoute({
				provider: registrarForm,
				registrarId: registrarId!,
				source: { resolverProvenance: { source: "domain_rdap", registrarId }, resolutionSnapshot },
			}),
		};
	}
	if (contacts.length === 0) return { snapshot, route: { reason: "no_verified_abuse_contact", status: "no_route" } };

	// One contact is reported to at a time. The others are its fallbacks, used
	// in order when a mail server permanently rejects the mailbox.
	const [primary, ...fallbacks] = contacts;
	return {
		snapshot,
		route: (resolutionSnapshot) => contactRoute({
			email: primary!.email,
			providerName: primary!.entityName ?? `Abuse contact for ${domain}`,
			provenance: contactChainProvenance([primary!, ...fallbacks]),
			snapshot: resolutionSnapshot,
			...(allegationCategory ? { allegationCategory } : {}),
		}),
	};
}

/**
 * Registrar resolution for TLDs absent from IANA's RDAP bootstrap (e.g. .at,
 * .de, .eu, .ch, .be, .it):
 * 1. Follow IANA's port-43 WHOIS referral to the TLD's WHOIS server.
 * 2. Match explicit WHOIS abuse mailboxes and/or Registrar IANA ID (directly or
 *    by exact normalized legal name in IANA's accredited registrar CSV).
 * 3. If the registrar has a form provider, route to its form; else use explicit
 *    WHOIS abuse mailboxes, the registrar's own RDAP, or previously RDAP-verified
 *    abuse mailboxes for that IANA registrar ID.
 * 4. If still unroutable, fall back to a reviewed ccTLD registry channel when
 *    one exists for that TLD and allegation category.
 */
async function resolveRegistrarWithoutRdap(domain: string, dependencies: ResolverDependencies, allegationCategory?: string): Promise<RegistrarResolution> {
	const referral = await resolveTldWhoisServer(domain, dependencies);
	if (referral.error) {
		return {
			snapshot: { registeredDomain: domain, domainRdap: { result: "no_rdap_server" }, port43Whois: { referralError: referral.error } },
			route: { reason: "resolver_failed", status: "failed" },
			lookupFailures: [`IANA WHOIS referral: ${referral.error}`],
		};
	}

	const whois = referral.server ? await queryPort43(referral.server, domain, dependencies) : {};
	if (whois.error) {
		return {
			snapshot: { registeredDomain: domain, domainRdap: { result: "no_rdap_server" }, port43Whois: { server: referral.server, error: whois.error } },
			route: { reason: "resolver_failed", status: "failed" },
			lookupFailures: [`domain WHOIS (${referral.server}): ${whois.error}`],
		};
	}

	const whoisRaw = whois.raw ?? "";
	const whoisContacts: AbuseMailbox[] = dedupeMailboxes(
		parseExplicitWhoisAbuseMailboxes(whoisRaw).map((email) => ({ email, source: "domain_whois" as const })),
	);
	const whoisRegistrarId = parseWhoisRegistrarId(whoisRaw);
	const whoisRegistrarName = parseWhoisRegistrarName(whoisRaw);

	let ianaRegistrar: IanaRegistrar | undefined;
	let ianaError: string | undefined;
	if (whoisRegistrarId !== undefined || whoisRegistrarName) {
		try {
			ianaRegistrar = await (dependencies.lookupIanaRegistrar ?? defaultIanaRegistrarLookup)({
				id: whoisRegistrarId,
				name: whoisRegistrarName,
			});
		} catch (error) {
			ianaError = errorText(error);
		}
	}

	const registrarId = whoisRegistrarId ?? ianaRegistrar?.id;
	const registrarDisplayName = ianaRegistrar?.name ?? whoisRegistrarName;

	let registrarRdap: { url?: string; record?: JsonRecord; error?: string } = {};
	let registrarRdapContacts: AbuseMailbox[] = [];
	if (whoisContacts.length === 0 && !getProviderSubmissionProviderForRegistrarId(registrarId, allegationCategory) && ianaRegistrar?.rdapBaseUrl) {
		const base = ianaRegistrar.rdapBaseUrl.endsWith("/") ? ianaRegistrar.rdapBaseUrl : `${ianaRegistrar.rdapBaseUrl}/`;
		const url = `${base}domain/${encodeURIComponent(domain)}`;
		try {
			const record = await safeJsonFetch(url, dependencies);
			registrarRdap = record ? { url, record } : { url, error: "not_found" };
			if (record) {
				registrarRdapContacts = explicitAbuseMailboxes(firstEntityWithRole(record, "registrar") ?? record, "registrar_rdap");
			}
		} catch (error) {
			registrarRdap = { url, error: errorText(error) };
		}
	}

	let verifiedRegistrarContacts: AbuseMailbox[] = [];
	if (whoisContacts.length === 0 && registrarRdapContacts.length === 0 && !getProviderSubmissionProviderForRegistrarId(registrarId, allegationCategory) && registrarId !== undefined && dependencies.lookupVerifiedRegistrarMailboxes) {
		try {
			const stored = await dependencies.lookupVerifiedRegistrarMailboxes(registrarId);
			verifiedRegistrarContacts = dedupeMailboxes(
				stored
					.map((value) => normalizeMailbox(value))
					.filter((email): email is string => Boolean(email))
					.map((email) => ({
						email,
						source: "domain_whois" as const,
						...(registrarDisplayName ? { entityName: registrarDisplayName } : {}),
					})),
			);
		} catch {
			// A DB read error should not block fallback resolution.
		}
	}

	const contacts = dedupeMailboxes([...whoisContacts, ...registrarRdapContacts, ...verifiedRegistrarContacts]);
	const snapshot: JsonRecord = {
		registeredDomain: domain,
		domainRdap: { result: "no_rdap_server" },
		registrar: {
			id: registrarId,
			identity: registrarDisplayName ? { name: registrarDisplayName } : undefined,
			ianaMatch: ianaRegistrar ? { id: ianaRegistrar.id, name: ianaRegistrar.name, rdapBaseUrl: ianaRegistrar.rdapBaseUrl } : undefined,
			...(ianaError ? { ianaLookupError: ianaError } : {}),
			explicitAbuseMailboxes: contacts,
		},
		...(registrarRdap.url ? { registrarRdap: registrarRdap.record ? { url: registrarRdap.url, record: registrarRdap.record } : { url: registrarRdap.url, error: registrarRdap.error } } : {}),
		port43Whois: {
			server: referral.server,
			sha256: whois.raw ? sha256Hex(whois.raw) : undefined,
			registrarName: whoisRegistrarName,
			registrarId: whoisRegistrarId,
			explicitAbuseMailboxes: whoisContacts,
			networkMetadata: whois.raw ? parseWhoisNetworkMetadata(whois.raw) : undefined,
		},
	};

	const registrarForm = getProviderSubmissionProviderForRegistrarId(registrarId, allegationCategory);
	if (registrarForm) {
		return {
			snapshot,
			route: (resolutionSnapshot) => providerRegistrarRoute({
				provider: registrarForm,
				registrarId: registrarId!,
				source: { resolverProvenance: { source: "domain_whois", registrarId }, resolutionSnapshot },
			}),
		};
	}

	if (contacts.length > 0) {
		const [primary, ...fallbacks] = contacts;
		return {
			snapshot,
			route: (resolutionSnapshot) => contactRoute({
				email: primary!.email,
				providerName: primary!.entityName ?? registrarDisplayName ?? `Abuse contact for ${domain}`,
				provenance: {
					...contactChainProvenance([primary!, ...fallbacks]),
					...(registrarId !== undefined ? { registrarId } : {}),
				},
				snapshot: resolutionSnapshot,
				...(allegationCategory ? { allegationCategory } : {}),
			}),
		};
	}

	const registryFallback = resolveCctldRegistryFallback(domain, allegationCategory);
	if (registryFallback) {
		const contact: AbuseMailbox = {
			email: registryFallback.email,
			source: "cctld_registry",
			entityName: registryFallback.providerName,
			foundAt: registryFallback.policyUrl,
		};
		return {
			snapshot: { ...snapshot, cctldRegistryFallback: registryFallback },
			route: (resolutionSnapshot) => contactRoute({
				email: contact.email,
				providerName: registryFallback.providerName,
				provenance: contactChainProvenance([contact]),
				snapshot: resolutionSnapshot,
				...(allegationCategory ? { allegationCategory } : {}),
			}),
			...(ianaError ? { lookupFailures: [`IANA registrar registry: ${ianaError}`] } : {}),
		};
	}

	return {
		snapshot,
		route: ianaError ? { reason: "resolver_failed", status: "failed" } : { reason: "no_verified_abuse_contact", status: "no_route" },
		...(ianaError ? { lookupFailures: [`IANA registrar registry: ${ianaError}`] } : {}),
	};
}

/** The registrar's own RDAP record for the domain, from the registry's `related` link. */
export async function fetchRegistrarRdap(registryRecord: JsonRecord, dependencies: ResolverDependencies): Promise<{ url?: string; record?: JsonRecord; error?: string }> {
	const url = registrarRdapUrl(registryRecord);
	if (!url) return {};
	try {
		const record = await safeJsonFetch(url, dependencies);
		return record ? { url, record } : { url, error: "not_found" };
	} catch (error) {
		return { url, error: errorText(error) };
	}
}
