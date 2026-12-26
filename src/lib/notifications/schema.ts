import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { submissions } from "../db/schema";
import { sqliteBigint, sqliteInteger, sqliteTimestamp } from "../db/sqlite_types";
import { LOCALES } from "../i18n/locale";

const notificationKinds = ["confirm", "removal", "changed", "recurrence", "correction", "evidence"] as const;
export type NotificationKind = (typeof notificationKinds)[number];
type Milestone = Exclude<NotificationKind, "confirm">;
export type CaseObservation = {
	kind: Milestone | "unverified";
	/** First independent confirmation of the episode, stable over repeat checks. */
	confirmedAt?: string;
	/** Bounded to the most recent episode of each kind, including uncertain deliveries. */
	scheduled?: Partial<Record<Milestone, string>>;
};

/** Private contact information. Never part of a submission, its public projection or its provider correspondence. */
export const caseSubscriptions = sqliteTable(
	"case_subscriptions",
	{
		id: sqliteBigint("id").primaryKey(),
		submissionId: sqliteBigint("submission_id").notNull().references(() => submissions.id, { onDelete: "cascade" }),
		email: text("email").notNull(),
		locale: text("locale", { enum: LOCALES }).notNull(),
		requestedAt: sqliteTimestamp("requested_at").notNull(),
		verifiedAt: sqliteTimestamp("verified_at"),
		expiresAt: sqliteTimestamp("expires_at").notNull(),
		nextCheckAt: sqliteTimestamp("next_check_at"),
		observation: text("observation", { mode: "json" }).$type<CaseObservation>(),
	},
	(table) => [
		uniqueIndex("case_subscriptions_submission_email_unique").on(table.submissionId, table.email),
		index("case_subscriptions_expires_idx").on(table.expiresAt),
		index("case_subscriptions_due_idx").on(table.nextCheckAt),
	],
);

/** Each attempted message gets its own revocation link. Only the digests survive the send. */
export const caseNotifications = sqliteTable(
	"case_notifications",
	{
		id: sqliteBigint("id").primaryKey(),
		subscriptionId: sqliteBigint("subscription_id").notNull().references(() => caseSubscriptions.id, { onDelete: "cascade" }),
		kind: text("kind", { enum: notificationKinds }).notNull(),
		status: text("status", { enum: ["queued", "unknown", "sent", "failed"] }).notNull().default("queued"),
		createdAt: sqliteTimestamp("created_at").notNull(),
		dueAt: sqliteTimestamp("due_at").notNull(),
		attempts: sqliteInteger("attempts").notNull().default(0),
		attemptedAt: sqliteTimestamp("attempted_at"),
		confirmHash: text("confirm_hash"),
		unsubscribeHash: text("unsubscribe_hash"),
	},
	(table) => [
		index("case_notifications_subscription_idx").on(table.subscriptionId),
		index("case_notifications_due_idx").on(table.status, table.dueAt),
		uniqueIndex("case_notifications_confirm_unique").on(table.confirmHash),
		uniqueIndex("case_notifications_unsubscribe_unique").on(table.unsubscribeHash),
	],
);

/** Short-lived abuse budgets survive revocation. No plaintext addresses or IPs. */
export const notificationRequests = sqliteTable(
	"notification_requests",
	{
		id: sqliteBigint("id").primaryKey(),
		submissionId: sqliteBigint("submission_id").notNull().references(() => submissions.id, { onDelete: "cascade" }),
		emailHash: text("email_hash").notNull(),
		sourceHash: text("source_hash").notNull(),
		requestedAt: sqliteTimestamp("requested_at").notNull(),
	},
	(table) => [
		index("notification_requests_time_idx").on(table.requestedAt),
		index("notification_requests_email_idx").on(table.emailHash, table.requestedAt),
		index("notification_requests_source_idx").on(table.sourceHash, table.requestedAt),
		index("notification_requests_case_idx").on(table.submissionId, table.requestedAt),
	],
);
