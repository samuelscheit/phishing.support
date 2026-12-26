import { safeJsonFetch } from "../../abuse/resolver/http";
import { queryPort43, resolveTldWhoisServer } from "../../abuse/resolver/port43";
import { parseWhoisRegistrarName } from "../../abuse/resolver/whois";
import { defaultRdapLocator } from "../../network/rdap_bootstrap";
import { entityVcardText, extractRegistrarIdFromRdap, firstEntityWithRole, registrarRdapUrl } from "../../abuse/resolver/rdap";
import type { JsonRecord, ResolverDependencies } from "../../abuse/resolver/types";
import { errorText } from "../../util/error_text";
import { hostRegistration } from "../../network/registered_domain";
import { canonicalHost } from "../../network/url";
import { utcDate } from "../../util/date_time";

/**
 * Registrars that manage domains only for verified companies, under
 * contract, for their brand protection: a phishing kit cannot sign up there.
 * IANA registrar IDs as their RDAP records name them (amazon.com and
 * google.com: MarkMonitor 292; walmart.com: CSC 299; apple.com: Com Laude 470).
 */
const BRAND_PROTECTION_REGISTRARS: Readonly<Record<number, string>> = {
	292: "MarkMonitor",
	299: "CSC Corporate Domains",
	470: "Com Laude",
};

/** A registrant name that hides the owner rather than naming it. */
const PLACEHOLDER_REGISTRANT = /redact|privacy|private|proxy|withheld|not disclosed|disclosure|protect|anonymi|mask|1337 services|c\/o|statutory|gdpr|whois|on behalf|registrant|n\/a|^none$|^null$|unknown/i;

/**
 * Who holds the domain a page is on, from its registry's and registrar's
 * RDAP records (port-43 WHOIS where the registry has no RDAP), as evidence for the page's classifier: a brand's own site
 * often sits on a domain other than its main one (AWS GovCloud's
 * amazonaws-us-gov.com, held by Amazon Technologies, Inc. at MarkMonitor
 * since 2012, read as an AWS lookalike on 2026-11-19).
 */
export type DomainRegistration =
	| {
		domain: string;
		registrar?: string;
		/** The registrar only serves verified companies' brand portfolios. */
		brandProtectionRegistrar: boolean;
		/** The registrant organization the record discloses, never a privacy placeholder. */
		registrant?: string;
		registered?: string;
		nameservers?: string[];
	}
	/** The page's host is one tenant of a platform: the platform's registration says nothing about who made the page. */
	| { platformTenant: string };

export type DomainRegistrationLookup = (hostname: string) => Promise<DomainRegistration | undefined>;

function registrationDate(record: JsonRecord | undefined): string | undefined {
	const events = Array.isArray(record?.events) ? record.events : [];
	for (const event of events) {
		const entry = event as { eventAction?: unknown; eventDate?: unknown };
		if (entry.eventAction !== "registration" || typeof entry.eventDate !== "string") continue;
		const date = new Date(entry.eventDate);
		if (Number.isFinite(date.getTime())) return utcDate(date);
	}
	return undefined;
}

function nameserversOf(record: JsonRecord | undefined): string[] {
	const list = Array.isArray(record?.nameservers) ? record.nameservers : [];
	return list.flatMap((entry) => {
		const name = (entry as { ldhName?: unknown }).ldhName;
		return typeof name === "string" && name ? [canonicalHost(name)] : [];
	});
}

/** An organization a record names as the registrant, unless it hides the owner. */
function disclosed(organization: string | undefined): string | undefined {
	const name = organization?.replace(/\s+/g, " ").trim();
	return name && !PLACEHOLDER_REGISTRANT.test(name) ? name : undefined;
}

function disclosedRegistrant(record: JsonRecord | undefined): string | undefined {
	return disclosed(entityVcardText(firstEntityWithRole(record, "registrant"), "org"));
}

/** The value of the first `<name>: <value>` line of a WHOIS answer whose name matches. */
function whoisField(raw: string, name: RegExp): string | undefined {
	for (const line of raw.split(/\r?\n/)) {
		const match = /^\s*([^:]{2,60}):[ \t]*(\S.*)$/.exec(line);
		if (match && name.test(match[1]!.trim())) return match[2]!.trim();
	}
	return undefined;
}

