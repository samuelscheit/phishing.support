import { isIP } from "node:net";

import { isPublicIp, normalizeDomain } from "../security/security";
import { asRecord, text } from "../../util/values";
import { asArray, normalizeMailbox, uniqueStrings } from "./records";
import type { AbuseMailbox, JsonRecord } from "./types";
import { trimTrailingDot } from "../../network/url";

function vcardValues(entity: JsonRecord): JsonRecord {
	const card = asArray(entity.vcardArray);
	if (card[0] !== "vcard" || !Array.isArray(card[1])) return {};
	const result: JsonRecord = {};
	for (const item of card[1] as unknown[]) {
		const entry = asArray(item);
		const key = text(entry[0])?.toLowerCase();
		if (!key) continue;
		const value = entry[3];
		const existing = result[key];
		if (existing === undefined) result[key] = value;
		else if (Array.isArray(existing)) existing.push(value);
		else result[key] = [existing, value];
	}
	return result;
}

function scalarStrings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => scalarStrings(item));
}

function entityRoles(entity: JsonRecord): string[] {
	return asArray(entity.roles)
		.map((role) => text(role)?.toLowerCase())
		.filter((role): role is string => Boolean(role));
}

function entityDisplayName(entity: JsonRecord): string | undefined {
	const card = vcardValues(entity);
	return text(card.fn) ?? text(card.org) ?? text(entity.name) ?? text(entity.handle);
}

/**
 * Only an entity that explicitly identifies itself with the RDAP `abuse` role
 * can yield a mailbox. Recursive traversal is necessary because registrars and
 * RIRs commonly nest that entity below an organizational entity. We never
 * promote a technical/admin/billing/registrant contact merely because it is
 * nearby in the RDAP response.
 */
export function explicitAbuseMailboxes(entity: unknown, source: AbuseMailbox["source"]): AbuseMailbox[] {
	const record = asRecord(entity);
	if (!record) return [];
	const result: AbuseMailbox[] = [];
	const roles = entityRoles(record);
	if (roles.includes("abuse")) {
		const emails = uniqueStrings([...markedEmailsFirst(record), ...scalarStrings(record.email)].map((value) => normalizeMailbox(value)));
		for (const email of emails) {
			result.push({
				email,
				source,
				entityHandle: text(record.handle),
				entityName: entityDisplayName(record),
				roles,
			});
		}
	}
	for (const child of asArray(record.entities)) result.push(...explicitAbuseMailboxes(child, source));
	return result;
}

/**
 * An entity's vCard emails, the one the registry marks as its abuse mailbox
 * first: RIPE types it `abuse`, APNIC prefers it (`pref: 1`) over the IRT's
 * plain `e-mail` (AS4755: ip.admin@ beside the abuse-mailbox 4755abuse@).
 */
function markedEmailsFirst(entity: JsonRecord): string[] {
	const card = asArray(entity.vcardArray);
	if (card[0] !== "vcard" || !Array.isArray(card[1])) return [];
	const rank = (parameters: JsonRecord | undefined) => scalarStrings(parameters?.type).some((type) => type.toLowerCase() === "abuse") ? 0 : String(parameters?.pref ?? "") === "1" ? 1 : 2;
	return (card[1] as unknown[])
		.map(asArray)
		.filter((entry) => text(entry[0])?.toLowerCase() === "email")
		.map((entry, index) => ({ values: scalarStrings(entry[3]), rank: rank(asRecord(entry[1])), index }))
		.sort((a, b) => a.rank - b.rank || a.index - b.index)
		.flatMap((entry) => entry.values);
}

/** One text field of an entity's vCard (`org`, `fn`), as the record states it. */
export function entityVcardText(entity: unknown, key: string): string | undefined {
	const record = asRecord(entity);
	return record ? text(vcardValues(record)[key]) : undefined;
}

/** The holder's own roles; a technical contact is usually the host or a reseller. */
const HOLDER_ROLES = new Set(["registrant", "administrative"]);

/** One contact the domain holder publishes in its record, as the record states it. */
export type DomainHolderContact = { roles: string[]; emails: string[]; name?: string; organization?: string };

/**
 * The registrant and administrative contacts of a domain record,
 * nested entities included. Unlike an abuse mailbox these are the holder's
 * own contacts, read only to reach the business behind a domain (the
 * merchant of an affiliate funnel); whether a value is a privacy service's
 * placeholder is for the caller to judge.
 */
export function domainHolderContacts(root: unknown): DomainHolderContact[] {
	const record = asRecord(root);
	if (!record) return [];
	const roles = entityRoles(record).filter((role) => HOLDER_ROLES.has(role));
	const card = vcardValues(record);
	const own: DomainHolderContact[] = roles.length
		? [{
			roles,
			emails: uniqueStrings([...markedEmailsFirst(record), ...scalarStrings(record.email)].map((value) => normalizeMailbox(value))),
			...(text(card.fn) ? { name: text(card.fn) } : {}),
			...(text(card.org) ? { organization: text(card.org) } : {}),
		}]
		: [];
	return [...own, ...asArray(record.entities).flatMap(domainHolderContacts)];
}

