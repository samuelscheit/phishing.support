import { randomUUID } from "node:crypto";

import { CampaignRepository } from "../../campaign/repository";
import { SubmissionsEntity } from "../../db/entities/submissions";
import type { Submission, SubmissionVerdictOverride } from "../../db/schema";
import { routeEventFacts, routeOutcomeOf, type RouteMessageFact } from "../../provider_stats/route_outcome";
import { MAX_RETRACTION_REASON } from "../../submissions/retraction";
import { siteCorrections } from "../../submissions/site_corrections";
import { siteGroupOf } from "../../network/registered_domain";
import { errorText } from "../../util/error_text";
import { asRecord } from "../../util/values";
import { OperatorActionError } from "../approval/drafted_mail";
import { ESCALATION_STEP_RESOLVED_EVENT } from "../escalation/ladder";
import { planRouteNotice, sendRouteNotice, type RouteNotice } from "../followup/route_notice";
import { abuseCaseTag } from "../mail/correlation";
import { abuseEmailCaseUrl, routeGreeting } from "../mail/draft";
import type { sendAbuseEmailRoute } from "../mail/send";
import { cancelWithdrawnRoute, listHeldJobs, listOpenReportsInGroups, submissionRetraction, targetSiteGroup, withdrawRetractedCases } from "../persistence/retraction";
import { getProviderSubmissionProvider } from "../providers";
import { ProviderNoticeChannelUsedError } from "../providers/submission_contracts";
import { AbuseRepository } from "../repository";
import type { AbuseEvent, AbuseMailMessage, AbuseProviderRoute, AbuseProviderRun, AbuseReport, AbuseRunStatus, AbuseTarget, JobType } from "../schema";
import { JOB_POLICY, PASSIVE_JOB_TYPES } from "../worker/jobs";
import { UnknownExternalStateError } from "../worker/shared";
import { RETRACTION_FAILED_EVENT, RETRACTION_MANUAL_EVENT, RETRACTION_SENT_EVENT, retractionKey } from "./events";
import { retractionNotice, retractionSubject } from "./notice";
import { correctionVerdict, recordedCorrection, type CorrectionDecision } from "./decision";

/** A run in these states may have crossed its provider's boundary: its route is treated as delivered. */
const MAY_HAVE_REACHED: ReadonlySet<AbuseRunStatus> = new Set(["task_started", "submission_started", "delivered", "completed", "unknown_external_state"]);
/** A run in these states is crossing its provider's boundary, or was cut off there and awaits reconciliation: its outcome, and its receipt, are not known yet. */
const UNSETTLED_RUNS: ReadonlySet<AbuseRunStatus> = new Set(["task_started", "submission_started", "running"]);
/** A case being analyzed would write its own verdict over the retraction. */
const BUSY: ReadonlySet<Submission["status"]> = new Set(["queued", "running"]);
/**
 * One run's claim on a case's retraction: a short lease its heartbeat keeps
 * renewing while the run lives, so a crashed run blocks the next one for at
 * most one lease.
 */
const RETRACTION_CLAIM = { leaseMs: 2 * 60_000, heartbeatMs: 30_000 };

/**
 * What a retraction did, or would do in a dry run, on one route:
 * - `canceled`: it never reached the provider; it never will (now or before).
 * - `in_flight`: its job is running, its run is crossing the provider's boundary, or its receipt is still being
 *   looked up: what it reached is not known yet. Run the retraction again once it settled.
 * - `retraction_sent` / `would_send`: the provider was told (would be told) through the route's own channel.
 * - `already_retracted`: an earlier run told it, or its message may be in flight.
 * - `covered`: its provider was told by the message about the same submission sent through another route of it
 *   (`coveredBy`, `messageId`), which named its URLs too: a form that takes one message per submission (Netcraft's
 *   issue report; routes it answered as duplicates share one). Recorded as sent; in a dry run, it would be.
 * - `manual_step`: no channel takes the message; the operator withdraws it by hand (an open step on the approvals page).
 * - `failed`: telling it failed; recorded, and tried again by the next run.
 */
export type RouteRetraction = {
	routeId: string;
	reportId: string;
	provider: string;
	target: string;
	action: "canceled" | "in_flight" | "retraction_sent" | "would_send" | "already_retracted" | "covered" | "manual_step" | "failed";
	/** With `covered` (and a later run's `already_retracted` of such a route): the route whose message told the provider. */
	coveredBy?: string;
	/** The message that told the provider. */
	messageId?: string;
	to?: string;
	subject?: string;
	error?: string;
	/** The message, in a dry run and for a manual step. */
	text?: string;
};

/**
 * What to retract: the whole case, or with `sites` only what it reported
 * about those site groups, wrongly, while the case's other findings stand (a
 * fake warning that forwarded to a casino's own mirror, and the analytics
 * service the mirror used).
 */
