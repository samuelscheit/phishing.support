import { InferSelectModel, sql } from "drizzle-orm";
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { campaigns } from "../../campaign/schema";
import { sqliteBigint, sqliteInteger, sqliteTimestamp } from "../../db/sqlite_types";
import type { MjpPdfKind } from "../pdf/types";

export const mjpSessionStatus = ["active", "expired", "disconnected"] as const;
export type MjpSessionStatus = (typeof mjpSessionStatus)[number];

/**
 * Singleton row (id = 1) holding the operator's active Mein Justizpostfach
 * (mjp.justiz.de) cookie session and keep-alive metadata. Raw cookie values
 * (`jsessionId`, `xsrfToken`) are strictly server-side and never returned by
 * operator GET endpoints.
 */
export const mjpSessions = sqliteTable("mjp_sessions", {
	id: sqliteInteger("id").primaryKey(),
	jsessionId: text("jsession_id").notNull().default(""),
	xsrfToken: text("xsrf_token").notNull().default(""),
	userDisplayName: text("user_display_name"),
	userSafeId: text("user_safe_id"),
	/** Epoch ms when MJP expires the session for inactivity; extended by keep-alive. */
	inactivityTimeout: sqliteInteger("inactivity_timeout"),
	/** Epoch ms when MJP ends the session unconditionally (~2h after BundID/eID login). */
	absoluteTimeout: sqliteInteger("absolute_timeout"),
	lastKeepAliveAt: sqliteTimestamp("last_keep_alive_at"),
	status: text("status", { enum: mjpSessionStatus }).notNull().default("disconnected"),
	lastError: text("last_error"),
	incomingCount: sqliteInteger("incoming_count").notNull().default(0),
	incomingUnreadCount: sqliteInteger("incoming_unread_count").notNull().default(0),
	latestIncomingAt: sqliteTimestamp("latest_incoming_at"),
	lastIncomingSyncAt: sqliteTimestamp("last_incoming_sync_at"),
	updatedAt: sqliteTimestamp("updated_at")
		.notNull()
		.default(sql`(unixepoch() * 1000)`),
});

export type MjpSession = InferSelectModel<typeof mjpSessions>;

export const mjpSubmissionKind = ["complaint", "supplement"] as const;
export type MjpSubmissionKind = (typeof mjpSubmissionKind)[number];

export const mjpSubmissionStatus = ["prepared", "queued", "sending", "sent", "failed", "paused", "discarded"] as const;
export type MjpSubmissionStatus = (typeof mjpSubmissionStatus)[number];

/** An immutable reference to the files shown for approval. One row per filing, one blob per unique document. */
export type FilingDocument = { kind: MjpPdfKind; fileName: string; sha256: string; artifactId: string };
export type ApprovedFiling = {
	parentFiling?: string;
	reportId: string;
	authorityId: string;
	readerSafeId: string;
	subject: string;
	caseReference: string | null;
	caseReferenceSource?: "inherited" | "override";
	kind: MjpSubmissionKind;
	sites: Array<{ url: string; memberKeys: string[]; newlyReported: boolean }>;
	documents: FilingDocument[];
	sha256: string;
};

/**
 * One operator-approved criminal referral (Strafanzeige or Nachtrag) filed or
 * queued for filing via Mein Justizpostfach (or recorded manually under Option A).
 */
export const mjpSubmissions = sqliteTable(
	"mjp_submissions",
	{
		id: sqliteBigint("id").primaryKey(),
		campaignId: sqliteBigint("campaign_id")
			.notNull()
			.references(() => campaigns.id, { onDelete: "cascade" }),
		authorityId: text("authority_id").notNull(),
		authorityName: text("authority_name").notNull(),
		readerSafeId: text("reader_safe_id"),
		kind: text("kind", { enum: mjpSubmissionKind }).notNull(),
		subject: text("subject").notNull(),
		messageUuid: text("message_uuid"),
		status: text("status", { enum: mjpSubmissionStatus }).notNull().default("queued"),
		/** Remote MJP sentStatus (`SENDING` | `SENT` | `FAILED`) or `MANUAL` for Option A. */
		remoteStatus: text("remote_status"),
		caseReference: text("case_reference"),
		attachmentNames: text("attachment_names", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
		approvedFiling: text("approved_filing", { mode: "json" }).$type<ApprovedFiling>(),
		/** A dispatcher must still own its claim when it crosses the send boundary. */
		dispatchToken: text("dispatch_token"),
		/** Campaign member keys covered by this filing, for supplement diffing. */
		memberKeys: text("member_keys", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
		siteCount: sqliteInteger("site_count").notNull().default(0),
		receiptMeta: text("receipt_meta", { mode: "json" }).$type<Record<string, unknown>>(),
		sentAt: sqliteTimestamp("sent_at"),
		lastSyncedAt: sqliteTimestamp("last_synced_at"),
		lastError: text("last_error"),
		createdAt: sqliteTimestamp("created_at")
			.notNull()
			.default(sql`(unixepoch() * 1000)`),
		updatedAt: sqliteTimestamp("updated_at")
			.notNull()
			.default(sql`(unixepoch() * 1000)`),
	},
	(table) => [
		index("mjp_submissions_campaign_created_idx").on(table.campaignId, table.createdAt),
		index("mjp_submissions_status_idx").on(table.status),
		index("mjp_submissions_message_uuid_idx").on(table.messageUuid),
	],
);

export type MjpSubmission = InferSelectModel<typeof mjpSubmissions>;
