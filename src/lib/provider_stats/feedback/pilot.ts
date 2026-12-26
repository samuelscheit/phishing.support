import { DAY_MS, utcDate } from "../../util/date_time";
import { distributionOf, LOW_DATA_THRESHOLD } from "../aggregate";
import type { withObservations } from "./observations";
import { topicsOf, type RequestTopic } from "./topics";

type Cases = ReturnType<typeof withObservations>;
const FOLLOW_UP_MS = 7 * DAY_MS;

/** Give each delivery the same follow-up. Unchecked sites remain in the base and outside the timing sample. */
function summarize(period: "all" | "before" | "after", cases: Cases, now: Date) {
	const timings: number[] = [];
	// Deliveries are the base of the rate. Multiple routes for one report do not make a larger sample.
	const reports = new Set<bigint>(), timedReports = new Set<bigint>(), withdrawals = new Set<bigint>();
	const topicRequests: Partial<Record<RequestTopic, number>> = {};
	let delivered = 0, requests = 0, checked = 0;
	for (const entry of cases) {
		const end = entry.sentAt.getTime() + FOLLOW_UP_MS;
		if (end > now.getTime()) continue;
		delivered++;
		reports.add(entry.reportId);
		const observed = (date: Date | undefined) => date !== undefined && date.getTime() <= end;
		if (observed(entry.requestedAt)) requests++;
		const topics = topicsOf(entry.questions.filter((question) => observed(question.at)));
		for (const topic of topics) topicRequests[topic] = (topicRequests[topic] ?? 0) + 1;
		if (observed(entry.firstCheckAt)) checked++;
		if (observed(entry.withdrawnAt)) withdrawals.add(entry.reportId);
		else if (observed(entry.removedAt) && entry.removalMinutes !== undefined) {
			timings.push(entry.removalMinutes);
			timedReports.add(entry.reportId);
		}
	}
	return {
		period, delivered, waiting: cases.length - delivered, requests, topicRequests, checked, withdrawals: withdrawals.size, removed: timings.length,
		per100: reports.size >= LOW_DATA_THRESHOLD ? requests * 100 / delivered : undefined,
		medianMinutes: timedReports.size >= LOW_DATA_THRESHOLD ? distributionOf(timings).median : undefined,
	};
}

export function comparePeriods(cases: Cases, now: Date, value?: string | string[]) {
	const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value) : undefined;
	// Date normalizes February 30 and similar typos. Require the exact UTC day the operator entered.
	if (!date || !(date <= now) || utcDate(date) !== value) {
		return { invalidChange: Boolean(value), change: undefined, periods: [summarize("all", cases, now)] };
	}
	return {
		invalidChange: false, change: value,
		periods: [
			summarize("before", cases.filter((entry) => entry.sentAt < date), now),
			summarize("after", cases.filter((entry) => entry.sentAt >= date), now),
		],
	};
}