export type RetractionParams = {
	submissionId: bigint;
	/** Whose site it is and how that was established; told to every provider. */
	reason: string;
	dryRun?: boolean;
	/** Site groups (`spinpanda17.com`), the first the site the notices name. */
	sites?: readonly string[];
	/** Explicitly withdraw the remaining case after a previous site-only correction. */
	wholeCase?: boolean;
	/**
	 * Of `sites`, the groups found to be the brand's own, also blocked from
	 * being reported again by the run that first withdraws something; the
	 * others (a service the brand's site uses, a link that led there) are
	 * only withdrawn and stay reportable. A whole case's retraction blocks
	 * the site groups of its site reports, unless `notLegitimate`.
	 */
	block?: readonly string[];
	/**
	 * The report was wrong, but its sites are not the brand's own: a page
	 * posing as a brand that collects nothing, such as an affiliate doorway
	 * passing itself off as a casino's official site. Nothing is blocked, so
	 * a later case that proves one harmful reports it, and the notices say
	 * only why the report was wrong, never that a site is the legitimate
	 * brand's. Not with `block`.
	 */
	notLegitimate?: boolean;
};

export type RetractionOutcome = {
	submissionId: string;
	dryRun: boolean;
	/** The case's verdict, or with `sites` what those sites were found to be: the case keeps its own. */
	verdict: SubmissionVerdictOverride;
	/** The cases retracted: the case and every case of its site group its reports name (a collected host, a re-submission); none with `sites`. */
	cases: string[];
	/**
	 * Cases of another site group its reports name (a lure that reached the site, a funnel's other link): they stand
	 * on verdicts of their own. Nothing is retracted while one stands: retract it first if it is wrong too.
	 */
	standingCases: Array<{ submissionId: string; reportId: string }>;
	/** Its reports, all canceled. */
	reports: string[];
	/**
	 * Open reports of other cases (or the public API) that name a site group
	 * it blocked, read after the block was written, so one filed while this
	 * run read the case is listed too: they stand on their own verdicts;
	 * retract their cases if they are wrong too.
	 */
	otherReportsInBlockedGroups: string[];
	/** Reports whose job runs right now and may add routes after this run read them: run the retraction again once it settled. */
	inFlightReports: string[];
	routes: RouteRetraction[];
	/**
	 * The site groups it reported (with `sites`, those `block` names), blocked from being reported again
	 * (`retracted_site_groups`) in the same transaction that first retracts
	 * the case; a later run never blocks again what an operator lifted.
	 */
	siteGroups: string[];
	/** The campaigns its sites were members of; each is regrouped without them. */
	campaigns: string[];
	/** Other cases' reports this case joined: they stand on those cases' own verdicts; retract those cases if they are wrong too. */
	joinedReports: string[];
	/** With `sites`: the other cases' reports about those sites this case joined, which it no longer stands on. */
	leftReports: string[];
};

export type RetractionDependencies = {
	send?: typeof sendAbuseEmailRoute;
	providerFor?: typeof getProviderSubmissionProvider;
	now?: () => Date;
	/** Test hook: the claim's lease and heartbeat. */
	claim?: { leaseMs: number; heartbeatMs: number };
};

type RouteContext = {
	report: AbuseReport;
	target: AbuseTarget | undefined;
	/** The site the case reported, which this route's target serves or hosts when it is not that site itself. */
	site: string;
	/** The operator found `site` to be the legitimate brand's (not `notLegitimate`). */
	legitimate: boolean;
	reason: string;
	route: AbuseProviderRoute;
	runs: AbuseProviderRun[];
	messages: AbuseMailMessage[];
	events: AbuseEvent[];
	/** Jobs of the route still queued (a receipt lookup among them). */
	queuedJobTypes: JobType[];
};

type RoutePlan = { context: RouteContext; plan: "canceled" | "cancel" | "tell" | "in_flight" };

/**
 * Whether a route's report may have reached its provider: what its record
 * shows it delivered (provider stats' reading: a report sent, a filing, an
 * answer), or a run that may have crossed the provider's boundary.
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

/**
 * What to do with one route. A route a job holds right now, whose latest run
 * is crossing the provider's boundary, or whose lost answer is still being
 * looked up (no receipt yet) is in flight: telling its provider now would
 * miss the channel the receipt opens, and canceling it would not stop it. A
 * route that may have reached its provider is told; any other is canceled.
 */
function planRoute(context: RouteContext, heldRoutes: ReadonlySet<bigint>): RoutePlan["plan"] {
	const { route, runs } = context;
	if (route.status === "canceled") return "canceled";
	if (heldRoutes.has(route.id)) return "in_flight";
	if (context.messages.some((mail) => mail.correlationKey === retractionKey(route.id) && mail.direction === "outbound" && mail.status !== "failed" && mail.status !== "sent")) return "in_flight";
	const latest = runs.find((run) => run.routeId === route.id);
	if (latest && UNSETTLED_RUNS.has(latest.executionStatus)) return "in_flight";
	if (latest?.executionStatus === "unknown_external_state" && !latest.confirmationId && context.queuedJobTypes.includes("find_provider_receipt")) return "in_flight";
	return mayHaveReached(context) ? "tell" : "cancel";
}

/**
 * The provider's submission a route's message would be about, when its
 * provider's form takes one message per submission (Netcraft's issue
 * report): its latest run's receipt, as the channel reads it. Undefined for
 * any other route.
 */
