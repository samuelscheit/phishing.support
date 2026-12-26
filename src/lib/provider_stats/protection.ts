import { observedProtection } from "../liveness/protection";
import type { SiteObservation } from "../liveness/observations";
import { HOUR_MS } from "../util/date_time";

/** Inclusive windows around the checks scheduled a day and a week after the first report. */
export const DAY_ONE_HOURS = [24, 30] as const;
export const DAY_SEVEN_HOURS = [168, 192] as const;

const counts = () => ({ removed: 0, warnings: 0, disabled: 0, outages: 0, harmful: 0, unknown: 0 });

function countObservation(summary: ReturnType<typeof counts>, check?: SiteObservation) {
	const state = check && observedProtection(check.state);
	if (state === "taken_down") summary.removed++;
	else if (state === "warning") summary.warnings++;
	else if (state === "disabled") summary.disabled++;
	else if (state === "outage") summary.outages++;
	else if (check?.content === "harmful") summary.harmful++;
	else summary.unknown++;
	return Boolean(state);
}

/**
 * One primary report per incident, irrespective of how many cases joined or
 * providers received it. Missing observations stay in the denominator.
 */
export function protectionOf(
	incidents: readonly { reportedAt: Date; targetId: bigint }[],
	observations: ReadonlyMap<bigint, readonly SiteObservation[]>,
	now: Date,
) {
	const results = { incidents: 0, waiting: 0, verified: 0, unknown: 0, recurrences: 0, harmful: 0, dayOne: counts(), daySeven: counts() };
	for (const { reportedAt, targetId } of incidents) {
		const start = reportedAt.getTime();
		if (start + DAY_SEVEN_HOURS[1] * HOUR_MS > now.getTime()) {
			results.waiting++;
			continue;
		}
		results.incidents++;
		const timeline = observations.get(targetId) ?? [];
		const inWindow = ([from, to]: readonly [number, number]) => timeline.findLast(({ checkedAt }) => {
			const elapsed = checkedAt.getTime() - start;
			return elapsed >= from * HOUR_MS && elapsed <= to * HOUR_MS;
		});
		const first = inWindow(DAY_ONE_HOURS);
		const last = inWindow(DAY_SEVEN_HOURS);
		const protectedEarly = countObservation(results.dayOne, first);
		const protectedLate = countObservation(results.daySeven, last);
		if (!first || !last) results.unknown++;
		else if (first.content === "harmful" || last.content === "harmful") results.harmful++;
		else if (!protectedEarly || !protectedLate) results.unknown++;
		else if (timeline.some((entry) => entry.content === "harmful" && entry.checkedAt > first.checkedAt && entry.checkedAt < last.checkedAt)) results.recurrences++;
		else results.verified++;
	}
	return results;
}

export type ProtectionMetrics = ReturnType<typeof protectionOf>;
