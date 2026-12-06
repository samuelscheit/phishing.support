import { InferSelectModel, sql } from "drizzle-orm";
import { index, int, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { sqliteBigint, sqliteTimestamp } from "../db/sqlite_types";

/**
 * How a brand owner takes reports of phishing sites that imitate it: a
 * mailbox we write to, a web form the operator files by hand, or nothing
 * published (`advice` says what to do instead).
 */
export type BrandChannel =
	| { kind: "email"; address: string }
	| { kind: "form"; url: string; maxUrls?: number }
	| { kind: "none"; advice: string };

export const brandConfidences = ["verified", "reported"] as const;
export type BrandConfidence = (typeof brandConfidences)[number];

/** Who wrote a directory entry or change: the seeding migration, the operator, or discovery (`brand_report/discovery.ts`). */
export const brandActors = ["migration", "operator", "discovery"] as const;
export type BrandActor = (typeof brandActors)[number];

/** The legal basis a mail to the brand transfers data under (GDPR Chapter V), when known. */
export const transferBases = ["eu", "adequacy", "dpf", "49_1_d"] as const;
export type TransferBasis = (typeof transferBases)[number];

/**
 * A brand owner and how it wants phishing reported, as its own page says
 * (`source`, `quote`). Entries are never deleted: a disabled one matches
 * nothing, and the mails sent through it keep pointing at it.
 */
export const brandOwners = sqliteTable("brand_owners", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	/**
	 * For federated groups whose members have domains of their own
	 * (`^sparkasse-[a-z0-9-]+\.de$`): a regular expression over the
	 * registrable domain of the brand's official site.
	 */
	domainPattern: text("domain_pattern"),
	channel: text("channel", { mode: "json" }).$type<BrandChannel>().notNull(),
	confidence: text("confidence", { enum: brandConfidences }).notNull(),
	source: text("source").notNull(),
	/** The brand page's own words naming the channel, verbatim. */
	quote: text("quote").notNull(),
	checkedAt: sqliteTimestamp("checked_at").notNull(),
	addedBy: text("added_by", { enum: brandActors }).notNull(),
	transferBasis: text("transfer_basis", { enum: transferBases }),
	enabled: int("enabled", { mode: "boolean" }).notNull().default(true),
	createdAt: sqliteTimestamp("created_at").notNull().default(sql`(unixepoch() * 1000)`),
	updatedAt: sqliteTimestamp("updated_at").notNull().default(sql`(unixepoch() * 1000)`),
});

/** The registrable domains of a brand's official sites: one owner each, looked up by the verdict's official URL. */
export const brandOwnerDomains = sqliteTable(
	"brand_owner_domains",
	{
		domain: text("domain").primaryKey(),
		ownerId: text("owner_id").notNull().references(() => brandOwners.id, { onDelete: "cascade" }),
	},
	(table) => [index("brand_owner_domains_owner_idx").on(table.ownerId)],
);

/** Every write to the directory, with the entry before and after: the directory's history. */
export const brandOwnerChanges = sqliteTable(
	"brand_owner_changes",
	{
		id: sqliteBigint("id").primaryKey(),
		ownerId: text("owner_id").notNull().references(() => brandOwners.id, { onDelete: "cascade" }),
		actor: text("actor", { enum: brandActors }).notNull(),
		/** Why, in a few words: "discovered", "edited", "disabled after 2 bounces". */
		reason: text("reason").notNull(),
		before: text("before", { mode: "json" }).$type<Record<string, unknown>>(),
		after: text("after", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
		createdAt: sqliteTimestamp("created_at").notNull().default(sql`(unixepoch() * 1000)`),
	},
	(table) => [index("brand_owner_changes_owner_idx").on(table.ownerId, table.createdAt)],
);

/**
 * - `found`: a verified channel was written to the directory (`ownerId`).
 * - `none`: the brand publishes no channel we could find.
 * - `rejected`: a candidate failed verification (`rejection`).
 * - `failed`: the search itself failed; it is tried again sooner.
 */
export const discoveryStatuses = ["found", "none", "rejected", "failed"] as const;
export type DiscoveryStatus = (typeof discoveryStatuses)[number];

/** One search for the channel of a brand the directory does not know, by the registrable domain of its official site. */
export const brandChannelDiscoveries = sqliteTable("brand_channel_discoveries", {
	domain: text("domain").primaryKey(),
	brandName: text("brand_name").notNull(),
	/** The brand's official site as the verdicts name it, where a new search starts. */
	officialUrl: text("official_url").notNull().default(""),
	status: text("status", { enum: discoveryStatuses }).notNull(),
	ownerId: text("owner_id").references(() => brandOwners.id, { onDelete: "set null" }),
	candidate: text("candidate", { mode: "json" }).$type<Record<string, unknown>>(),
	rejection: text("rejection"),
	checkedAt: sqliteTimestamp("checked_at").notNull(),
	nextAttemptAt: sqliteTimestamp("next_attempt_at"),
});

export type BrandOwnerRow = InferSelectModel<typeof brandOwners>;
export type BrandOwnerChange = InferSelectModel<typeof brandOwnerChanges>;
export type BrandChannelDiscovery = InferSelectModel<typeof brandChannelDiscoveries>;
