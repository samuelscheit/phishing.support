import { asc, eq } from "drizzle-orm";
import { z } from "zod";

import { OperatorActionError } from "../abuse/approval/drafted_mail";
import { registrableDomain } from "../abuse/security/security";
import { getDb } from "../db";
import { generateId } from "../db/ids";
import {
	brandActors,
	brandConfidences,
	brandOwnerChanges,
	brandOwnerDomains,
	brandOwners,
	transferBases,
	type BrandActor,
	type BrandOwnerChange,
	type BrandOwnerRow,
} from "./schema";

/**
 * The brand directory: which brand owner a phishing site imitates, by the
 * registrable domain of the brand's official site, and how that owner takes
 * reports. Every write goes through `saveBrandOwner`, which validates the
 * entry and records the change.
 */

/** A directory write the entry's state or content refuses; the operator page shows its message as it is. */
export class BrandDirectoryError extends OperatorActionError {
	constructor(message: string) {
		super(message);
		this.name = "BrandDirectoryError";
	}
}

/** A domain as the directory keeps it: ASCII (Punycode), lower case, as a URL's hostname reads it. */
export function asciiDomain(domain: string): string {
	try {
		return new URL(`https://${domain.trim()}/`).hostname;
	} catch {
		return domain.trim().toLowerCase();
	}
}

const domainSchema = z.string().transform(asciiDomain).refine((domain) => registrableDomain(domain) === domain, "must be a registrable domain such as dhl.com");

export const brandOwnerInput = z.object({
	id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "a short slug such as dhl or sparkassen"),
	name: z.string().trim().min(1).max(120),
	domains: z.array(domainSchema).min(1).max(200),
	domainPattern: z.string().max(200).nullish(),
	channel: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("email"), address: z.string().trim().toLowerCase().email() }),
		z.object({ kind: z.literal("form"), url: z.string().url().startsWith("https://"), maxUrls: z.number().int().positive().optional() }),
		z.object({ kind: z.literal("none"), advice: z.string().trim().min(1).max(500) }),
	]),
	confidence: z.enum(brandConfidences),
	source: z.string().url().startsWith("https://"),
	quote: z.string().trim().min(3).max(1000),
	checkedAt: z.coerce.date(),
	transferBasis: z.enum(transferBases).nullish(),
	enabled: z.boolean().default(true),
});
export type BrandOwnerInput = z.input<typeof brandOwnerInput>;

/** A directory entry with its domains. */
export type BrandOwner = BrandOwnerRow & { domains: string[] };

/** A brand pattern is anchored at both ends, so it never matches inside an unrelated domain. */
/**
 * A group pattern as it is matched: the whole of it anchored, so a top-level
 * alternation (`^a|b$`) cannot match inside an unrelated domain.
 */
function patternRegExp(pattern: string): RegExp {
	return new RegExp(`^(?:${pattern.slice(1, -1)})$`);
}

/** Domains no brand group may cover: a pattern matching one is far too broad. */
const UNRELATED_DOMAINS = ["example.com", "unrelated-brand.de", "unrelated-brand.com", "a.de", "evil.co.uk"];

function compilePattern(pattern: string): RegExp {
	if (!pattern.startsWith("^") || !pattern.endsWith("$")) throw new BrandDirectoryError("A domain pattern must start with ^ and end with $.");
	// Nested quantifiers backtrack exponentially on a hostile domain.
	if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) throw new BrandDirectoryError("A domain pattern may not nest quantifiers.");
	let compiled: RegExp;
	try {
		compiled = patternRegExp(pattern);
	} catch (error) {
		throw new BrandDirectoryError(`The domain pattern does not compile: ${error instanceof Error ? error.message : String(error)}`);
	}
	const broad = UNRELATED_DOMAINS.find((domain) => compiled.test(domain));
	if (broad) throw new BrandDirectoryError(`The domain pattern is too broad: it matches ${broad}.`);
	return compiled;
}

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);

function urlDomain(url: string): string | undefined {
	try {
		return registrableDomain(new URL(url).hostname);
	} catch {
		return undefined;
	}
}

/** The entry as the change log keeps it. */
function snapshotOf(owner: Omit<BrandOwner, "createdAt" | "updatedAt">): Record<string, unknown> {
	return {
		id: owner.id,
		name: owner.name,
		domains: [...owner.domains].sort(),
		domainPattern: owner.domainPattern,
		channel: owner.channel,
		confidence: owner.confidence,
		source: owner.source,
		quote: owner.quote,
		checkedAt: owner.checkedAt.toISOString(),
		addedBy: owner.addedBy,
		transferBasis: owner.transferBasis,
		enabled: owner.enabled,
	};
}

/**
 * Create or replace a directory entry and log the change. Refused, with
 * nothing written: an invalid entry, a pattern that is not anchored or does
 * not compile, a domain another entry owns, and from discovery a channel or
 * source off the brand's own domains (an operator may record a group
 * mailbox such as warnung@sparkasse.de that discovery could not prove).
 */
