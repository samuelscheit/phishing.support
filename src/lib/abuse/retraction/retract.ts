import { CampaignRepository } from "../../campaign/repository";
import { SubmissionsEntity } from "../../db/entities/submissions";
import type { Submission, SubmissionVerdictOverride } from "../../db/schema";
import { routeEventFacts, routeOutcomeOf, type RouteMessageFact } from "../../provider_stats/route_outcome";
import { errorText } from "../../util/error_text";
import { OperatorActionError } from "../approval/drafted_mail";
import { planRouteNotice, sendRouteNotice, type RouteNotice } from "../followup/route_notice";
import { abuseCaseTag } from "../mail/correlation";
import { abuseEmailCaseUrl } from "../mail/draft";
import type { sendAbuseEmailRoute } from "../mail/send";
import { withdrawRetractedCases } from "../persistence/retraction";
import { getProviderSubmissionProvider } from "../providers";
import { AbuseRepository } from "../repository";
import type { AbuseEvent, AbuseMailMessage, AbuseProviderRoute, AbuseProviderRun, AbuseReport, AbuseRunStatus, AbuseTarget, JobType } from "../schema";
import { JOB_POLICY } from "../worker/jobs";
import { RETRACTION_FAILED_EVENT, RETRACTION_MANUAL_EVENT, RETRACTION_SENT_EVENT, retractionKey } from "./events";
import { retractionNotice, retractionSubject } from "./notice";

/** Longest reason kept: it is quoted in every retraction message and on the case page. */
const MAX_REASON = 2_000;
/** A run in these states may have crossed its provider's boundary: its route is treated as delivered. */
const MAY_HAVE_REACHED: ReadonlySet<AbuseRunStatus> = new Set(["task_started", "submission_started", "delivered", "completed", "unknown_external_state"]);
/** A case being analyzed would write its own verdict over the retraction. */
const BUSY: ReadonlySet<Submission["status"]> = new Set(["queued", "running"]);

/**
 * What a retraction did, or would do in a dry run, on one route:
 * - `canceled`: it never reached the provider; it never will (now or before).
 * - `in_flight`: its job is running and may be reaching the provider; run the retraction again once it settled.
 * - `retraction_sent` / `would_send`: the provider was told (would be told) through the route's own channel.
 * - `already_retracted`: an earlier run told it, or its message may be in flight.
 * - `manual_step`: no channel takes the message; the operator withdraws it by hand (an open step on the approvals page).
 * - `failed`: telling it failed; recorded, and tried again by the next run.
 */
export type RouteRetraction = {
	routeId: string;
	reportId: string;
	provider: string;
	target: string;
	action: "canceled" | "in_flight" | "retraction_sent" | "would_send" | "already_retracted" | "manual_step" | "failed";
	to?: string;
	subject?: string;
	error?: string;
	/** The message, in a dry run and for a manual step. */
	text?: string;
};

export type RetractionOutcome = {
	submissionId: string;
	dryRun: boolean;
	verdict: SubmissionVerdictOverride;
	/** The cases retracted: the case and the hosts of its site group collected into its reports. */
	cases: string[];
	/** Its reports, all canceled. */
	reports: string[];
	routes: RouteRetraction[];
	/** The campaigns its sites were members of; each is regrouped without them. */
	campaigns: string[];
	/** Other cases' reports this case joined: they stand on those cases' own verdicts; retract those cases if they are wrong too. */
	joinedReports: string[];
};

export type RetractionDependencies = {
	send?: typeof sendAbuseEmailRoute;
	providerFor?: typeof getProviderSubmissionProvider;
	now?: () => Date;
};

type RouteContext = {
	report: AbuseReport;
	target: AbuseTarget | undefined;
	route: AbuseProviderRoute;
	runs: AbuseProviderRun[];
	messages: AbuseMailMessage[];
	events: AbuseEvent[];
};

/**
 * Whether a route's report may have reached its provider: what its record
 * shows it delivered (provider stats' reading: a report sent, a filing, an
 * answer), or a run that may have crossed the provider's boundary. Such a
 * route is told; any other is canceled.
 */
function mayHaveReached({ route, runs, messages, events }: RouteContext): boolean {
	const outcome = routeOutcomeOf({
		routeType: route.routeType,
		status: route.status,
		createdAt: route.createdAt,
		...routeEventFacts(events.filter((event) => event.routeId === route.id)),
		messages: messages.filter((message) => message.routeId === route.id && !message.correlationKey?.startsWith("retraction:")) as RouteMessageFact[],
	});
	return outcome.sentAt !== undefined || route.status === "unknown_external_state" || runs.some((run) => run.routeId === route.id && MAY_HAVE_REACHED.has(run.executionStatus));
}