/** Parse standard WHOIS timestamps as well as compact `YYYYMMDD HH:MM:SS` dates (e.g. nic.at). */
function parseWhoisDate(value: string): Date | undefined {
	const compact = /^(\d{4})(\d{2})(\d{2})(?:\s+(\d{2}):(\d{2}):(\d{2}))?$/.exec(value.trim());
	if (compact) {
		const [, y, m, d, hh = "00", mm = "00", ss = "00"] = compact;
		const parsed = new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss}Z`);
		return Number.isFinite(parsed.getTime()) ? parsed : undefined;
	}
	const parsed = new Date(value);
	return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}

/**
 * The registration as the registry's port-43 WHOIS tells it, for a top-level
 * domain without RDAP (.io: spinpanda.io, SpinPanda Casino's domain since
 * 2025-09-17, read as unknown and so not the brand's, case 387671090689743857).
 * Undefined when the registry knows no such domain; a WHOIS that cannot be
 * reached throws, so the answer is not kept.
 */
async function whoisRegistration(domain: string, dependencies: ResolverDependencies): Promise<DomainRegistration | undefined> {
	const referral = await resolveTldWhoisServer(domain, dependencies);
	if (referral.error) throw new Error(`IANA's WHOIS: ${referral.error}`);
	if (!referral.server) return undefined;
	const { raw, error } = await queryPort43(referral.server, domain, dependencies);
	if (error || !raw) throw new Error(`${referral.server}: ${error ?? "no answer"}`);
	const created = whoisField(raw, /^(?:creation date|created(?: on)?|registered(?: on)?|registration (?:date|time)|domain registration date)$/i);
	const registeredAt = created ? parseWhoisDate(created) : undefined;
	const registered = registeredAt ? utcDate(registeredAt) : undefined;
	const registrarId = Number(whoisField(raw, /^registrar iana id$/i));
	const registrar = BRAND_PROTECTION_REGISTRARS[registrarId] ?? parseWhoisRegistrarName(raw);
	if (!registered && !registrar) return undefined;
	const registrant = disclosed(whoisField(raw, /^registrant organi[sz]ation$/i));
	const nameservers = [...new Set(raw.split(/\r?\n/).flatMap((line) => /^\s*(?:name ?servers?|nserver):\s*([a-z0-9.-]+)\s*$/i.exec(line)?.[1] ?? []).map((name) => canonicalHost(name)))];
	return {
		domain,
		...(registrar ? { registrar } : {}),
		brandProtectionRegistrar: registrarId in BRAND_PROTECTION_REGISTRARS,
		...(registrant ? { registrant } : {}),
		...(registered ? { registered } : {}),
		...(nameservers.length ? { nameservers } : {}),
	};
}

/**
 * The registration of the domain a host is on: a thin registry (.com) names
 * the registrar, dates and nameservers, the registrar's own record the
 * registrant. A registry without RDAP is asked over WHOIS. Undefined for an
 * IP or when no record exists.
 */
export async function domainRegistration(hostname: string, dependencies: ResolverDependencies = {}): Promise<DomainRegistration | undefined> {
	const registration = hostRegistration(hostname);
	if (!registration || "platformTenant" in registration) return registration;
	const { domain } = registration;
	const registryUrl = await (dependencies.rdapLocator ?? defaultRdapLocator)("domain", domain);
	if (!registryUrl) return whoisRegistration(domain, dependencies);
	const registry = await safeJsonFetch(registryUrl, dependencies);
	if (!registry) return undefined;
	const registrarUrl = registrarRdapUrl(registry);
	const registrarRecord = registrarUrl ? await safeJsonFetch(registrarUrl, dependencies).catch(() => undefined) : undefined;
	const registrarEntity = firstEntityWithRole(registry, "registrar") ?? firstEntityWithRole(registrarRecord, "registrar");
	const registrarId = extractRegistrarIdFromRdap(registrarEntity);
	const registrar = (registrarId !== undefined ? BRAND_PROTECTION_REGISTRARS[registrarId] : undefined)
		?? entityVcardText(registrarEntity, "fn") ?? entityVcardText(registrarEntity, "org");
	const registrant = disclosedRegistrant(registrarRecord) ?? disclosedRegistrant(registry);
	const registered = registrationDate(registry) ?? registrationDate(registrarRecord);
	const nameservers = nameserversOf(registry);
	return {
		domain,
		...(registrar ? { registrar } : {}),
		brandProtectionRegistrar: registrarId !== undefined && registrarId in BRAND_PROTECTION_REGISTRARS,
		...(registrant ? { registrant } : {}),
		...(registered ? { registered } : {}),
		...(nameservers.length ? { nameservers } : {}),
	};
}

/** A visit classifies several pages of one site: each host is looked up once an hour. */
const REGISTRATION_TTL_MS = 60 * 60_000;
const registrations = new Map<string, { at: number; registration: Promise<DomainRegistration | undefined> }>();

/** Keep a missing record distinct from an unavailable lookup. Only completed lookups are cached. */
export const lookupDomainRegistration: DomainRegistrationLookup = (hostname) => {
	const now = Date.now();
	for (const [host, entry] of registrations) if (now - entry.at > REGISTRATION_TTL_MS) registrations.delete(host);
	const cached = registrations.get(hostname);
	if (cached) return cached.registration;
	const registration: Promise<DomainRegistration | undefined> = domainRegistration(hostname).catch((error) => {
		if (registrations.get(hostname)?.registration === registration) registrations.delete(hostname);
		console.warn(`Domain registration lookup for ${hostname} failed: ${errorText(error)}`);
		throw error;
	});
	registrations.set(hostname, { at: now, registration });
	return registration;
};
