import { and, asc, eq, lte, min, ne, sql } from "drizzle-orm";

import { distinctProviderQuestions } from "../../abuse/approval/questions";
import { REPORT_RETRACTED_EVENT } from "../../abuse/retraction/events";
import { abuseEvents as events, abuseMailMessages as mail, abuseProviderRoutes as routes, abuseReports as reports, abuseTargets as targets } from "../../abuse/schema";
import type { DbExecutor } from "../../db";
import { organisationOf } from "../organisation";
import { roleOf } from "../role";
import { outcomeBeforeWithdrawal, routeEventFacts, wasDelivered } from "../route_outcome";
import { questionOf, topicsOf } from "./topics";

export type Contact = ReturnType<typeof deliveredContacts>[number];

const questionField = (column: typeof mail.subject | typeof mail.textBody | typeof mail.messageId) =>
	sql<string | null>`case when ${mail.classification} = 'needs_more_information' and ${mail.direction} = 'inbound' then ${column} end`;

/** Public statistics omit canceled cases. Here an explicit withdrawal stays in the original delivery cohort. */
export function deliveredContacts(db: DbExecutor, now: Date) {
	const contacts = db.select({
		routeId: routes.id, reportId: routes.reportId, targetId: routes.targetId, submissionId: reports.submissionId,
		providerRegistryKey: routes.providerRegistryKey, providerDisplayName: routes.providerDisplayName, verifiedEmail: routes.verifiedEmail,
		resolverProvenance: routes.resolverProvenance, routeType: routes.routeType, status: routes.status, createdAt: routes.createdAt,
		targetType: targets.targetType, allegation: reports.allegationCategory, reportStatus: reports.status,
	}).from(routes)
		.innerJoin(reports, eq(reports.id, routes.reportId))
		.innerJoin(targets, eq(targets.id, routes.targetId))
		.where(and(ne(routes.routeType, "manual_unroutable"), lte(routes.createdAt, now))).all();
	const withdrawals = new Map(db.select({ reportId: events.reportId, at: min(events.createdAt) }).from(events)
		.where(and(eq(events.eventType, REPORT_RETRACTED_EVENT), lte(events.createdAt, now)))
		.groupBy(events.reportId).all().map(({ reportId, at }) => [reportId, at!]));
	const messages = Map.groupBy(db.select({
		id: mail.id, routeId: mail.routeId, direction: mail.direction, kind: mail.kind, status: mail.status, classification: mail.classification,
		correlationKey: mail.correlationKey, occurredAt: mail.occurredAt,
		textBody: questionField(mail.textBody), subject: questionField(mail.subject), messageId: questionField(mail.messageId),
	}).from(mail).where(lte(mail.occurredAt, now)).orderBy(asc(mail.occurredAt), asc(mail.id)).all(), (row) => row.routeId);
	const changes = Map.groupBy(db.select({
		routeId: events.routeId, eventType: events.eventType, data: events.data, createdAt: events.createdAt,
	}).from(events).where(and(eq(events.eventType, "route.status_changed"), lte(events.createdAt, now))).orderBy(asc(events.createdAt), asc(events.id)).all(), (row) => row.routeId);

	return contacts.flatMap((route) => {
		const withdrawnAt = withdrawals.get(route.reportId);
		if (route.reportStatus === "canceled" && !withdrawnAt) return [];
		const thread = messages.get(route.routeId) ?? [];
		const requests = distinctProviderQuestions(thread.filter((row) => row.kind !== "bounce" && (!withdrawnAt || row.occurredAt <= withdrawnAt)))
			.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
		const unique = new Set(requests);
		const correspondence = thread.filter((row) => row.kind === "bounce" || row.classification !== "needs_more_information" || unique.has(row));
		const outcome = outcomeBeforeWithdrawal({ ...route, messages: correspondence, ...routeEventFacts(changes.get(route.routeId) ?? []) }, withdrawnAt);
		if (!outcome.sentAt || !wasDelivered(outcome.verdict)) return [];
		const organisation = organisationOf(route);
		const role = roleOf(route, route.targetType, organisation);
		const { routeId, reportId, targetId, submissionId, routeType: channel, targetType, allegation } = route;
		const id = [organisation.slug, role, channel, targetType, allegation].join(":");
		const questions = requests.map(questionOf);
		return [{
			group: { id, provider: organisation.name, role, channel, targetType, allegation, siteTarget: targetType === "domain" || targetType === "ip" },
			routeId, reportId, targetId, submissionId, sentAt: outcome.sentAt, verdict: outcome.verdict,
			decisionAt: outcome.decisionAt, requestedAt: questions[0]?.at, questions, topics: topicsOf(questions), withdrawnAt,
		}];
	});
}
