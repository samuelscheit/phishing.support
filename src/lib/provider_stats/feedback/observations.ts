import { and, asc, inArray, lte } from "drizzle-orm";

import { abuseEvents } from "../../abuse/schema";
import type { DbExecutor } from "../../db";
import { CONTENT_VERIFIED_EVENT } from "../../liveness/content";
import { HOST_MOVED_EVENT } from "../../liveness/moves";
import { siteHistory, siteObservations, type SiteObservation } from "../../liveness/observations";
import { observedProtection } from "../../liveness/protection";
import { siteChecks } from "../../liveness/schema";
import { minutesBetween } from "../../util/date_time";
import type { Contact } from "./history";

/** Time to first observation, not an estimate of when the content disappeared or who removed it. */
export function withObservations(db: DbExecutor, contacts: readonly Contact[], now: Date) {
	const ids = [...new Set(contacts.filter((contact) => contact.group.siteTarget).map((contact) => contact.targetId))];
	const byTarget = new Map<bigint, SiteObservation[]>();
	// Bound the number of SQLite parameters even for the largest providers.
	for (let start = 0; start < ids.length; start += 500) {
		const batch = ids.slice(start, start + 500);
		const rows = db.select({ targetId: siteChecks.targetId, state: siteChecks.state, checkedAt: siteChecks.checkedAt })
			.from(siteChecks).where(and(inArray(siteChecks.targetId, batch), lte(siteChecks.checkedAt, now)))
			.orderBy(asc(siteChecks.targetId), asc(siteChecks.checkedAt), asc(siteChecks.id)).all();
		const events = db.select({ targetId: abuseEvents.targetId, eventType: abuseEvents.eventType, data: abuseEvents.data })
			.from(abuseEvents).where(and(inArray(abuseEvents.eventType, [CONTENT_VERIFIED_EVENT, HOST_MOVED_EVENT]),
				inArray(abuseEvents.targetId, batch), lte(abuseEvents.createdAt, now)))
			.orderBy(asc(abuseEvents.createdAt), asc(abuseEvents.id)).all();
		const visits = Map.groupBy(rows, (row) => row.targetId);
		const verifications = Map.groupBy(events, (row) => row.targetId);
		for (const id of batch) {
			const observations = siteObservations(id, visits.get(id) ?? [], verifications.get(id) ?? []);
			byTarget.set(id, observations.filter((row) => row.checkedAt <= now));
		}
	}
	return contacts.map((contact) => {
		const { sentAt, withdrawnAt } = contact;
		const checks = byTarget.get(contact.targetId) ?? [];
		// A later HTTP response alone does not establish that the previously removed threat returned.
		const prior = checks.findLast((check) => check.checkedAt <= sentAt
			&& (check.content === "harmful" || observedProtection(check.state) === "taken_down"));
		const alreadyRemoved = !!prior && observedProtection(prior.state) === "taken_down";
		const later = checks.filter((check) => check.checkedAt > sentAt && (!withdrawnAt || check.checkedAt < withdrawnAt));
		const history = siteHistory(later);
		const removedAt = alreadyRemoved ? undefined : history.firstDownAt;
		return {
			...contact, alreadyRemoved, firstCheckAt: later[0]?.checkedAt, latestCheck: history.latestCheck ?? undefined, removedAt,
			recurrenceAt: history.confirmedRecurrenceAt,
			removalMinutes: removedAt ? minutesBetween(sentAt, removedAt) : undefined,
		};
	});
}