export function firstEntityWithRole(root: unknown, role: string): JsonRecord | undefined {
	const record = asRecord(root);
	if (!record) return undefined;
	if (entityRoles(record).includes(role)) return record;
	for (const child of asArray(record.entities)) {
		const found = firstEntityWithRole(child, role);
		if (found) return found;
	}
	return undefined;
}

export function entityOrganization(entity: unknown): JsonRecord | undefined {
	const record = asRecord(entity);
	if (!record) return undefined;
	const card = vcardValues(record);
	const name = entityDisplayName(record);
	const organization = text(card.org) ?? name;
	return organization || text(record.handle)
		? {
			handle: text(record.handle),
			name,
			organization,
			roles: entityRoles(record),
		}
		: undefined;
}

/**
 * The organization holding an IP or AS record: its registrant entity, the
 * one of vCard kind `org` first. A RIPE record also lists its maintainers as
 * registrants (LEGACO's 185.241.208.0/22: `nl-legaco-1-mnt` before
 * `ORG-LNB4-RIPE` "Legaco Networks B.V."), and its abuse role is named for
 * the role object ("Role object for Legaco Networks B.V."), not the holder.
 * A registrant of kind `individual` never names it: RIPE publishes its
 * maintainers so (`lir-de-1337services-1-MNT` on AS210558, `MNT-HOSTINGER`
 * on 2.57.91.0, `HOS-GUN` on Hetzner's 95.216.0.0), and a record without an
 * organisation has no holder name. APNIC's registrants carry no kind.
 */
export function holderOrganization(record: unknown): JsonRecord | undefined {
	const kinds = asArray(asRecord(record)?.entities).map(asRecord)
		.filter((entity): entity is JsonRecord => Boolean(entity) && entityRoles(entity!).includes("registrant"))
		.map((entity) => ({ entity, kind: text(vcardValues(entity).kind)?.toLowerCase() }));
	const holder = (kinds.find(({ kind }) => kind === "org") ?? kinds.find(({ kind }) => kind !== "individual"))?.entity;
	return holder ? entityOrganization(holder) : undefined;
}

/** Extract an IANA registrar ID only from a registrar entity's explicit identifiers. */
export function extractRegistrarIdFromRdap(registrar: unknown): number | undefined {
	const record = asRecord(registrar);
	if (!record) return undefined;
	for (const publicId of asArray(record.publicIds)) {
		const value = asRecord(publicId);
		const type = text(value?.type)?.toLowerCase();
		const identifier = text(value?.identifier);
		if (!type || !identifier || !/^iana\s+registrar\s+id$/i.test(type) || !/^\d{1,8}$/.test(identifier)) continue;
		const id = Number(identifier);
		if (Number.isSafeInteger(id)) return id;
	}

	// A few authoritative RDAP responses use a normalized `IANA-1234` handle.
	// Do not parse display names or arbitrary strings: provider selection must stay exact.
	const handle = text(record.handle);
	const matched = handle?.match(/^IANA[-_ ]?(\d{1,8})$/i);
	if (!matched) return undefined;
	const id = Number(matched[1]);
	return Number.isSafeInteger(id) ? id : undefined;
}

export function extractPort43(record: JsonRecord | undefined): string | undefined {
	const port43 = text(record?.port43);
	const server = port43 && trimTrailingDot(port43);
	if (!server || server.includes(":")) return undefined;
	if (isIP(server)) return isPublicIp(server) ? server : undefined;
	return normalizeDomain(server);
}

/**
 * The registrar's own RDAP record for a domain: the registry response's
 * `related` link with an RDAP media type and a `/domain/` path. Only HTTPS
 * is accepted; the fetch itself still passes the resolver's SSRF checks.
 */
export function registrarRdapUrl(record: JsonRecord): string | undefined {
	const self = asArray(record.links).map(asRecord).find((link) => text(link?.rel) === "self");
	for (const link of asArray(record.links).map(asRecord)) {
		if (text(link?.rel) !== "related") continue;
		const type = text(link?.type);
		if (type && !/application\/rdap\+json/i.test(type)) continue;
		const href = text(link?.href);
		if (!href) continue;
		let url: URL;
		try {
			url = new URL(href);
		} catch {
			continue;
		}
		if (url.protocol !== "https:" || !/\/domain\/[^/]+$/i.test(url.pathname)) continue;
		if (self && text(self.href) === url.toString()) continue;
		return url.toString();
	}
	return undefined;
}

export function dedupeMailboxes(mailboxes: AbuseMailbox[]): AbuseMailbox[] {
	const byEmail = new Map<string, AbuseMailbox>();
	for (const mailbox of mailboxes) if (!byEmail.has(mailbox.email)) byEmail.set(mailbox.email, mailbox);
	return [...byEmail.values()];
}
