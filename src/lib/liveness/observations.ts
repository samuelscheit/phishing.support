import type { AbuseEvent } from "../abuse/schema";
import { contentVerificationsOf, stillAbusive } from "./content";
import { hostMovesOf } from "./moves";
import { observedProtection } from "./protection";
import { siteCheckStates, type SiteCheck, type SiteCheckState } from "./schema";

/** The public facts from a check. A response alone says nothing about the content. */
export type SiteObservation = {
	state: SiteCheckState;
	checkedAt: Date;
	content?: "harmful" | "replaced";
};

/** Combine checks with the content evidence recorded independently between them. */
export function siteObservations(
	targetId: bigint,
	checks: readonly Pick<SiteCheck, "state" | "checkedAt">[],
	events: readonly Pick<AbuseEvent, "eventType" | "targetId" | "data">[],
): SiteObservation[] {
	const byTime = new Map<number, SiteObservation>();
	for (const { state, checkedAt } of checks) byTime.set(checkedAt.getTime(), { state, checkedAt });
	// A move verification is stored on the move itself, without a second content event.
	for (const move of hostMovesOf(events)) {
		if (move.targetId !== String(targetId) || move.content !== "served") continue;
		const checkedAt = new Date(move.at);
		const state = siteCheckStates.find((state) => state === move.evidence.state);
		if (!Number.isFinite(checkedAt.getTime()) || !state) continue;
		byTime.set(checkedAt.getTime(), { state, checkedAt, content: "harmful" });
	}
	for (const verification of contentVerificationsOf(events, targetId)) {
		const { state, verdict } = verification;
		const checkedAt = new Date(verification.checkedAt);
		if (!Number.isFinite(checkedAt.getTime()) || !siteCheckStates.includes(state)) continue;
		const content = stillAbusive(verification) ? "harmful" : verdict === "not_malicious" ? "replaced" : undefined;
		if (!content && byTime.has(checkedAt.getTime())) continue;
		byTime.set(checkedAt.getTime(), { state, checkedAt, ...(content ? { content } : {}) });
	}
	return [...byTime.values()].sort((a, b) => a.checkedAt.getTime() - b.checkedAt.getTime());
}

/**
 * Repeat checks of the same episode keep the original timestamp. Only positive
 * evidence of harmful content after an observed removal can start a recurrence,
 * and only observed protection or benign replacement ends it.
 */
export function siteHistory(observations: readonly SiteObservation[]) {
	let firstDownAt: Date | undefined;
	let removalAt: Date | undefined;
	let recurrenceAt: Date | undefined;
	for (const check of observations) {
		const protection = observedProtection(check.state);
		if (protection === "taken_down") {
			firstDownAt ??= check.checkedAt;
			removalAt ??= check.checkedAt;
			recurrenceAt = undefined;
		} else if (protection || check.content === "replaced") {
			recurrenceAt = undefined;
		} else if (check.content === "harmful" && firstDownAt) {
			removalAt = undefined;
			recurrenceAt ??= check.checkedAt;
		}
	}
	const latestCheck = observations.at(-1) ?? null;
	return {
		latestCheck,
		...(firstDownAt ? { firstDownAt } : {}),
		...(removalAt && latestCheck && observedProtection(latestCheck.state) === "taken_down" ? { confirmedRemovalAt: removalAt } : {}),
		...(recurrenceAt ? { confirmedRecurrenceAt: recurrenceAt } : {}),
	};
}

/** A later response alone cannot establish that the previously removed threat returned. */
export function afterDelivery(checks: readonly SiteObservation[], sentAt: Date, withdrawnAt?: Date) {
	const prior = checks.findLast((check) => check.checkedAt <= sentAt
		&& (check.content === "harmful" || observedProtection(check.state) === "taken_down"));
	return {
		alreadyRemoved: !!prior && observedProtection(prior.state) === "taken_down",
		later: checks.filter((check) => check.checkedAt > sentAt && (!withdrawnAt || check.checkedAt < withdrawnAt)),
	};
}
