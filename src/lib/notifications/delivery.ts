import { randomBytes } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, lte, ne } from "drizzle-orm";

import { smtpRejection } from "../abuse/mail/send";
import type { DbExecutor } from "../db";
import type { MailTransport } from "../mail/config";
import { raceTimeout } from "../util/async";
import { MINUTE_MS } from "../util/date_time";
import { sha256Hex } from "../util/hash";
import { notificationMessage } from "./message";
import { caseNotifications as deliveries, caseSubscriptions as subscriptions } from "./schema";

export type DeliveryOptions = {
	transport: MailTransport;
	from: string;
	returnPath?: string;
	sendTimeoutMs?: number;
	now?: Date;
};

const newToken = () => randomBytes(32).toString("base64url");
const retryDelays = [5 * MINUTE_MS, 30 * MINUTE_MS];

/** Confirmations are independent. Every milestone, including retries, requires a fresh observation. */
export async function deliverNext(db: DbExecutor, { transport, from, returnPath = from, now = new Date(), sendTimeoutMs = 30_000 }: DeliveryOptions, subscriptionId?: bigint) {
	const claimed = db.transaction((tx) => {
		const eligible = subscriptionId === undefined
			? and(eq(deliveries.kind, "confirm"), isNull(subscriptions.verifiedAt))
			: and(ne(deliveries.kind, "confirm"), isNotNull(subscriptions.verifiedAt), eq(subscriptions.id, subscriptionId));
		const next = tx.select({
			id: deliveries.id, kind: deliveries.kind, attempts: deliveries.attempts,
			email: subscriptions.email, locale: subscriptions.locale, submissionId: subscriptions.submissionId,
		}).from(deliveries).innerJoin(subscriptions, eq(subscriptions.id, deliveries.subscriptionId))
			.where(and(eligible, eq(deliveries.status, "queued"), lte(deliveries.dueAt, now), gt(subscriptions.expiresAt, now)))
			.orderBy(deliveries.dueAt, deliveries.id).get();
		if (!next) return;
		const confirm = next.kind === "confirm" ? newToken() : undefined;
		const unsubscribe = newToken();
		// Commit uncertainty before crossing the SMTP boundary. A crash here,
		// or after acceptance but before settlement, must never replay mail.
		tx.update(deliveries).set({
			status: "unknown", attemptedAt: now, attempts: next.attempts + 1,
			confirmHash: confirm ? sha256Hex(confirm) : null,
			unsubscribeHash: sha256Hex(unsubscribe),
		}).where(eq(deliveries.id, next.id)).run();
		return { ...next, confirm, unsubscribe };
	}, { behavior: "immediate" });
	if (!claimed) return false;
	try {
		await raceTimeout(transport.sendMail({
			from, to: claimed.email, envelope: { from: returnPath, to: [claimed.email] },
			...notificationMessage(claimed),
		}), sendTimeoutMs, () => new Error("Unconfirmed case update delivery"));
	} catch (error) {
		const rejection = smtpRejection(error);
		if (!rejection) return true;
		const delay = rejection === "temporary" && retryDelays[claimed.attempts];
		db.update(deliveries).set({
			confirmHash: null, unsubscribeHash: null,
			...(delay ? { status: "queued" as const, dueAt: new Date(now.getTime() + delay) } : { status: "failed" as const }),
		}).where(eq(deliveries.id, claimed.id)).run();
		return true;
	}
	db.update(deliveries).set({ status: "sent" }).where(eq(deliveries.id, claimed.id)).run();
	return true;
}
