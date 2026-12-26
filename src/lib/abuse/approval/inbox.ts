import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";

import { getDb } from "../../db";
import { distributionOf } from "../../provider_stats/aggregate";
import { AUTHORITIES } from "../../referral/authorities";
import { filingSummaries, type FilingSummary } from "../../referral/filing";
import { DAY_MS, MINUTE_MS, minutesBetween } from "../../util/date_time";
import { ESCALATION_STEP_RESOLVED_EVENT } from "../escalation/ladder";
import { openEscalationSteps, upcomingEscalationSteps, type OpenEscalationStep, type UpcomingEscalationStep } from "../escalation/manual";
import { groupOpenSteps } from "../escalation/step_groups";
import { listPendingCorrections, type PendingCorrection } from "../retraction/progress";
import { abuseEvents, abuseReports } from "../schema";
import { ANSWER_APPROVED, PROVIDER_TASK_REVIEWED } from "./questions";
import { listDraftedMails, type DraftedMailView } from "./drafted_mail";
import { listMalwareProofHolds, type MalwareProofHoldView } from "./malware_proof";
import { listOwnershipReviews, type OwnershipReviewView } from "./ownership";
import { listProviderTasks, type ProviderTask } from "./provider_tasks";

export type AuthorityDecision = FilingSummary & { id: string; name: string; href: string };
export type OperatorTask = { key: string; at: string; target: string; caseHref: string } & (
	| { kind: "correction"; correction: PendingCorrection }
	| { kind: "provider"; route: ProviderTask }
	| { kind: "ownership"; ownership: OwnershipReviewView }
	| { kind: "malware"; hold: MalwareProofHoldView }
	| { kind: "mail"; mail: DraftedMailView }
	| { kind: "manual"; step: OpenEscalationStep }
	| { kind: "referral"; steps: OpenEscalationStep[]; campaignId?: string; authorities: AuthorityDecision[] }
);

export type OperatorInbox = {
	now: string;
	tasks: OperatorTask[];
	/** Work with a future automatic attempt has its own view and no human waiting time. */
	scheduled: UpcomingEscalationStep[];
	checks: MalwareProofHoldView[];
	metrics: { oldestAt?: string; decisions: number; medianMinutes?: number; providerReview?: { cases: number; minutesPerCase: number } };
};

async function decisionsThisWeek(now: Date) {
	const db = await getDb();
	const rows = db.select({
		data: abuseEvents.data, at: abuseEvents.createdAt, reportId: abuseReports.id,
		submissionId: abuseReports.submissionId, campaignId: abuseReports.campaignId,
	}).from(abuseEvents)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseEvents.reportId))
		.where(and(inArray(abuseEvents.eventType, [PROVIDER_TASK_REVIEWED, ANSWER_APPROVED, ESCALATION_STEP_RESOLVED_EVENT, "route.status_changed"]),
			gte(abuseEvents.createdAt, new Date(now.getTime() - 7 * DAY_MS)), lte(abuseEvents.createdAt, now),
			sql`json_type(${abuseEvents.data}, '$.openedAt') = 'text'`,
		)).all();
	const times: number[] = [];
	const timedCases = new Set<string>();
	let active = 0;
	for (const { data, at, reportId, submissionId, campaignId } of rows) {
		const opened = Date.parse(String(data.openedAt));
		if (!Number.isFinite(opened) || opened > at.getTime()) continue;
		times.push(minutesBetween(opened, at));
		if (typeof data.activeMs !== "number" || data.activeMs < 0 || !Number.isSafeInteger(data.activeMs)) continue;
		active += Math.min(data.activeMs, at.getTime() - opened);
		timedCases.add(submissionId ? `case:${submissionId}` : campaignId ? `campaign:${campaignId}` : `report:${reportId}`);
	}
	const { count, median } = distributionOf(times);
	const cases = timedCases.size;
	return { decisions: count, medianMinutes: median,
		...(cases ? { providerReview: { cases, minutesPerCase: Math.round(active / MINUTE_MS / cases * 10) / 10 } } : {}) };
}

async function manualTasks(): Promise<OperatorTask[]> {
	const groups = groupOpenSteps(await openEscalationSteps());
	const ids = groups.flatMap(({ steps }) => steps[0]?.campaignId ? [BigInt(steps[0].campaignId)] : []);
	const summaries = await filingSummaries(ids);
	return groups.map(({ key, steps }) => {
		const step = steps[0]!;
		const common = { key, at: step.at, target: step.target, caseHref: step.caseHref };
		if (step.kind !== "decision") return { ...common, kind: "manual", step };
		const { campaignId } = step;
		const byAuthority = campaignId ? summaries.get(BigInt(campaignId)) : undefined;
		const authorities = AUTHORITIES.flatMap(({ id, name, channel }) => {
			const summary = byAuthority?.get(id);
			if (!summary) return [];
			const anchor = channel === "email" ? "mail-authority" : "authority";
			return [{ ...summary, id, name, href: `/operator/campaigns/${campaignId}#${anchor}-${id}` }];
		});
		authorities.sort((a, b) => Number(b.hasComplaint) - Number(a.hasComplaint) || b.reported - a.reported);
		return { ...common, kind: "referral", campaignId, steps, authorities, caseHref: campaignId ? `/operator/campaigns/${campaignId}#referral` : step.caseHref };
	});
}

const isCorrection = (task: OperatorTask) => task.kind === "correction" || (task.kind === "manual" && task.step.kind === "retraction");

/** Read the source records on each refresh. No separate task table can fall
 * behind a late provider receipt, a withdrawal or a campaign rebuild. */
export async function operatorInbox(now = new Date()): Promise<OperatorInbox> {
	const [tasks, routes, corrections, reviews, holds, mails, scheduled, metrics] = await Promise.all([
		manualTasks(), listProviderTasks(now), listPendingCorrections(), listOwnershipReviews(),
		listMalwareProofHolds(), listDraftedMails(), upcomingEscalationSteps(now), decisionsThisWeek(now),
	]);
	for (const route of routes) tasks.push({ kind: "provider", route, key: route.key, at: route.at, target: route.target, caseHref: route.caseHref });
	for (const correction of corrections) tasks.push({ kind: "correction", correction, key: `correction:${correction.routeId}`, at: correction.at, target: correction.target, caseHref: correction.caseHref });
	for (const ownership of reviews) tasks.push({ kind: "ownership", ownership, key: `ownership:${ownership.id}`, at: ownership.heldAt, target: ownership.url, caseHref: ownership.caseHref });
	for (const mail of mails) tasks.push({ kind: "mail", mail, key: `mail:${mail.routeId}`, at: mail.createdAt, target: mail.target || mail.recipientLabel, caseHref: mail.context.href });
	const checks: MalwareProofHoldView[] = [];
	for (const hold of holds) {
		if (hold.nextCheckAt) checks.push(hold);
		else tasks.push({ kind: "malware", hold, key: `proof:${hold.reportId}`, at: hold.heldAt, target: hold.target, caseHref: hold.caseHref });
	}
	const oldestAt = tasks.reduce<string | undefined>((min, task) => !min || min > task.at ? task.at : min, undefined);
	tasks.sort((a, b) => Number(isCorrection(b)) - Number(isCorrection(a)) || a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
	return { now: now.toISOString(), tasks, scheduled, checks, metrics: { ...metrics, oldestAt } };
}
