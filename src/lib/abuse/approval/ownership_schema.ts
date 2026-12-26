import { type InferSelectModel, sql } from "drizzle-orm";
import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { submissions } from "../../db/schema";
import { sqliteBigint, sqliteInteger, sqliteTimestamp } from "../../db/sqlite_types";
import type { OwnershipEvidence } from "../../website/analysis/ownership_decision";

/** No provider work exists for this site until an operator approves the captured evidence. */
export const ownershipReviews = sqliteTable("ownership_reviews", {
	id: sqliteBigint("id").primaryKey(),
	submissionId: sqliteBigint("submission_id").notNull().references(() => submissions.id, { onDelete: "cascade" }),
	site: text("site").notNull(),
	status: text("status", { enum: ["checking", "operator", "approved", "reported", "cleared", "dismissed"] }).notNull(),
	evidence: text("evidence", { mode: "json" }).$type<OwnershipEvidence>().notNull(),
	attempts: sqliteInteger("attempts").notNull(),
	reason: text("reason").notNull(),
	heldAt: sqliteTimestamp("held_at").notNull(),
	updatedAt: sqliteTimestamp("updated_at").notNull(),
}, (table) => [
	index("ownership_reviews_status_held").on(table.status, table.heldAt),
	uniqueIndex("ownership_reviews_active").on(table.submissionId, table.site).where(sql`${table.status} in ('checking','operator','approved')`),
]);

export type OwnershipReview = InferSelectModel<typeof ownershipReviews>;
