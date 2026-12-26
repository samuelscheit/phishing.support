import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import { campaignMembers } from "../../campaign/schema";
import { getDb, type DbExecutor } from "../../db";
import { submissions } from "../../db/schema";
import { getReportsByIds } from "../../submissions/abuse_details";
import type { PlannedEscalationStep } from "../../submissions/planned_escalation";
import { nextPerTarget } from "../../submissions/report_view";
import { asRecord } from "../../util/values";
import { caseAvailability, latestSiteState } from "../approval/case_availability";
import { OperatorActionError } from "../approval/operator_error";
import { recordEvent } from "../persistence/shared";
import { reportHref } from "../report_href";
import { AbuseRepository } from "../repository";
import { abuseEvents, abuseReports, abuseTargets, type AbuseEvent } from "../schema";
import { RETRACTION_MANUAL_EVENT } from "../retraction/events";
import { ESCALATION_ADVANCED_EVENT, ESCALATION_EVENT, ESCALATION_STEP_RESOLVED_EVENT, escalates, escalationJobKey, isSkipped } from "./ladder";
import { pendingEscalationSteps } from "./policy";
import { escalationState, scheduleEscalation } from "./run";

/**
 * A step waiting for the operator:
 * - `icann_complaint`: the complaint against a gTLD registrar, filed by hand
 *   through ICANN's web form with the prepared text.
 * - `decision`: the ladder is done and the site is still up.
 * - `retraction`: a retracted case's report reached a provider that takes no
 *   message about a filed report; the operator withdraws it by hand with the
 *   prepared text (abuse/retraction).
 */
export type OpenEscalationStep = {
	eventId: string;
	campaignId?: string;
	kind: "icann_complaint" | "decision" | "retraction";
	reportId: string;
	target: string;
	at: string;
	/** The case page, or the report's own page for a report without a case (`reportHref`). */
	caseHref: string;
	formUrl?: string;
	registrar?: string;
	/** The provider a retraction goes to, and its address on record. */
	provider?: string;
	contact?: string;
	text?: string;
};

function stepOf(event: AbuseEvent): Omit<OpenEscalationStep, "eventId" | "reportId" | "target" | "at" | "caseHref"> | undefined {
	const data = asRecord(event.data);
	if (event.eventType === RETRACTION_MANUAL_EVENT) {
		return {
			kind: "retraction",
			...(typeof data?.provider === "string" ? { provider: data.provider } : {}),
			...(typeof data?.contact === "string" ? { contact: data.contact } : {}),
			...(typeof data?.text === "string" ? { text: data.text } : {}),
		};
	}
	if (event.eventType !== ESCALATION_EVENT || isSkipped(event)) return undefined;
	if (data?.step === "exhausted") return { kind: "decision" };
	const [icann] = Array.isArray(data?.manual) ? data.manual.map(asRecord) : [];
	if (data?.step !== "oversight" || icann?.kind !== "icann_complaint") return undefined;
	return {
		kind: "icann_complaint",
		...(typeof icann.formUrl === "string" ? { formUrl: icann.formUrl } : {}),
		...(typeof icann.registrar === "string" ? { registrar: icann.registrar } : {}),
		...(typeof icann.text === "string" ? { text: icann.text } : {}),
	};
}

/** Join current membership by both case and report so a redirect chain cannot
 * group its different sites under the wrong campaign. Read these same facts
 * under the write lock when someone acts on the displayed group. */