function sharedSubmission(context: RouteContext, providerFor: typeof getProviderSubmissionProvider): { providerRegistryKey: string; confirmationId: string } | undefined {
	const { route, runs } = context;
	if (route.routeType !== "provider_submission") return undefined;
	const channel = providerFor(route.providerRegistryKey)?.noticeChannel;
	if (channel?.kind !== "form" || !channel.onePerSubmission) return undefined;
	const confirmationId = runs.find((run) => run.routeId === route.id)?.confirmationId;
	return confirmationId ? { providerRegistryKey: route.providerRegistryKey, confirmationId } : undefined;
}

/**
 * The routes to tell, as the messages that tell them: one per route, except
 * that routes sharing a submission of a one-message form are told in one
 * message, the first route's, about every URL of them all.
 */
function messagesOf(contexts: readonly RouteContext[], providerFor: typeof getProviderSubmissionProvider): RouteContext[][] {
	const bySubmission = new Map<string, RouteContext[]>();
	const messages: RouteContext[][] = [];
	for (const context of contexts) {
		const submission = sharedSubmission(context, providerFor);
		const key = submission && `${submission.providerRegistryKey}\n${submission.confirmationId}`;
		const shared = key ? bySubmission.get(key) : undefined;
		if (shared) {
			shared.push(context);
			continue;
		}
		const message = [context];
		if (key) bySubmission.set(key, message);
		messages.push(message);
	}
	return messages;
}

/** Every URL the routes' targets name, each once: what one message about their submission names as misclassified. */
const urlsOf = (contexts: readonly RouteContext[]) => [...new Set(contexts.flatMap(({ target }) => target?.observedUrls ?? []))];

/** The message that already told a one-message form's submission, sent through any route of it (this run's or an earlier one's). */
async function priorMessage(context: RouteContext, providerFor: typeof getProviderSubmissionProvider): Promise<CoveringMessage | "in_flight" | undefined> {
	const submission = sharedSubmission(context, providerFor);
	const prior = submission ? await submissionRetraction(submission) : undefined;
	return prior && (prior.sent ? { routeId: prior.routeId, messageId: prior.messageId.toString() } : "in_flight");
}

/** The message, through a route, that told a provider about a whole submission. */
type CoveringMessage = { routeId: bigint; messageId: string };

function retractionNoticeOf(context: RouteContext, providerFor: typeof getProviderSubmissionProvider): RouteNotice {
	const { report, target, route, runs, site, legitimate, reason } = context;
	const reported = target?.normalizedTarget ?? site;
	const facts = {
		url: target?.observedUrls[0] ?? `https://${reported}/`,
		target: reported,
		site,
		legitimate,
		reason,
		tag: abuseCaseTag(report.id),
		...(abuseEmailCaseUrl(report.submissionId) ? { caseUrl: abuseEmailCaseUrl(report.submissionId)! } : {}),
	};
	const addressee = route.routeType === "provider_submission" ? providerFor(route.providerRegistryKey)?.decisionFollowUp?.addressee : undefined;
	const reference = runs.find((run) => run.routeId === route.id && run.confirmationId)?.confirmationId ?? undefined;
	return {
		body: retractionNotice({ greeting: routeGreeting(route, addressee), ...(reference ? { reference } : {}), facts }),
		attachments: [],
		correlationKey: retractionKey(route.id),
		subject: (receipt) => retractionSubject(facts, receipt),
	};
}

/** A site group as the operator names it, checked against how a report's target is grouped. */
function validSite(site: string): string {
	const key = site.trim().toLowerCase();
	let grouped: string | undefined;
	try {
		grouped = siteGroupOf(`https://${key}/`).key;
	} catch {
		grouped = undefined;
	}
	if (!key || grouped !== key) throw new OperatorActionError(`Name each site by its site group${grouped ? `: ${grouped}, not ${site}` : ` (spinpanda17.com); ${site} is not one`}.`);
	return key;
}

function validReason(reason: string): string {
	const trimmed = reason.replace(/\s+/g, " ").trim();
	if (!trimmed) throw new OperatorActionError("Say why the case is a false positive: whose site it is and how you know.");
	if (trimmed.length > MAX_RETRACTION_REASON) throw new OperatorActionError(`The reason is ${trimmed.length} characters long; keep it under ${MAX_RETRACTION_REASON}.`);
	return trimmed;
}

/** The site group a report's first target stands for. */
function reportGroup(targets: readonly AbuseTarget[]): string | undefined {
	return targets[0] && targetSiteGroup(targets[0]);
}

/**
 * The other cases its reports name: those of the report's own site group
 * (a host collected into it, another submission of the site) fall with the
 * case; those of another group (a lure that reached the site) stand on their
 * own verdicts. Retracting some sites of a case retracts no case: every
 * other case its reports name stands.
 */
async function joinedCases(reports: ReadonlyArray<{ report: AbuseReport; targets: AbuseTarget[] }>, submissionId: bigint, scoped: boolean) {
	const falling: Submission[] = [];
	const standing: RetractionOutcome["standingCases"] = [];
	for (const { report, targets } of reports) {
		const group = reportGroup(targets);
		for (const { submissionId: joinedId, role } of await AbuseRepository.listJoinedCaseLinks(report.id)) {
			// A derived join (e.g. another case's payload-host or exfil link touching this site)
			// does not rest that other case's own primary verdict on this report.
			if (role === "derived") continue;
			if (joinedId === submissionId || falling.some((item) => item.id === joinedId)) continue;
			const joined = await SubmissionsEntity.get(joinedId);
			if (!joined) continue;
			if (!scoped && group !== undefined && joined.siteGroup === group) falling.push(joined);
			else if (joined.status !== "retracted") standing.push({ submissionId: joinedId.toString(), reportId: report.id.toString() });
		}
	}
	return { falling, standing };
}

