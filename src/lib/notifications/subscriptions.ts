import { and, count, eq, gt, isNull, lte, type SQL } from "drizzle-orm";

import { getDb, type Transaction } from "../db";
import { generateId } from "../db/ids";
import { submissions } from "../db/schema";
import type { Locale } from "../i18n/locale";
import { DAY_MS, HOUR_MS } from "../util/date_time";
import { sha256Hex } from "../util/hash";
import { caseNotifications, caseSubscriptions, notificationRequests as requests, type NotificationKind } from "./schema";

type SubscriptionRequest = {
	submissionId: bigint;
	email: string;
	locale: Locale;
	source: string;
	now?: Date;
};

export function enqueue(tx: Transaction, subscriptionId: bigint, kind: NotificationKind, now: Date) {
	tx.insert(caseNotifications).values({ id: generateId(), subscriptionId, kind, createdAt: now, dueAt: now }).run();
}

function withinBudget(tx: Transaction, submissionId: bigint, emailHash: string, sourceHash: string, now: Date) {
	const recent = gt(requests.requestedAt, new Date(now.getTime() - HOUR_MS));
	const byAddress = eq(requests.emailHash, emailHash);
	const byCase = eq(requests.submissionId, submissionId);
	const total = (...filters: SQL[]) => tx.select({ n: count() }).from(requests).where(and(...filters)).get()!.n;
	// Requests older than a day have already been purged. The source may be a
	// shared proxy, so independent address, case and deployment caps still apply.
	return total(byAddress, byCase) === 0 && total(byAddress) < 3
		&& total(recent, eq(requests.sourceHash, sourceHash)) < 5
		&& total(recent, byCase) < 25 && total(recent) < 200;
}

export function purgeExpired(tx: Transaction, now: Date) {
	tx.delete(requests).where(lte(requests.requestedAt, new Date(now.getTime() - DAY_MS))).run();
	tx.delete(caseSubscriptions).where(lte(caseSubscriptions.expiresAt, now)).run();
}

export async function requestCaseUpdates({ submissionId, email, locale, source, now = new Date() }: SubscriptionRequest): Promise<void> {
	const db = await getDb();
	// Plus tags share an abuse budget. Keep the actual mailbox intact for
	// verification and delivery, even on domains where tags are distinct.
	const emailHash = sha256Hex(email.replace(/^([^+@]+)\+[^@]*@/, "$1@"));
	const sourceHash = sha256Hex(source);
	db.transaction((tx) => {
		if (!tx.select({ id: submissions.id }).from(submissions).where(eq(submissions.id, submissionId)).get()) return;
		purgeExpired(tx, now);
		if (!withinBudget(tx, submissionId, emailHash, sourceHash, now)) return;
		const added = tx.insert(caseSubscriptions).values({
			id: generateId(), submissionId, email, locale, requestedAt: now, expiresAt: new Date(now.getTime() + DAY_MS),
		}).onConflictDoNothing({ target: [caseSubscriptions.submissionId, caseSubscriptions.email] })
			.returning({ id: caseSubscriptions.id }).get();
		if (!added) return;
		tx.insert(requests).values({ id: generateId(), submissionId, emailHash, sourceHash, requestedAt: now }).run();
		enqueue(tx, added.id, "confirm", now);
	}, { behavior: "immediate" });
}

export async function confirmCaseUpdates(token: string, now = new Date()): Promise<boolean> {
	const db = await getDb();
	return db.transaction((tx) => {
		const delivery = tx.select({ id: caseNotifications.subscriptionId }).from(caseNotifications)
			.where(eq(caseNotifications.confirmHash, sha256Hex(token))).get();
		if (!delivery) return false;
		const activated = tx.update(caseSubscriptions).set({
			verifiedAt: now, nextCheckAt: now, expiresAt: new Date(now.getTime() + 365 * DAY_MS),
		}).where(and(
			eq(caseSubscriptions.id, delivery.id), isNull(caseSubscriptions.verifiedAt), gt(caseSubscriptions.expiresAt, now),
		)).returning({ id: caseSubscriptions.id }).get();
		if (!activated) return false;
		tx.update(caseNotifications).set({ confirmHash: null }).where(eq(caseNotifications.subscriptionId, delivery.id)).run();
		return true;
	}, { behavior: "immediate" });
}

/** Unsubscribe is idempotent and removes the private address and all queued work together. */
export async function unsubscribeCaseUpdates(token: string): Promise<void> {
	const db = await getDb();
	const match = db.select({ id: caseNotifications.subscriptionId }).from(caseNotifications)
		.where(eq(caseNotifications.unsubscribeHash, sha256Hex(token)));
	db.delete(caseSubscriptions).where(eq(caseSubscriptions.id, match)).run();
}