function manualSteps(db: DbExecutor, only?: bigint) {
	const resolution = alias(abuseEvents, "resolution");
	const settled = sql<boolean>`exists(select 1 from ${abuseEvents} as ${resolution}
		where ${resolution.reportId} = ${abuseEvents.reportId} and ${resolution.eventType} = ${ESCALATION_STEP_RESOLVED_EVENT}
		and json_extract(${resolution.data}, '$.eventId') = cast(${abuseEvents.id} as text))`.mapWith(Boolean);
	return db.select({
		event: abuseEvents, target: abuseTargets.normalizedTarget,
		report: { id: abuseReports.id, status: abuseReports.status, submissionId: abuseReports.submissionId },
		campaignId: campaignMembers.campaignId, submissionStatus: submissions.status, state: latestSiteState(abuseEvents.targetId), settled,
	}).from(abuseEvents)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseEvents.reportId))
		.leftJoin(abuseTargets, eq(abuseTargets.id, abuseEvents.targetId))
		.leftJoin(submissions, eq(submissions.id, abuseReports.submissionId))
		.leftJoin(campaignMembers, and(eq(campaignMembers.submissionId, abuseReports.submissionId), eq(campaignMembers.reportId, abuseEvents.reportId)))
		.where(and(inArray(abuseEvents.eventType, [ESCALATION_EVENT, RETRACTION_MANUAL_EVENT]), only !== undefined ? eq(abuseEvents.id, only) : undefined))
		.orderBy(asc(abuseEvents.createdAt), asc(abuseEvents.id)).all();
}

function manualStep(row: ReturnType<typeof manualSteps>[number]): OpenEscalationStep | undefined {
	const { event, report, campaignId } = row;
	const step = stepOf(event);
	if (!step || row.settled) return;
	if (step.kind !== "retraction" && !caseAvailability(report, row.submissionStatus, row.state).available) return;
	return {
		eventId: String(event.id), reportId: String(report.id), target: row.target ?? "",
		at: event.createdAt.toISOString(), caseHref: reportHref(report),
		...(step.kind === "decision" && campaignId != null ? { campaignId: String(campaignId) } : {}),
		...step,
	};
}

export async function openEscalationSteps(): Promise<OpenEscalationStep[]> {
	return manualSteps(await getDb()).flatMap((row) => manualStep(row) ?? []);
}

/** A step of the ladder still to come, as the operator's queue lists it; dates as ISO text for the page. */
export type UpcomingEscalationStep = Pick<PlannedEscalationStep, "key" | "step" | "advanced" | "due" | "to"> & {
	targetId: string;
	at: string;
	heldUntil?: string;
	target: string;
	/** The provider a route's step is about; none for a step of the whole site. */
	provider?: string;
	/** The case page, or the report's own page for a report without a case (`reportHref`). */
	caseHref: string;
};

/**
 * The next step of every route still on a ladder, and the next step of
 * every site, soonest first: what the escalation jobs will take next unless
 * the operator sends it now or skips it. Read from the case view, which
 * reads the ladder the jobs take the steps from (a canceled report has none).
 */