/**
 * The legitimate site a case reported: the first site report it owns, else
 * the first primary site report it joined (another case reported the site
 * first), else its submitted URL's host.
 */
function caseSite(
	submission: Submission,
	reports: ReadonlyArray<{ report: AbuseReport; targets: AbuseTarget[] }>,
	joined: ReadonlyArray<{ report: AbuseReport; targets: AbuseTarget[]; role: "primary" | "derived" }>,
): string {
	const ownSite = reports.find(({ report }) => report.idempotencyKey === null)?.targets[0]?.normalizedTarget;
	const joinedSite = joined.find(({ role }) => role === "primary")?.targets[0]?.normalizedTarget;
	const primary = ownSite ?? joinedSite;
	if (primary) return primary;
	try {
		return submission.data.kind === "website" ? new URL(submission.data.website.url).hostname : primary ?? "the reported site";
	} catch {
		return "the reported site";
	}
}

async function loadReports(reports: readonly AbuseReport[]) {
	return Promise.all(reports.map(async (report) => {
		const [targets, routes, runs, messages, events, queued] = await Promise.all([
			AbuseRepository.listTargets(report.id),
			AbuseRepository.listRoutes(report.id),
			AbuseRepository.listProviderRunsForReport(report.id),
			AbuseRepository.listMailForReport(report.id),
			AbuseRepository.listEvents(report.id),
			AbuseRepository.listQueuedJobsForReport(report.id),
		]);
		return { report, targets, routes, runs, messages, events, queued, correction: recordedCorrection(events) };
	}));
}

type LoadedReport = Awaited<ReturnType<typeof loadReports>>[number];

function routePlans(loaded: LoadedReport[], heldRoutes: ReadonlySet<bigint>, decision?: { reason: string; site: string; ownership?: string }): RoutePlan[] {
	return loaded.flatMap(({ report, targets, routes, runs, messages, events, queued, correction }) => {
		const original = correction ?? decision;
		if (!original) return [];
		return routes.map((route) => {
			const context: RouteContext = {
				report, target: targets.find((target) => target.id === route.targetId), route, runs, messages, events,
				site: original.site, legitimate: original.ownership === "verified", reason: original.reason,
				queuedJobTypes: queued.filter((job) => job.routeId === route.id).map((job) => job.jobType),
			};
			return { context, plan: planRoute(context, heldRoutes) };
		});
	});
}

const describe = ({ report, target, route }: RouteContext) => ({ routeId: route.id.toString(), reportId: report.id.toString(), provider: route.providerDisplayName, target: target?.normalizedTarget ?? "" });

/**
 * Retract a case an operator found to be a false positive, after its reports
 * went out:
 *
 * 1. The case, and every case of its site group its reports name, takes the
 *    operator's verdict (benign, the reason, when) and the status
 *    `retracted`, which every page, card, list, API and sitemap shows instead
 *    of the analysis' verdict. A case of another group its reports name
 *    stands on its own verdict: nothing is retracted while one does.
 * 2. The site groups it reported are blocked: no report of any kind names
 *    them again until an operator lifts the block (`createReport`).
 * 3. Its reports are canceled: their waiting jobs are dropped, and any job
 *    queued for them later is skipped when claimed (worker/withdrawn.ts), so
 *    no follow-up, escalation, liveness check or re-report goes out. Each
 *    route that never reached its provider is canceled.
 * 4. Its campaigns are regrouped without it; sites linked only through its
 *    indicators part, and each campaign it was in is described again.
 * 5. Each provider its report reached is told, through the route's own
 *    channel (`sendRouteNotice`). A provider without one becomes a step for
 *    the operator, closed by a later run that finds a channel after all.
 *    Each route is told once (`retraction:<route>`); a failure is recorded
 *    and the next run tries it again, the other routes go ahead. A route in
 *    flight is left for a later run.
 *
 * With `sites`, only what the case reported about those site groups is
 * withdrawn, while its other findings stand: its reports about them are
 * canceled and their providers told as above, it leaves the other cases'
 * reports about them it joined (so they can be retracted in turn), and the
 * groups `block` names are blocked; the case keeps its verdict, status and
 * campaigns.
 *
 * One run at a time per case, under a lease its heartbeat renews. Running it again changes nothing that was done
 * and retries what failed. A dry run reads exactly what a run would read,
 * writes and sends nothing, and returns what it would do, with each message.
 */
export async function retractSubmission(params: RetractionParams, dependencies: RetractionDependencies = {}): Promise<RetractionOutcome> {
	if (params.dryRun) return runRetraction(params, dependencies);
	return withRetractionClaim(params, dependencies, () => runRetraction(params, dependencies));
}

