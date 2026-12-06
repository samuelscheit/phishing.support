import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../index";
import { mailIngest, type MailIngestRoute } from "../schema";
import { generateId } from "../ids";

export class MailIngestEntity {
    static async get(params: { mailbox: string; uidValidity: number; uid: number }) {
        const db = await getDb();
        const [row] = await db
            .select()
            .from(mailIngest)
            .where(and(eq(mailIngest.mailbox, params.mailbox), eq(mailIngest.uidValidity, params.uidValidity), eq(mailIngest.uid, params.uid)));
        return row;
    }

    /** The UIDs of a mailbox's messages already handled for good: the listener never downloads them again. */
    static async terminalUids(params: { mailbox: string; uidValidity: number }): Promise<Set<number>> {
        const db = await getDb();
        const rows = await db
            .select({ uid: mailIngest.uid })
            .from(mailIngest)
            .where(and(eq(mailIngest.mailbox, params.mailbox), eq(mailIngest.uidValidity, params.uidValidity), eq(mailIngest.terminal, true)));
        return new Set(rows.map((row) => row.uid));
    }

    static async recordTerminal(params: {
        mailbox: string;
        uidValidity: number;
        uid: number;
        messageId?: string;
        route: Exclude<MailIngestRoute, "failed">;
        reason?: string;
    }) {
        const db = await getDb();
        const timestamp = new Date();
        await db
            .insert(mailIngest)
            .values([
                {
                    id: generateId(),
                    mailbox: params.mailbox,
                    uidValidity: params.uidValidity,
                    uid: params.uid,
                    messageId: params.messageId,
                    route: params.route,
                    reason: params.reason,
                    attempts: 1,
                    terminal: true,
                    processedAt: timestamp,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                },
            ])
			.onConflictDoUpdate({
				target: [mailIngest.mailbox, mailIngest.uidValidity, mailIngest.uid],
				where: eq(mailIngest.terminal, false),
				set: {
					messageId: params.messageId,
					route: params.route,
					reason: params.reason,
					attempts: sql`${mailIngest.attempts} + 1`,
					terminal: true,
                    processedAt: timestamp,
                    updatedAt: timestamp,
                },
            });
    }

    /**
     * Forget a terminal "ignored" decision so the message is ingested again,
     * for mail an earlier release could not match. Returns the forgotten row;
     * any other ledger state (a stored reply, an intake) is kept.
     */
    static async reopenIgnored(params: { mailbox: string; uidValidity: number; uid: number; reasons: readonly string[] }) {
        const db = await getDb();
        const [row] = await db
            .delete(mailIngest)
            .where(and(
                eq(mailIngest.mailbox, params.mailbox),
                eq(mailIngest.uidValidity, params.uidValidity),
                eq(mailIngest.uid, params.uid),
                eq(mailIngest.terminal, true),
                eq(mailIngest.route, "ignored"),
                inArray(mailIngest.reason, [...params.reasons]),
            ))
            .returning();
        return row;
    }

    static async recordFailure(params: { mailbox: string; uidValidity: number; uid: number; messageId?: string; reason: string }) {
        const db = await getDb();
        const timestamp = new Date();
        await db
            .insert(mailIngest)
            .values([
                {
                    id: generateId(),
                    mailbox: params.mailbox,
                    uidValidity: params.uidValidity,
                    uid: params.uid,
                    messageId: params.messageId,
                    route: "failed",
                    reason: params.reason,
                    attempts: 1,
                    terminal: false,
                    processedAt: timestamp,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                },
            ])
			.onConflictDoUpdate({
				target: [mailIngest.mailbox, mailIngest.uidValidity, mailIngest.uid],
				where: eq(mailIngest.terminal, false),
				set: {
                    messageId: params.messageId,
                    route: "failed",
                    reason: params.reason,
                    attempts: sql`${mailIngest.attempts} + 1`,
                    terminal: false,
                    processedAt: timestamp,
                    updatedAt: timestamp,
                },
            });
    }
}