function retractionNoticeOf(context: RouteContext, reason: string, providerFor: typeof getProviderSubmissionProvider): RouteNotice {
	const { report, target, route, runs } = context;
	const domain = target?.normalizedTarget ?? route.providerDisplayName;
	const facts = {
		url: target?.observedUrls[0] ?? `https://${domain}/`,
		domain,
		reason,
		tag: abuseCaseTag(report.id),
		...(abuseEmailCaseUrl(report.submissionId) ? { caseUrl: abuseEmailCaseUrl(report.submissionId)! } : {}),
	};
	const addressee = route.routeType === "provider_submission" ? providerFor(route.providerRegistryKey)?.decisionFollowUp?.addressee : undefined;
	const reference = runs.find((run) => run.routeId === route.id && run.confirmationId)?.confirmationId ?? undefined;
	return {
		body: retractionNotice({ organisation: route.providerDisplayName, ...(addressee ? { addressee } : {}), ...(reference ? { reference } : {}), facts }),
		attachments: [],
		correlationKey: retractionKey(route.id),
		subject: (receipt) => retractionSubject(facts, receipt),
	};
}

function validReason(reason: string): string {
	const trimmed = reason.replace(/\s+/g, " ").trim();
	if (!trimmed) throw new OperatorActionError("Say why the case is a false positive: whose site it is and how you know.");
	if (trimmed.length > MAX_REASON) throw new OperatorActionError(`The reason is ${trimmed.length} characters long; keep it under ${MAX_REASON}.`);
	return trimmed;
}

/** The hosts of the case's site group collected into its reports: they stand on its verdict and fall with it. */
async function collectedCases(reports: readonly AbuseReport[]): Promise<Submission[]> {
	const cases: Submission[] = [];
	for (const report of reports) {
		for (const submissionId of await AbuseRepository.listJoinedCases(report.id)) {
			const joined = await SubmissionsEntity.get(submissionId);
			const collected = joined?.data.kind === "website" ? joined.data.website.collected : undefined;
			if (joined && (joined.status === "collected" || joined.status === "retracted") && collected?.reason === "sibling_reported" && collected.reportId === report.id.toString()) cases.push(joined);
		}
	}
	return cases;
}

async function routeContexts(reports: readonly AbuseReport[]): Promise<RouteContext[]> {
	const contexts: RouteContext[] = [];
	for (const report of reports) {
		const [targets, routes, runs, messages, events] = await Promise.all([
			AbuseRepository.listTargets(report.id),
			AbuseRepository.listRoutes(report.id),
			AbuseRepository.listProviderRunsForReport(report.id),
			AbuseRepository.listMailForReport(report.id),
			AbuseRepository.listEvents(report.id),
		]);
		for (const route of routes) contexts.push({ report, target: targets.find((target) => target.id === route.targetId), route, runs, messages, events });
	}
	return contexts;
}

const describe = ({ report, target, route }: RouteContext) => ({ routeId: route.id.toString(), reportId: report.id.toString(), provider: route.providerDisplayName, target: target?.normalizedTarget ?? "" });

/**
 * Retract a case an operator found to be a false positive, after its reports
 * went out:
 *
 * 1. The case, and every host of its site group collected into its reports,
 *    takes the operator's verdict (benign, the reason, when) and the status
 *    `retracted`, which every page, card, list and sitemap shows instead of
 *    the analysis' verdict.
 * 2. Its reports are canceled: their waiting jobs are dropped, and any job
 *    queued for them later is skipped when claimed (worker/withdrawn.ts), so
 *    no follow-up, escalation, liveness check or re-report goes out. Each
 *    route that never reached its provider is canceled.
 * 3. Its campaigns are regrouped without it; sites linked only through its
 *    indicators part, and each campaign it was in is described again.
 * 4. Each provider its report reached is told, through the route's own
 *    channel (`sendRouteNotice`): the report's mail thread, or the
 *    provider's channel by its receipt. A provider without one becomes a
 *    step for the operator. Each route is told once (`retraction:<route>`);
 *    a failure is recorded and the next run tries it again, the other routes
 *    go ahead.
 *
 * Running it again changes nothing that was done and retries what failed. A
 * dry run writes and sends nothing and returns what it would do, with each
 * message. Later visits never report a site of the case's group again
 * (`retractedSiteGroup`).
 */