async function withRetractionClaim<T>(params: { submissionId: bigint }, dependencies: RetractionDependencies, run: () => Promise<T>): Promise<T> {
	const claim = `retraction:${params.submissionId.toString()}`;
	const owner = randomUUID();
	const { leaseMs, heartbeatMs } = dependencies.claim ?? RETRACTION_CLAIM;
	if (!(await AbuseRepository.tryAcquireLock(claim, owner, leaseMs))) {
		const until = await AbuseRepository.lockExpiry(claim);
		throw new OperatorActionError(`A retraction of case ${params.submissionId.toString()} is running right now; run it again when it has finished${until ? ` (its claim lapses at ${until.toISOString()} unless that run is still alive)` : ""}.`);
	}
	const heartbeat = setInterval(() => {
		void AbuseRepository.renewLock(claim, owner, leaseMs).catch((error) => console.error(`Failed to renew the retraction claim of case ${params.submissionId.toString()}:`, error));
	}, heartbeatMs);
	try {
		return await run();
	} finally {
		clearInterval(heartbeat);
		await AbuseRepository.releaseLock(claim, owner);
	}
}

/** Reconcile one withdrawn provider submission, without authorizing any new withdrawal. */
export async function retryCorrection(submissionId: bigint, routeId: bigint, dependencies: RetractionDependencies = {}): Promise<RouteRetraction> {
	return withRetractionClaim({ submissionId }, dependencies, async () => {
		const providerFor = dependencies.providerFor ?? getProviderSubmissionProvider;
		const reports = (await AbuseRepository.listReportsForSubmission(submissionId)).filter((report) => report.status === "canceled");
		const held = await listHeldJobs(reports.map((report) => report.id));
		const plans = routePlans(await loadReports(reports), new Set(held.flatMap((job) => job.routeId === null ? [] : [job.routeId])));
		const selected = plans.find(({ context }) => context.route.id === routeId);
		if (!selected) throw new OperatorActionError("Select a route of a withdrawn report in this case.");
		const { context, plan } = selected;
		if (plan === "cancel") {
			const canceled = await cancelWithdrawnRoute(context.route, PASSIVE_JOB_TYPES);
			return { ...describe(context), action: canceled ? "canceled" : "in_flight" };
		}
		if (plan !== "tell") return { ...describe(context), action: plan };
		// A one-message form takes a single correction for every route sharing the same receipt.
		const group = messagesOf(plans.filter((item) => item.plan === "tell").map((item) => item.context), providerFor)
			.find((routes) => routes.includes(context))!;
		const told = await tellSubmission(group, { ...dependencies, providerFor });
		return told.find((item) => item.routeId === routeId.toString())!;
	});
}

/** A missing optional field on replay cannot broaden an earlier correction. Never infer intent from prose. */
async function correctionScope(params: RetractionParams, submission: Submission): Promise<{
	scope?: Set<string>;
	prior?: CorrectionDecision & { reason: string };
	previous: Array<CorrectionDecision & { reason: string; sites: string[] }>;
}> {
	const selected = params.sites?.length ? new Set(params.sites.map(validSite)) : undefined;
	if (selected && params.wholeCase) throw new OperatorActionError("Select either a whole case or individual sites. A correction cannot target both.");
	const previous = await siteCorrections(submission.id);
	if (params.wholeCase || (!selected && submission.status === "retracted")) return { previous };
	if (!previous.length) return { scope: selected, previous: [] };
	const scope = selected ?? new Set(previous[0]!.sites);
	const matches = (item: (typeof previous)[number]) => item.sites.length === scope.size && item.sites.every((site) => scope.has(site));
	if (!selected && !previous.every(matches)) {
		throw new OperatorActionError("This case has several site withdrawals. Choose the provider correction to retry, name the affected sites, or explicitly select the whole case.");
	}
	return { scope, prior: previous.find(matches), previous };
}

