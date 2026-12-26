import { getDb, type DbExecutor } from "../../db";
import { utcDate } from "../../util/date_time";
import { PAGE_SIZE, pageOf } from "../views";
import { deliveredContacts } from "./history";
import { withObservations } from "./observations";
import { comparePeriods } from "./pilot";
import { withEvidence } from "./supplied";
import { topicCounts } from "./topics";

export type FeedbackParams = Record<string, string | string[] | undefined>;
export type FeedbackReview = Awaited<ReturnType<typeof getProviderFeedback>>;
export type SelectedGroup = NonNullable<FeedbackReview["selected"]>;

/** One comparable group per provider, role, filing channel, target type and allegation. */
function reviewOf(db: DbExecutor, params: FeedbackParams, now: Date) {
	const groupsById = Map.groupBy(deliveredContacts(db, now), (contact) => contact.group.id);
	const groups = [...groupsById.values()].map((contacts) => ({
		...contacts[0]!.group,
		deliveries: contacts.length,
		requests: contacts.filter((contact) => contact.requestedAt).length,
		withdrawals: new Set(contacts.filter((contact) => contact.withdrawnAt).map((contact) => contact.reportId)).size,
	})).sort((a, b) => b.requests - a.requests || b.deliveries - a.deliveries || a.id.localeCompare(b.id));
	const group = params.group ? groups.find((candidate) => candidate.id === params.group) : groups[0];
	if (!group) return { groups, selected: undefined };
	const contacts = withObservations(db, groupsById.get(group.id)!, now);
	const topics = topicCounts(contacts);
	const pilot = comparePeriods(contacts, now, params.change);

	// Browsing a topic or a subset of cases must never condition the comparison on the outcome.
	const period = pilot.change && (params.period === "before" || params.period === "after") ? params.period : "all";
	const show = params.show === "requested" || params.show === "no-request" || params.show === "withdrawn"
		? params.show : topics.find((row) => row.topic === params.show)?.topic ?? "all";
	const matches = contacts.filter((entry) => {
		if (period !== "all" && (utcDate(entry.sentAt) < pilot.change!) !== (period === "before")) return false;
		switch (show) {
			case "all": return true;
			case "requested": return !!entry.requestedAt;
			case "no-request": return !entry.requestedAt;
			case "withdrawn": return !!entry.withdrawnAt;
			default: return entry.topics.includes(show);
		}
	}).sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime() || Number(b.routeId - a.routeId));
	const pageCount = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
	const page = Math.min(pageOf(params.page), pageCount);
	const cases = withEvidence(db, matches.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), now);
	return { groups, selected: { group, topics, ...pilot, period, show, page, pageCount, total: matches.length, cases } };
}

/** One read snapshot, including the correspondence and site checks used by the comparison. */
export async function getProviderFeedback(params: FeedbackParams, now = new Date()) {
	const db = await getDb();
	return db.transaction((tx) => reviewOf(tx, params, now));
}