export async function saveBrandOwner(input: BrandOwnerInput, actor: BrandActor, reason: string): Promise<BrandOwner> {
	if (!brandActors.includes(actor)) throw new BrandDirectoryError(`Unknown actor ${actor}.`);
	const parsed = brandOwnerInput.safeParse(input);
	if (!parsed.success) throw new BrandDirectoryError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "entry"}: ${issue.message}`).join("; "));
	const entry = parsed.data;
	const domains = [...new Set(entry.domains)].sort();
	if (entry.domainPattern) compilePattern(entry.domainPattern);
	const db = await getDb();
	return db.transaction((tx) => {
		const taken = tx.select().from(brandOwnerDomains).all().filter((row) => domains.includes(row.domain) && row.ownerId !== entry.id);
		if (taken.length) throw new BrandDirectoryError(`${taken.map((row) => `${row.domain} belongs to ${row.ownerId}`).join(", ")}.`);
		const existing = tx.select().from(brandOwners).where(eq(brandOwners.id, entry.id)).get();
		// Discovery proves what it writes on the brand's own pages; switching an entry off or adding a domain to it writes no new channel.
		const writesChannel = !existing || JSON.stringify(existing.channel) !== JSON.stringify(entry.channel) || existing.source !== entry.source || (existing.domainPattern ?? null) !== (entry.domainPattern ?? null);
		if (actor === "discovery" && writesChannel) {
			if (entry.domainPattern) throw new BrandDirectoryError("Discovery never writes a domain pattern.");
			if (entry.channel.kind === "none" || entry.confidence !== "verified") throw new BrandDirectoryError("Discovery writes only a channel it verified.");
			if (entry.channel.kind === "form" && !domains.includes(urlDomain(entry.channel.url) ?? "")) throw new BrandDirectoryError(`The form ${entry.channel.url} is not on the brand's own domains.`);
			if (entry.channel.kind === "email" && !domains.includes(registrableDomain(domainOf(entry.channel.address)) ?? "")) throw new BrandDirectoryError(`${entry.channel.address} is not on the brand's own domains.`);
			if (!domains.includes(urlDomain(entry.source) ?? "")) throw new BrandDirectoryError(`The source ${entry.source} is not on the brand's own domains.`);
		}
		const before = existing ? snapshotOf({ ...existing, domains: tx.select().from(brandOwnerDomains).where(eq(brandOwnerDomains.ownerId, entry.id)).all().map((row) => row.domain) }) : undefined;
		const timestamp = new Date();
		const values = {
			name: entry.name,
			domainPattern: entry.domainPattern ?? null,
			channel: entry.channel,
			confidence: entry.confidence,
			source: entry.source,
			quote: entry.quote,
			checkedAt: entry.checkedAt,
			transferBasis: entry.transferBasis ?? null,
			enabled: entry.enabled,
			updatedAt: timestamp,
		};
		if (existing) tx.update(brandOwners).set(values).where(eq(brandOwners.id, entry.id)).run();
		else tx.insert(brandOwners).values({ id: entry.id, ...values, addedBy: actor, createdAt: timestamp }).run();
		tx.delete(brandOwnerDomains).where(eq(brandOwnerDomains.ownerId, entry.id)).run();
		for (const domain of domains) tx.insert(brandOwnerDomains).values({ domain, ownerId: entry.id }).run();
		const saved = { ...tx.select().from(brandOwners).where(eq(brandOwners.id, entry.id)).get()!, domains };
		const after = snapshotOf(saved);
		if (JSON.stringify(after) !== JSON.stringify(before)) {
			tx.insert(brandOwnerChanges).values({ id: generateId(), ownerId: entry.id, actor, reason, before: before ?? null, after, createdAt: timestamp }).run();
		}
		return saved;
	}, { behavior: "immediate" });
}

/** Switch an entry on or off; a disabled entry matches nothing. */
export async function setBrandOwnerEnabled(id: string, enabled: boolean, actor: BrandActor, reason: string): Promise<BrandOwner> {
	const owner = await getBrandOwner(id);
	if (!owner) throw new BrandDirectoryError(`Unknown brand owner ${id}.`);
	return saveBrandOwner({ ...owner, enabled }, actor, reason);
}

export async function getBrandOwner(id: string): Promise<BrandOwner | undefined> {
	return (await loadDirectory()).byId(id);
}

export async function listBrandOwnerChanges(ownerId?: string): Promise<BrandOwnerChange[]> {
	const db = await getDb();
	const query = db.select().from(brandOwnerChanges);
	return (ownerId ? query.where(eq(brandOwnerChanges.ownerId, ownerId)) : query).orderBy(asc(brandOwnerChanges.createdAt)).all();
}

/** How a brand domain matched: an entry naming it, or a group's pattern. */
export type DirectoryMatch = { owner: BrandOwner; via: "domain" | "pattern" };

/** The directory as one read: every entry, and the lookup of a brand's registrable domain. */
export type Directory = {
	owners: BrandOwner[];
	byId(id: string): BrandOwner | undefined;
	/**
	 * The enabled entry for a brand's registrable domain: the entry naming the
	 * domain, else the first enabled group whose pattern matches it. A domain
	 * named by a disabled entry matches nothing: the operator switched it off.
	 */
	lookup(domain: string): DirectoryMatch | undefined;
	/** Whether a disabled entry names the domain. */
	isDisabled(domain: string): boolean;
};

export async function loadDirectory(): Promise<Directory> {
	const db = await getDb();
	const rows = db.select().from(brandOwners).orderBy(asc(brandOwners.id)).all();
	const domains = db.select().from(brandOwnerDomains).all();
	const owners = rows.map((row) => ({ ...row, domains: domains.filter((domain) => domain.ownerId === row.id).map((domain) => domain.domain).sort() }));
	const byDomain = new Map(domains.map((row) => [row.domain, owners.find((owner) => owner.id === row.ownerId)!]));
	const patterns = owners.filter((owner) => owner.enabled && owner.domainPattern).map((owner) => ({ owner, pattern: patternRegExp(owner.domainPattern!) }));
	return {
		owners,
		byId: (id) => owners.find((owner) => owner.id === id),
		lookup: (domain) => {
			const named = byDomain.get(domain);
			if (named) return named.enabled ? { owner: named, via: "domain" } : undefined;
			const group = patterns.find((candidate) => candidate.pattern.test(domain));
			return group ? { owner: group.owner, via: "pattern" } : undefined;
		},
		isDisabled: (domain) => byDomain.get(domain)?.enabled === false,
	};
}