async function runRetraction(params: RetractionParams, dependencies: RetractionDependencies): Promise<RetractionOutcome> {
	const providerFor = dependencies.providerFor ?? getProviderSubmissionProvider;
	const submission = await SubmissionsEntity.get(params.submissionId);
	if (!submission) throw new OperatorActionError(`Case ${params.submissionId.toString()} does not exist.`);
	if (BUSY.has(submission.status)) throw new OperatorActionError(`Case ${submission.id.toString()} is ${submission.status}; retract it once its analysis has finished.`);
	const { scope, prior: scopedDecision, previous } = await correctionScope(params, submission);
	const blocked = (params.block ?? []).map(validSite);
	const outside = blocked.filter((group) => !scope?.has(group));
	if (outside.length) throw new OperatorActionError(`Only a site whose reports are withdrawn is blocked: name ${outside.join(", ")} as a site too.`);
	if (params.notLegitimate && blocked.length) throw new OperatorActionError(`A site not found legitimate is not blocked: drop the block on ${blocked.join(", ")}, or say it is the brand's own.`);
	const at = dependencies.now?.() ?? new Date();
	const inScope = ({ targets }: { targets: AbuseTarget[] }) => !scope || scope.has(reportGroup(targets) ?? "");
	const loaded = (await loadReports(await AbuseRepository.listReportsForSubmission(submission.id))).filter(inScope);
	// Each withdrawn report keeps its decision even when a later correction covers more of its case.
	const prior = scope ? scopedDecision : loaded.map((item) => item.correction).find((item) => item?.sites === null);
	const verdict = prior ? correctionVerdict(prior.reason, prior.ownership, prior.at)
		: !scope && submission.status === "retracted" && submission.verdictOverride ? submission.verdictOverride
		: correctionVerdict(validReason(params.reason), params.notLegitimate ? "unverified" : "verified", at.toISOString());
	const joined = await Promise.all((await AbuseRepository.listJoinedReportLinksForSubmission(submission.id)).map(async ({ report, role }) => ({ report, role, targets: await AbuseRepository.listTargets(report.id) })));
	const left = scope ? joined.filter(inScope) : [];
	const { falling, standing } = await joinedCases(loaded, submission.id, scope !== undefined);
	if (standing.length && !params.dryRun) {
		throw new OperatorActionError(`Its reports also name ${standing.map((item) => `case ${item.submissionId}`).join(", ")}, of another site group, which stand${standing.length === 1 ? "s" : ""} on ${standing.length === 1 ? "its" : "their"} own verdict. Retract ${standing.length === 1 ? "it" : "them"} first if wrong, then run this again.`);
	}
	const cases = scope ? [] : [submission, ...falling];
	// A later withdrawal of the remaining reports must not endorse or block a site
	// previously withdrawn without an ownership finding.
	const remaining = loaded.filter(({ report, correction }) => !correction && report.status !== "canceled");
	const previouslyWithdrawn = new Set([
		...previous.flatMap((item) => item.sites),
		...loaded.filter(({ correction }) => Boolean(correction)).flatMap(({ targets }) => reportGroup(targets) ?? []),
	]);
	const previouslyUnverified = new Set([
		...previous.flatMap((item) => item.ownership === "unverified"
			? item.sites
			: item.sites.filter((group) => group !== item.site && !item.blocked.includes(group))),
		...loaded.filter(({ correction }) => correction?.ownership === "unverified").flatMap(({ targets }) => reportGroup(targets) ?? []),
	]);
	const unverifiedBlocked = blocked.filter((group) => previouslyUnverified.has(group));
	if (unverifiedBlocked.length) {
		throw new OperatorActionError(`Cannot block ${unverifiedBlocked.join(", ")}: already withdrawn without verified ownership.`);
	}
	const unverifiedOpen = verdict.ownership === "verified"
		? [...new Set([...remaining, ...left].flatMap(({ targets }) => {
			const group = reportGroup(targets);
			return group && previouslyUnverified.has(group) ? [group] : [];
		}))]
		: [];
	if (unverifiedOpen.length) {
		throw new OperatorActionError(`Cannot withdraw open reports for ${unverifiedOpen.join(", ")} with verified ownership: already withdrawn without verified ownership. Withdraw them separately without claiming ownership.`);
	}
	const newlyWithdrawnGroups = new Set([...remaining, ...left].flatMap(({ targets }) => reportGroup(targets) ?? []));
	const newScope = scope ? [...scope].filter((group) => !previouslyWithdrawn.has(group) && newlyWithdrawnGroups.has(group)) : undefined;
	if (scope && !prior && previous.length > 0 && !newScope!.length) {
		throw new OperatorActionError("Selected sites are already withdrawn and do not match a prior withdrawal scope. Retry an exact prior site scope or an individual route.");
	}
	const effectiveScope = scope ? (newScope!.length ? newScope! : [...scope]) : undefined;
	const remainingSite = remaining.length < loaded.length ? remaining[0]?.targets[0]?.normalizedTarget : undefined;
	const site = prior?.site ?? (effectiveScope ? effectiveScope[0]! : remainingSite ?? caseSite(submission, remaining, joined));
	const primaryGroups = remaining.filter(({ report }) => report.idempotencyKey === null).flatMap(({ targets }) => reportGroup(targets) ?? []);
	const newlyBlocked = blocked.filter((group) => newScope?.includes(group));
	const siteGroups = prior?.blocked ?? [...new Set(scope ? newlyBlocked : verdict.ownership === "verified" ? primaryGroups : [])];
	const correction: CorrectionDecision = { site, sites: effectiveScope ?? null, blocked: siteGroups, ownership: verdict.ownership ?? "unverified", at: verdict.at };
	const held = await listHeldJobs(loaded.map(({ report }) => report.id));
	const heldRoutes = new Set(held.flatMap((job) => (job.routeId === null ? [] : [job.routeId])));
	// A report job running right now (its resolution, its investigation) may add routes after they were read here.
	const inFlightReports = [...new Set(held.filter((job) => job.routeId === null && job.reportId !== null && !JOB_POLICY[job.jobType].passive).map((job) => job.reportId!.toString()))];
	const plans = routePlans(loaded, heldRoutes, { ...verdict, site });
	// A group is blocked by the run that first withdraws it, never again after an operator lifted it.
	const firstRun = !prior && (scope ? loaded.some(({ report }) => report.status !== "canceled") || left.length > 0 : submission.status !== "retracted");
	const joinedReports = joined.map(({ report }) => report.id.toString());
	const campaigns = [...new Set((await Promise.all(cases.map((item) => CampaignRepository.listCaseMemberships(item.id)))).flat().map((member) => member.campaignId.toString()))];
	const outcome = (routes: RouteRetraction[], otherReports: string[] = []): RetractionOutcome => ({
		submissionId: submission.id.toString(),
		dryRun: Boolean(params.dryRun),
		verdict,
		cases: cases.map((item) => item.id.toString()),
		standingCases: standing,
		reports: loaded.map(({ report }) => report.id.toString()),
		otherReportsInBlockedGroups: otherReports,
		inFlightReports,
		routes,
		siteGroups,
		campaigns,
		joinedReports,
		leftReports: left.map(({ report }) => report.id.toString()),
	});
	const settled = plans.filter(({ plan }) => plan === "canceled" || plan === "in_flight").map(({ context, plan }): RouteRetraction => ({ ...describe(context), action: plan === "canceled" ? "canceled" : "in_flight" }));
	const toCancel = plans.filter(({ plan }) => plan === "cancel").map(({ context }) => context);
	const toTell = plans.filter(({ plan }) => plan === "tell").map(({ context }) => context);

	if (params.dryRun) {
		const planned: RouteRetraction[] = toCancel.map((context) => ({ ...describe(context), action: "canceled" }));
		const plan = async (context: RouteContext): Promise<RouteRetraction> => {
			const notice = retractionNoticeOf(context, providerFor);
			const planned = await planRouteNotice(context.route, notice, { providerFor });
			return planned.status === "would_send"
				? { ...describe(context), action: "would_send", to: planned.to, subject: planned.subject, text: notice.body }
				: planned.status === "already_sent" ? { ...describe(context), action: "already_retracted" } : { ...describe(context), action: "manual_step", text: notice.body };
		};
		for (const [lead, ...rest] of messagesOf(toTell, providerFor)) {
			const prior = rest.length || sharedSubmission(lead!, providerFor) ? await priorMessage(lead!, providerFor) : undefined;
			for (const context of [lead!, ...rest]) {
				if (prior === "in_flight") {
					planned.push({ ...describe(context), action: "in_flight" });
					continue;
				}
				const by = prior ?? (context === lead ? undefined : { routeId: lead!.route.id });
				planned.push(by && by.routeId !== context.route.id
					? { ...describe(context), action: "covered", coveredBy: by.routeId.toString(), ...("messageId" in by ? { messageId: by.messageId } : {}) }
					: await plan(context));
			}
		}
		const otherReports = await listOpenReportsInGroups(siteGroups, loaded.map(({ report }) => report.id));
		return outcome([...settled, ...planned], otherReports.map((id) => id.toString()));
	}

	const withdrawn = await withdrawRetractedCases({
		submissionIds: cases.map((item) => item.id),
		reportIds: loaded.map(({ report }) => report.id),
		routes: toCancel.map(({ route }) => ({ id: route.id, from: route.status })),
		siteGroups: firstRun ? siteGroups : [],
		leaveReports: left.map(({ report }) => report.id),
		listGroups: siteGroups,
		keepJobTypes: PASSIVE_JOB_TYPES,
		override: verdict,
		correction,
		submissionId: submission.id,
		at,
	});
	const done: RouteRetraction[] = toCancel.map((context) => ({ ...describe(context), action: withdrawn.inFlight.includes(context.route.id) ? "in_flight" : "canceled" }));

	// A retraction of some sites leaves the case reported: the members of its withdrawn reports go by name.
	const withdrawnMembers = scope ? [...loaded, ...left].map(({ report }) => ({ submissionId: submission.id, reportId: report.id })) : [];
	for (const campaignId of await CampaignRepository.removeRetracted({ submissionIds: cases.map((item) => item.id), members: withdrawnMembers })) {
		const current = await CampaignRepository.currentCampaignId(campaignId);
		if (current !== undefined) await AbuseRepository.enqueueJob({ jobType: "describe_campaign", payload: { campaignId: current.toString() }, dedupeKey: `campaign-describe:${current.toString()}` });
	}

	for (const message of messagesOf(toTell, providerFor)) done.push(...await tellSubmission(message, { ...dependencies, providerFor }));
	return outcome([...settled, ...done], withdrawn.otherReports.map((id) => id.toString()));
}

