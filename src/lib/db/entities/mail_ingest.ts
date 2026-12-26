import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, type DbExecutor } from "../index";
import { mailIngest, mailIngestItems, type MailIngestRoute } from "../schema";
import { generateId } from "../ids";

type IntakeItem = typeof mailIngestItems.$inferInsert;
type MailboxMessage = Pick<IntakeItem, "mailbox" | "uidValidity" | "uid">;
type Message = MailboxMessage & { messageId?: string };

function messageWhere(key: MailboxMessage) {
	return and(eq(mailIngest.mailbox, key.mailbox), eq(mailIngest.uidValidity, key.uidValidity), eq(mailIngest.uid, key.uid));
}

/** Only a finished attempt counts. Neither a late failure nor a second listener can reopen a terminal UID. */
async function recordAttempt(
	{ mailbox, uidValidity, uid, messageId, route, reason }: Message & { route: MailIngestRoute; reason?: string },
	state: "starting" | "failed" | "terminal",
) {
	const db = await getDb();
	const now = new Date();
	const attempts = state === "starting" ? 0 : 1;
	const values = { messageId, reason, terminal: state === "terminal", processedAt: now, updatedAt: now };
	db.insert(mailIngest).values({
		id: generateId(), mailbox, uidValidity, uid, route, attempts, createdAt: now, ...values,
	}).onConflictDoUpdate({
		target: [mailIngest.mailbox, mailIngest.uidValidity, mailIngest.uid],
		setWhere: eq(mailIngest.terminal, false),
		set: {
			...values,
			// A later failure before routing (e.g. missing FETCH source) cannot erase an intake already started.
			...(route === "failed" ? {} : { route }),
			attempts: sql`${mailIngest.attempts} + ${attempts}`,
		},
	}).run();
}

export class MailIngestEntity {
	/** Positions belong to a message. Equal content in different positions can resolve to the same case. */
	static async items(key: MailboxMessage) {
		const db = await getDb();
		return db.select({ itemIndex: mailIngestItems.itemIndex, submissionId: mailIngestItems.submissionId })
			.from(mailIngestItems).where(and(
				eq(mailIngestItems.mailbox, key.mailbox),
				eq(mailIngestItems.uidValidity, key.uidValidity),
				eq(mailIngestItems.uid, key.uid),
			)).orderBy(mailIngestItems.itemIndex);
	}

	static recordItemIn(tx: DbExecutor, item: IntakeItem) {
		tx.insert(mailIngestItems).values(item).onConflictDoNothing().run();
	}

	/** Remember that this message was unread when intake began, even if the first item never commits. */
	static beginIntake(key: Message) {
		return recordAttempt({ ...key, route: "intake" }, "starting");
	}

	static recordTerminal(params: Message & { route: Exclude<MailIngestRoute, "failed">; reason?: string }) {
		return recordAttempt(params, "terminal");
	}

	static recordFailure(params: Message & { reason: string; intake: boolean }) {
		return recordAttempt({ ...params, route: params.intake ? "intake" : "failed" }, "failed");
	}

	static async get(key: MailboxMessage) {
		const db = await getDb();
		return db.select().from(mailIngest).where(messageWhere(key)).get();
	}

	/** The UIDs of a mailbox's messages already handled for good: the listener never downloads them again. */
	static async terminalUids(params: Pick<MailboxMessage, "mailbox" | "uidValidity">): Promise<Set<number>> {
		const db = await getDb();
		const rows = await db.select({ uid: mailIngest.uid }).from(mailIngest)
			.where(and(eq(mailIngest.mailbox, params.mailbox), eq(mailIngest.uidValidity, params.uidValidity), eq(mailIngest.terminal, true)));
		return new Set(rows.map((row) => row.uid));
	}

	/** Forget only an ignored message an earlier release could not match. Keep every accepted reply and intake. */
	static async reopenIgnored(params: MailboxMessage & { reasons: readonly string[] }) {
		const db = await getDb();
		return db.delete(mailIngest).where(and(
			messageWhere(params), eq(mailIngest.terminal, true), eq(mailIngest.route, "ignored"), inArray(mailIngest.reason, [...params.reasons]),
		)).returning().get();
	}
}