export async function upcomingEscalationSteps(now = new Date()): Promise<UpcomingEscalationStep[]> {
	const reports = await getReportsByIds(await AbuseRepository.listReportsWithQueuedJob("escalate_target"), now);
	const upcoming = reports.flatMap((report) => {
		const nearest = [
			...report.routes.flatMap((route) => route.escalation.slice(0, 1).map((step) => ({ step, provider: route.organisation as string | undefined }))),
			...nextPerTarget(report.siteEscalation).map((step) => ({ step, provider: undefined })),
		];
		return nearest.map(({ step, provider }): UpcomingEscalationStep => ({
			key: step.key,
			step: step.step,
			advanced: step.advanced,
			due: step.due,
			...(step.to ? { to: step.to } : {}),
			targetId: step.targetId.toString(),
			at: step.at.toISOString(),
			...(step.heldUntil ? { heldUntil: step.heldUntil.toISOString() } : {}),
			target: step.target,
			...(provider ? { provider } : {}),
			caseHref: reportHref(report),
		}));
	});
	return upcoming.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * The step of the target's ladder still to take under `key`, with the
 * target's escalation job. Refused for a target the job does not act on or
 * whose job is not queued (its site is down, its ladder ended: what the
 * operator's list shows neither), while the job runs (it read the ladder
 * before its check and takes what it read), and for a step taken, skipped
 * or no longer planned.
 */
async function pendingStep(targetId: bigint, key: string, now: Date) {
	const [target, job] = await Promise.all([AbuseRepository.getTarget(targetId), AbuseRepository.latestJobByDedupeKey(escalationJobKey(targetId))]);
	const report = target && await AbuseRepository.getReport(target.reportId);
	if (job?.status === "running") throw new OperatorActionError("This site's escalation is running right now; try again in a few minutes.");
	if (!target || !report || !escalates(report, target) || job?.status !== "queued") throw new OperatorActionError("This site is not on an escalation ladder (it is down, or its ladder ended); reload the page.");
	const { ladder } = await escalationState(target.reportId, targetId);
	const step = pendingEscalationSteps(ladder, now).find((candidate) => candidate.key === key);
	if (!step) throw new OperatorActionError("This step was taken or skipped already, or is no longer planned; reload the page.");
	return { owner: { reportId: target.reportId, targetId }, step, job };
}

/**
 * Take a planned step now instead of when it is due: a step not due yet, or
 * held, is recorded as brought forward (which lifts the hold), and the
 * target's escalation job is queued for now. A step already due with its job
 * due is going out already: refused, as the operator's list shows it "due".
 * The job still checks that the site serves the reported content before it
 * takes the step.
 */
export async function sendEscalationStepNow(targetId: bigint, key: string, now = new Date()): Promise<void> {
	const { owner, step, job } = await pendingStep(targetId, key, now);
	const due = step.at.getTime() <= now.getTime();
	if (due && job.nextAttemptAt.getTime() <= now.getTime()) throw new OperatorActionError("This step is due and goes out with the next run of its escalation; reload the page.");
	if (!due) await AbuseRepository.appendEvent({ ...owner, ...(step.routeId === undefined ? {} : { routeId: step.routeId }), eventType: ESCALATION_ADVANCED_EVENT, data: { level: step.level, step: step.step, at: now.toISOString() } });
	await scheduleEscalation(owner, now);
}

/** Leave a planned step out: it is recorded as taken (`skipped`), so the ladder moves on and the job never takes it. */
export async function skipEscalationStep(targetId: bigint, key: string, now = new Date()): Promise<void> {
	const { owner, step } = await pendingStep(targetId, key, now);
	await AbuseRepository.appendEvent({ ...owner, ...(step.routeId === undefined ? {} : { routeId: step.routeId }), eventType: ESCALATION_EVENT, data: { level: step.level, step: step.step, action: "skipped", skipped: true } });
	await scheduleEscalation(owner, now);
}

/** Settle a step only a person can take, once. */
export async function resolveEscalationStep(eventId: bigint, resolution: "filed" | "dismissed", campaignId?: string): Promise<void> {
	const db = await getDb();
	db.transaction((tx) => {
		const [row] = manualSteps(tx, eventId);
		if (row?.settled) throw new OperatorActionError("This step was settled already; reload the page.");
		const step = row && manualStep(row);
		if (!row || !step) throw new OperatorActionError("This is not a step waiting for you.");
		if (step.campaignId !== campaignId) throw new OperatorActionError("The campaign changed. Review its current sites before dismissing this step.");
		if (step.kind === "decision" && resolution === "filed") throw new OperatorActionError("Record a filing on the campaign itself.");
		const { event } = row;
		recordEvent(tx, {
			reportId: event.reportId,
			...(event.targetId === null ? {} : { targetId: event.targetId }),
			...(event.routeId === null ? {} : { routeId: event.routeId }),
			eventType: ESCALATION_STEP_RESOLVED_EVENT,
			data: { eventId: eventId.toString(), resolution, openedAt: step.at, ...(campaignId ? { campaignId } : {}) },
		});
	}, { behavior: "immediate" });
}