/**
 * Tell the provider about routes that share one message: a route alone
 * through its own; routes sharing a submission of a one-message form through
 * the first route's message about all their URLs, unless a route of the
 * submission (now or in an earlier run) already told it: then each is
 * covered by that message, and nothing is sent.
 */
async function tellSubmission(routes: RouteContext[], dependencies: RetractionDependencies & { providerFor: typeof getProviderSubmissionProvider }): Promise<RouteRetraction[]> {
	const [lead, ...rest] = routes as [RouteContext, ...RouteContext[]];
	const prior = await priorMessage(lead, dependencies.providerFor);
	if (prior === "in_flight") return routes.map((context) => ({ ...describe(context), action: "in_flight" }));
	if (prior) return Promise.all(routes.map((context) => (context.route.id === prior.routeId ? tellProvider(context, dependencies) : cover(context, prior))));
	const told = await tellProvider(lead, dependencies, rest.length ? urlsOf(routes) : undefined);
	const message: CoveringMessage | undefined = rest.length && told.messageId && (told.action === "retraction_sent" || told.action === "covered")
		? { routeId: BigInt(told.coveredBy ?? told.routeId), messageId: told.messageId }
		: undefined;
	// Until the message went, the others wait for it: the next run tells them with it.
	return [told, ...await Promise.all(rest.map((context) => (message ? cover(context, message) : { ...describe(context), action: told.action === "failed" ? "failed" as const : "in_flight" as const, coveredBy: lead.route.id.toString(), ...(told.error ? { error: told.error } : {}) })))];
}