export async function retractSubmission(params: { submissionId: bigint; reason: string; dryRun?: boolean }, dependencies: RetractionDependencies = {}): Promise<RetractionOutcome> {
	const providerFor = dependencies.providerFor ?? getProviderSubmissionProvider;
	const submission = await SubmissionsEntity.get(params.submissionId);
	if (!submission) throw new OperatorActionError(`Case ${params.submissionId.toString()} does not exist.`);
	if (BUSY.has(submission.status)) throw new OperatorActionError(`Case ${submission.id.toString()} is ${submission.status}; retract it once its analysis has finished.`);
	const at = (dependencies.now?.() ?? new Date());
	// A case retracted before keeps the verdict it was retracted with: a second run only finishes what the first left.
	const verdict: SubmissionVerdictOverride = submission.status === "retracted" && submission.verdictOverride
		? submission.verdictOverride
		: { verdict: "benign", reason: validReason(params.reason), at: at.toISOString() };
	const owned = await AbuseRepository.listReportsForSubmission(submission.id);
	const collected = await collectedCases(owned);
	const cases = [submission, ...collected];
	const contexts = await routeContexts(owned);
	const joinedReports = (await AbuseRepository.listJoinedReportsForSubmission(submission.id)).map((report) => report.id.toString());
	const campaigns = [...new Set((await Promise.all(cases.map((item) => CampaignRepository.listCaseMemberships(item.id)))).flat().map((member) => member.campaignId.toString()))];

	const reached = contexts.filter((context) => context.route.status !== "canceled" && mayHaveReached(context));
	const unsent = contexts.filter((context) => context.route.status !== "canceled" && !reached.includes(context));
	const routes: RouteRetraction[] = contexts.filter((context) => context.route.status === "canceled").map((context) => ({ ...describe(context), action: "canceled" }));
	const outcome = (rest: RouteRetraction[]): RetractionOutcome => ({
		submissionId: submission.id.toString(),
		dryRun: Boolean(params.dryRun),
		verdict,
		cases: cases.map((item) => item.id.toString()),
		reports: owned.map((report) => report.id.toString()),
		routes: [...routes, ...rest],
		campaigns,
		joinedReports,
	});

	if (params.dryRun) {
		const planned: RouteRetraction[] = unsent.map((context) => ({ ...describe(context), action: "canceled" }));
		for (const context of reached) {
			const notice = retractionNoticeOf(context, verdict.reason, providerFor);
			const plan = await planRouteNotice(context.route, notice, { providerFor });
			planned.push(plan.status === "would_send"
				? { ...describe(context), action: "would_send", to: plan.to, subject: plan.subject, text: notice.body }
				: plan.status === "already_sent" ? { ...describe(context), action: "already_retracted" } : { ...describe(context), action: "manual_step", text: notice.body });
		}
		return outcome(planned);
	}

	const withdrawn = await withdrawRetractedCases({
		submissionIds: cases.map((item) => item.id),
		reportIds: owned.map((report) => report.id),
		routes: unsent.map(({ route }) => ({ id: route.id, from: route.status })),
		keepJobTypes: (Object.keys(JOB_POLICY) as JobType[]).filter((type) => JOB_POLICY[type].passive),
		override: verdict,
		at,
	});
	const done: RouteRetraction[] = unsent.map((context) => ({ ...describe(context), action: withdrawn.inFlight.includes(context.route.id) ? "in_flight" : "canceled" }));

	for (const campaignId of await CampaignRepository.removeRetractedCases(cases.map((item) => item.id))) {
		const current = await CampaignRepository.currentCampaignId(campaignId);
		if (current !== undefined) await AbuseRepository.enqueueJob({ jobType: "describe_campaign", payload: { campaignId: current.toString() }, dedupeKey: `campaign-describe:${current.toString()}` });
	}

	for (const context of reached) done.push(await tellProvider(context, verdict.reason, { ...dependencies, providerFor }));
	return outcome(done);
}

/** Tell one provider its report was a false positive, through the route's channel, or leave the operator a step when it has none. */
async function tellProvider(context: RouteContext, reason: string, dependencies: RetractionDependencies & { providerFor: typeof getProviderSubmissionProvider }): Promise<RouteRetraction> {
	const { route } = context;
	const notice = retractionNoticeOf(context, reason, dependencies.providerFor);
	const owner = { reportId: route.reportId, routeId: route.id, ...(context.target ? { targetId: context.target.id } : {}) };
	try {
		const sent = await sendRouteNotice(route, notice, { providerFor: dependencies.providerFor, ...(dependencies.send ? { send: dependencies.send } : {}) });
		if (sent.status === "already_sent") return { ...describe(context), action: "already_retracted" };
		if (sent.status === "sent") {
			await AbuseRepository.appendEvent({ ...owner, eventType: RETRACTION_SENT_EVENT, data: { to: sent.to, messageId: sent.messageId } });
			return { ...describe(context), action: "retraction_sent", to: sent.to };
		}
		const stepOpen = context.events.some((event) => event.routeId === route.id && event.eventType === RETRACTION_MANUAL_EVENT);
		if (!stepOpen) {
			await AbuseRepository.appendEvent({
				...owner,
				eventType: RETRACTION_MANUAL_EVENT,
				data: { provider: route.providerDisplayName, ...(route.verifiedEmail ? { contact: route.verifiedEmail } : {}), text: notice.body },
			});
		}
		return { ...describe(context), action: "manual_step", text: notice.body };
	} catch (error) {
		const message = errorText(error);
		await AbuseRepository.appendEvent({ ...owner, eventType: RETRACTION_FAILED_EVENT, data: { error: message } });
		return { ...describe(context), action: "failed", error: message };
	}
}