/** Settle the route's open retraction steps: its provider was told after all. */
async function settleSteps(context: RouteContext, resolution: string): Promise<void> {
	const { route } = context;
	for (const step of openManualSteps(context)) {
		await AbuseRepository.appendEvent({ reportId: route.reportId, routeId: route.id, ...(context.target ? { targetId: context.target.id } : {}), eventType: ESCALATION_STEP_RESOLVED_EVENT, data: { eventId: step.id.toString(), resolution } });
	}
}

/**
 * A route its provider was told about by the message about the same
 * submission sent through another route, which named its URLs too: recorded
 * as sent, referencing that message, once.
 */
async function cover(context: RouteContext, by: CoveringMessage): Promise<RouteRetraction> {
	const { route } = context;
	const reference = { coveredBy: by.routeId.toString(), messageId: by.messageId };
	if (context.events.some((event) => event.routeId === route.id && event.eventType === RETRACTION_SENT_EVENT)) return { ...describe(context), action: "already_retracted", ...reference };
	await AbuseRepository.appendEvent({
		reportId: route.reportId,
		routeId: route.id,
		...(context.target ? { targetId: context.target.id } : {}),
		eventType: RETRACTION_SENT_EVENT,
		data: { to: route.providerDisplayName, coveredBy: { routeId: reference.coveredBy, messageId: reference.messageId } },
	});
	await settleSteps(context, "sent_automatically");
	return { ...describe(context), action: "covered", ...reference };
}

/** The route's retraction steps no one settled yet. */
function openManualSteps(context: RouteContext): AbuseEvent[] {
	const settled = new Set(context.events.filter((event) => event.eventType === ESCALATION_STEP_RESOLVED_EVENT).map((event) => String(asRecord(event.data)?.eventId)));
	return context.events.filter((event) => event.routeId === context.route.id && event.eventType === RETRACTION_MANUAL_EVENT && !settled.has(event.id.toString()));
}

/**
 * Tell one provider its report was a false positive, through the route's
 * channel, or leave the operator a step when it has none. Once the message
 * went (now, or by an earlier run), a step left open for the route is
 * settled, so the operator never sends it a second time.
 */
async function tellProvider(context: RouteContext, dependencies: RetractionDependencies & { providerFor: typeof getProviderSubmissionProvider }, reportedUrls?: readonly string[]): Promise<RouteRetraction> {
	const { route } = context;
	const notice = { ...retractionNoticeOf(context, dependencies.providerFor), ...(reportedUrls ? { reportedUrls } : {}) };
	const owner = { reportId: route.reportId, routeId: route.id, ...(context.target ? { targetId: context.target.id } : {}) };
	const manualStep = async (): Promise<RouteRetraction> => {
		if (!context.events.some((event) => event.routeId === route.id && event.eventType === RETRACTION_MANUAL_EVENT)) {
			await AbuseRepository.appendEvent({
				...owner,
				eventType: RETRACTION_MANUAL_EVENT,
				data: { provider: route.providerDisplayName, ...(route.verifiedEmail ? { contact: route.verifiedEmail } : {}), text: notice.body },
			});
		}
		return { ...describe(context), action: "manual_step", text: notice.body };
	};
	try {
		const sent = await sendRouteNotice(route, notice, { providerFor: dependencies.providerFor, ...(dependencies.send ? { send: dependencies.send } : {}) });
		// Another sender holds the message right now and may still fail: no step is settled on its account.
		if (sent.status === "in_flight") return { ...describe(context), action: "in_flight" };
		if (sent.status === "already_sent") {
			await settleSteps(context, "sent_automatically");
			return { ...describe(context), action: "already_retracted" };
		}
		if (sent.status === "sent") {
			await AbuseRepository.appendEvent({ ...owner, eventType: RETRACTION_SENT_EVENT, data: { to: sent.to, messageId: sent.messageId } });
			await settleSteps(context, "sent_automatically");
			return { ...describe(context), action: "retraction_sent", to: sent.to, ...(sent.messageId ? { messageId: sent.messageId } : {}) };
		}
		return await manualStep();
	} catch (error) {
		if (error instanceof UnknownExternalStateError) return { ...describe(context), action: "in_flight" };
		// The form took its one message about the submission already: ours told it, or (a message of another kind took
		// it) only the operator can, by another way.
		if (error instanceof ProviderNoticeChannelUsedError) {
			const prior = await priorMessage(context, dependencies.providerFor);
			if (prior === "in_flight") return { ...describe(context), action: "in_flight" };
			return prior && prior.routeId !== route.id ? cover(context, prior) : manualStep();
		}
		const message = errorText(error);
		await AbuseRepository.appendEvent({ ...owner, eventType: RETRACTION_FAILED_EVENT, data: { error: message } });
		return { ...describe(context), action: "failed", error: message };
	}
}
