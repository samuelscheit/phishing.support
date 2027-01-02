import { verifyReportedContent, stillAbusive, type ContentVerification, type ContentVerificationDependencies } from "../../liveness/content";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { listSiteChecksForTargets } from "../../liveness/repository";
import { checkSoonAfter } from "../../liveness/schedule";
import { TAKEN_DOWN_STATES, type SiteCheckState } from "../../liveness/schema";
import { registeredCountry } from "../../network/ripestat";
import { getReportsByIds } from "../../submissions/abuse_details";
import { DAY_MS } from "../../util/date_time";
import { asRecord } from "../../util/values";
import { websiteSite } from "../../website/info/site";
import { sharedSiteMail } from "../../sharing/certbund";
import { draftMailRoute } from "../approval/drafted_mail";
import { reportSubjectOf } from "../case_report_subject";
import { sendRouteNotice } from "../followup/route_notice";
import { abuseEmailCaseUrl, routeGreeting } from "../mail/draft";
import type { sendAbuseEmailRoute } from "../mail/send";
import { chainDestination } from "../origin/redirector_watch";
import { getProviderSubmissionProvider } from "../providers";
import { AbuseRepository } from "../repository";
import { routeContact } from "../resolver/contact_chain";
import type { AbuseProviderRoute, AbuseReport, AbuseTarget } from "../schema";
import { routeToContact } from "../worker/mail";
import { UnknownExternalStateError } from "../worker/shared";
import { contactForStep, ESCALATION_EVENT, ESCALATION_HELD_EVENT, escalates, escalationJobKey, firstSentAt, takenSteps, targetLadder, type LadderRouteState } from "./ladder";
import { certDraft, dsaNoticeDraft, followUpNotice, hostingOf, icannComplaintText, plannedFacts, type Draft, type EscalationFacts, type RedirectorEscalationContext, type UnactedProvider } from "./notice";
import { escalationPlan, ESCALATED_ROLES, type EscalationStep } from "./policy";
import { DSA_COUNTRIES, ICANN_COMPLAINT, isGenericTld, NATIONAL_CERTS } from "./recipients";

export type EscalationDependencies = {
	verify?: ContentVerificationDependencies;
	send?: typeof sendAbuseEmailRoute;
	providerFor?: typeof getProviderSubmissionProvider;
	/** The country a network's AS is registered in; production asks RIPEstat. */
	countryOf?: (asn: number) => Promise<string | undefined>;
	now?: () => Date;
};

type RouteState = LadderRouteState<AbuseProviderRoute>;

/** The target's ladder as its records stand, read the way the case page reads it. */
export async function escalationState(reportId: bigint, targetId: bigint) {
	const [routes, [view], events] = await Promise.all([AbuseRepository.listRoutes(reportId), getReportsByIds([reportId]), AbuseRepository.listEvents(reportId)]);
	return targetLadder(targetId, routes, view?.routes ?? [], events);
}

/**
 * Queue the target's escalation job for when its next step is taken (now
 * when one already is; a hold delays it), or drop the job still waiting once
 * the ladder has nothing left, or the job would not act on the target
 * (`escalates`). One job per target; a later call moves it earlier, never
 * later. A running escalation job passes itself as `successorOf` to queue
 * the next.
 */
export async function scheduleEscalation(target: { reportId: bigint; targetId: bigint }, now = new Date(), successorOf?: bigint): Promise<void> {
	const [report, record] = await Promise.all([AbuseRepository.getReport(target.reportId), AbuseRepository.getTarget(target.targetId)]);
	const plan = report && record && escalates(report, record) ? escalationPlan((await escalationState(target.reportId, target.targetId)).ladder, now) : { due: [] };
	const at = plan.due.length ? now : plan.nextAt;
	if (!at) {
		await dropEscalation(target.targetId);
		return;
	}
	await queueEscalation(target, at, successorOf);
}

/** Drop the target's escalation job still waiting: its ladder has nothing left, or its site is taken down. */
export async function dropEscalation(targetId: bigint): Promise<void> {
	await AbuseRepository.discardQueuedJob(escalationJobKey(targetId));
}

const queueEscalation = (target: { reportId: bigint; targetId: bigint }, at: Date, successorOf: bigint | undefined) => AbuseRepository.enqueueJob({
	jobType: "escalate_target",
	reportId: target.reportId,
	payload: { targetId: target.targetId.toString() },
	dedupeKey: escalationJobKey(target.targetId),
	// One escalation of a site at a time, also a successor queued for now while its predecessor finishes.
	serialKey: escalationJobKey(target.targetId),
	nextAttemptAt: at,
	advance: true,
	...(successorOf === undefined ? {} : { successorOf }),
});

function unacted(state: RouteState): UnactedProvider {
	return {
		role: state.view.role,
		name: state.view.organisation,
		...(state.route.verifiedEmail ? { email: state.route.verifiedEmail } : {}),
		reportedAt: state.ladder.sentAt!,
		...(state.view.confirmationId ? { reference: state.view.confirmationId } : {}),
		...(state.ladder.decision === "declined" || state.ladder.decision === "no_threat" ? { answer: state.ladder.decision } : {}),
	};
}

/** The routes an escalation still speaks of: takedown providers reached that did not act, not the hosting the site has left. */
function climbing(context: Pick<StepContext, "states">): RouteState[] {
	return context.states.filter(({ ladder }) => ESCALATED_ROLES.has(ladder.role) && ladder.sentAt && ladder.decision !== "action_taken" && !ladder.left);
}

/** The route a ladder step already created from `from`, when a crash kept the step from being recorded. */
function createdBy(from: bigint, level: number, routes: readonly AbuseProviderRoute[]): AbuseProviderRoute | undefined {
	return routes.find((route) => {
		const escalation = asRecord(routeContact(route.resolverProvenance).escalation);
		return escalation?.fromRouteId === from.toString() && Number(escalation.level) === level;
	});
}

type StepContext = {
	target: AbuseTarget;
	states: RouteState[];
	facts: EscalationFacts;
	hosting?: { text: string; asn?: number };
	dependencies: EscalationDependencies;
};

/** The ladder's own steps; each returns what it did, which its event records. */
async function takeStep(step: EscalationStep, context: StepContext): Promise<Record<string, unknown>> {
	const state = step.routeId === undefined ? undefined : context.states.find((candidate) => candidate.route.id === step.routeId);
	switch (step.step) {
		case "follow_up": {
			const { route, view } = state!;
			const addressee = (context.dependencies.providerFor ?? getProviderSubmissionProvider)(route.providerRegistryKey)?.decisionFollowUp?.addressee;
			const body = followUpNotice({ greeting: routeGreeting(route, addressee), facts: context.facts, ...(view.confirmationId ? { reference: view.confirmationId } : {}) });
			const outcome = await sendRouteNotice(route, { body, attachments: [], correlationKey: `escalation:${route.id.toString()}:${step.level}` }, {
				...(context.dependencies.send ? { send: context.dependencies.send } : {}),
				...(context.dependencies.providerFor ? { providerFor: context.dependencies.providerFor } : {}),
			});
			return outcome.status === "sent" ? { action: "followed_up", to: outcome.to } : { action: outcome.status };
		}
		case "next_contact":
		case "upstream": {
			const { route } = state!;
			const action = step.step === "upstream" ? "drafted" : "reported";
			const earlier = createdBy(route.id, step.level, await AbuseRepository.listRoutes(route.reportId));
			if (earlier) return { action, routeId: earlier.id.toString(), to: earlier.verifiedEmail };
			const created = await routeToContact(route.id, {
				choose: contactForStep(step.step),
				why: (from) => ({
					reason: "escalation_no_action",
					escalation: {
						level: step.level,
						fromRouteId: from.id.toString(),
						fromProvider: state!.view.organisation,
						...(from.verifiedEmail ? { fromEmail: from.verifiedEmail } : {}),
						reportedAt: state!.ladder.sentAt!.toISOString(),
						verifiedAt: context.facts.verification.checkedAt,
					},
				}),
				now: (context.dependencies.now ?? (() => new Date()))(),
			});
			const next = created === undefined ? undefined : await AbuseRepository.getRoute(created);
			return next ? { action, routeId: next.id.toString(), to: next.verifiedEmail } : { action: "no_contact" };
		}
		case "oversight":
			return oversight(context);
		case "exhausted":
			return { action: "needs_human" };
	}
}

/** Draft the mails to the bodies above the providers, for the operator's approval, and prepare the ICANN complaint. */
async function oversight(context: StepContext): Promise<Record<string, unknown>> {
	const { target, facts, dependencies } = context;
	const unanswered = climbing(context);
	const providers = unanswered.map(unacted);
	const country = context.hosting?.asn !== undefined ? await (dependencies.countryOf ?? ((asn: number) => registeredCountry(`AS${asn}`)))(context.hosting.asn).catch(() => undefined) : undefined;
	// Each draft says why it goes to its recipient, for the operator who approves it.
	const drafts: Array<{ kind: string; to: string; draft: Draft; label: string; reason: string }> = [];
	const network = context.hosting?.asn !== undefined ? `AS${context.hosting.asn}` : "the hosting network";
	const cert = country ? NATIONAL_CERTS[country] : undefined;
	if (cert && country) {
		const sharedIn = await sharedSiteMail(cert.email, target.reportId);
		drafts.push({ kind: "cert", to: cert.email, label: cert.name, draft: certDraft({ cert, country, facts, unacted: providers, ...(sharedIn ? { sharedIn } : {}) }), reason: `${network} is registered in ${country}; ${cert.name} is its national CERT (${cert.source}).` });
	}
	if (country && DSA_COUNTRIES.has(country)) {
		for (const state of unanswered.filter((candidate) => candidate.ladder.role === "host" && candidate.route.verifiedEmail)) {
			drafts.push({ kind: "dsa_notice", to: state.route.verifiedEmail!, label: state.view.organisation, draft: dsaNoticeDraft({ host: unacted(state), facts }), reason: `${state.view.organisation} has not acted on our report, and ${network} is registered in ${country} (EU/EEA): a notice under Art. 16 DSA obliges a host serving the EU to decide on it. Check that it serves EU users.` });
		}
	}

	// A report can name a site and the address it runs on, each with its ladder: the same mail about the site goes out, or is discarded, once.
	const site = websiteSite(facts.url);
	const sameSite = new Set((await AbuseRepository.listTargets(target.reportId)).filter((other) => other.id !== target.id && other.observedUrls[0] !== undefined && websiteSite(other.observedUrls[0]) === site).map((other) => other.id));
	const earlier = (await AbuseRepository.listRoutes(target.reportId)).filter((route) => sameSite.has(route.targetId));
	const drafted = [];
	for (const { kind, to, label, draft, reason } of drafts) {
		const routeKey = `escalation:${kind}:${to.toLowerCase()}`;
		const route = earlier.find((candidate) => candidate.routeKey === routeKey) ?? await draftMailRoute({
			targetId: target.id,
			routeKey,
			registryKey: `escalation:${kind}`,
			recipient: to,
			recipientLabel: label,
			draft,
			provenance: { source: "escalation_oversight", kind },
			snapshot: { escalationKind: kind, escalationReason: reason },
		});
		drafted.push({ kind, to, routeId: route.id.toString() });
	}
	const registrar = target.targetType === "domain" && isGenericTld(target.normalizedTarget) ? unanswered.find((state) => state.ladder.role === "registrar") : undefined;
	const manual = registrar ? [{ kind: "icann_complaint", formUrl: ICANN_COMPLAINT.formUrl, registrar: registrar.view.organisation, text: icannComplaintText({ registrar: unacted(registrar), facts }) }] : [];
	return { action: drafted.length || manual.length ? "drafted" : "no_recipient", ...(country ? { country } : {}), drafts: drafted, manual };
}

function verificationSummary(verification: ContentVerification) {
	return { verdict: verification.verdict, tier: verification.tier, checkedAt: verification.checkedAt };
}

/**
 * Take the target's escalation steps that are due, once its site is
 * confirmed to still serve what was reported (`verifyReportedContent`).
 * A site that no longer does holds the ladder: one taken down (`gone`)
 * loses its job, and liveness queues it again once a check finds the site
 * back up (schedule.ts); one whose content could not be confirmed is looked
 * at again a day later, a harmless page a week later, within a month of the
 * first report. Every step is recorded as a `route.escalated` event, which also
 * keeps it from being taken twice; then the next step is scheduled.
 */
export async function runEscalation(params: { targetId: bigint; jobId?: bigint; signal?: AbortSignal }, dependencies: EscalationDependencies = {}): Promise<void> {
	const now = (dependencies.now ?? (() => new Date()))();
	const target = await AbuseRepository.getTarget(params.targetId);
	const report = target ? await AbuseRepository.getReport(target.reportId) : undefined;
	if (!target || !report || !escalates(report, target)) return;
	const url = target.observedUrls[0]!;
	const { states, ladder } = await escalationState(report.id, target.id);
	const plan = escalationPlan(ladder, now);
	const owner = { reportId: report.id, targetId: target.id };
	if (!plan.due.length) {
		await scheduleEscalation(owner, now, params.jobId);
		return;
	}

	const verification = await verifyReportedContent({ reportId: report.id, targetId: target.id, url }, params.signal ? { signal: params.signal } : {}, dependencies.verify ?? {});
	if (!stillAbusive(verification)) {
		await AbuseRepository.appendEvent({ reportId: report.id, targetId: target.id, eventType: ESCALATION_HELD_EVENT, data: { at: now.toISOString(), ...verificationSummary(verification), due: plan.due.map((step) => step.step) } });
		// A takedown is not verified again every day: liveness re-arms the ladder once the site is back.
		if (verification.verdict === "gone") await dropEscalation(target.id);
		// Looked at again after the hold, while the month since the first report lasts.
		else await scheduleEscalation(owner, now, params.jobId);
		return;
	}

	const check = (await listSiteChecksForTargets([target.id])).at(-1);
	const hosting = hostingOf(check?.hosting);
	const caseUrl = abuseEmailCaseUrl(report.submissionId);
	const redirector = await loadRedirectorEscalationContext(report, url);
	const facts: EscalationFacts = {
		...plannedFacts({
			domain: target.normalizedTarget,
			url,
			allegation: report.allegationCategory,
			reportedAt: firstSentAt(states) ?? report.createdAt,
			...(caseUrl ? { caseUrl } : {}),
			hosting: check?.hosting,
			brandUrl: report.legalBrandUrl,
			...(redirector ? { redirector } : {}),
		}),
		verification,
	};
	// Each step stands alone: one provider's failure neither blocks nor repeats another's.
	let failure: unknown;
	let contactedProvider = false;
	for (const step of plan.due) {
		// The check above can take minutes: a step the operator skipped meanwhile is not taken.
		if (takenSteps(await AbuseRepository.listEvents(report.id), target.id).has(step.key)) continue;
		let outcome: Record<string, unknown>;
		try {
			outcome = await takeStep(step, { target, states, facts, ...(hosting ? { hosting } : {}), dependencies });
		} catch (error) {
			// A message that may have gone out is never sent again: the step counts as taken.
			if (!(error instanceof UnknownExternalStateError)) {
				failure ??= error;
				continue;
			}
			outcome = { action: "unknown", error: error.message };
		}
		if (outcome.action === "followed_up" || outcome.action === "reported") contactedProvider = true;
		await AbuseRepository.appendEvent({
			reportId: report.id,
			targetId: target.id,
			...(step.routeId === undefined ? {} : { routeId: step.routeId }),
			eventType: ESCALATION_EVENT,
			data: { level: step.level, step: step.step, ...outcome, verification: verificationSummary(verification) },
		});
	}
	// Pull the next liveness check within a day after escalation contacts a provider,
	// so silent takedowns triggered by late steps are not missed until the next sparse offset.
	if (contactedProvider) await checkSoonAfter(target.id, now, { delayMs: DAY_MS, now });
	// A failed step is retried with the job; only a run whose steps all went through queues the next.
	if (failure !== undefined) throw failure;
	await scheduleEscalation(owner, now, params.jobId);
}

const ESCALATION_TAKEDOWN_LABEL: Partial<Record<SiteCheckState, string>> = {
	cdn_blocked: "blocked behind CDN warning",
	host_suspended: "suspended by host",
	domain_suspended: "domain suspended",
	domain_gone: "domain removed",
	backend_down: "data-collection backend down",
	persistently_unreachable: "persistently unreachable",
};

/**
 * When escalating a redirector or doorway report, gather operational proof:
 * whether its original confirmed destination was already taken down, and any
 * replacement hosts the redirector watch subsequently observed it rotating to.
 */
async function loadRedirectorEscalationContext(report: AbuseReport, feederUrl: string): Promise<RedirectorEscalationContext | undefined> {
	const subject = reportSubjectOf(report.idempotencyKey, undefined);
	if (subject !== "redirector" && subject !== "doorway") return undefined;
	const [originalArtifact] = await AbuseRepository.listArtifacts(report.id, ["original_request"]);
	let parsedOriginal: unknown;
	if (originalArtifact) {
		try {
			parsedOriginal = JSON.parse(Buffer.from(originalArtifact.blob).toString("utf8"));
		} catch {
			parsedOriginal = undefined;
		}
	}
	const original = asRecord(parsedOriginal);
	const role = subject === "doorway" || original?.role === "doorway" ? "doorway" : "redirector";
	const destinationObj = asRecord(original?.destination);
	const destinationUrl = typeof destinationObj?.url === "string" ? destinationObj.url : undefined;
	const destinationSite = destinationUrl ? websiteSite(destinationUrl) : undefined;
	const feederSite = websiteSite(feederUrl);
	let sourceReportId: bigint | undefined;
	if (typeof original?.sourceReportId === "string" && /^\d+$/.test(original.sourceReportId)) {
		sourceReportId = BigInt(original.sourceReportId);
	}

	let destinationTakenDown: RedirectorEscalationContext["destinationTakenDown"];
	const rotated = new Map<string, { host: string; caseUrl?: string }>();
	if (sourceReportId !== undefined) {
		const [sourceTargets, children, sourceEvents] = await Promise.all([
			AbuseRepository.listTargets(sourceReportId),
			SubmissionsEntity.listBySources([`redirector-watch:${sourceReportId.toString()}`]),
			AbuseRepository.listEvents(sourceReportId),
		]);
		const watchEvents = sourceEvents.filter((event) => event.eventType === "redirector_watch.checked");
		if (sourceTargets.length) {
			const checks = await listSiteChecksForTargets(sourceTargets.map((item) => item.id));
			const latest = checks.at(-1);
			if (latest && TAKEN_DOWN_STATES.includes(latest.state)) {
				destinationTakenDown = {
					state: ESCALATION_TAKEDOWN_LABEL[latest.state] ?? latest.state,
					checkedAt: latest.checkedAt.toISOString(),
				};
			}
		}
		for (const child of children) {
			if (child.data.kind !== "website") continue;
			const dest = chainDestination(child.data.website, feederUrl);
			if (!dest) continue;
			const site = websiteSite(dest);
			if (site === feederSite || site === destinationSite || rotated.has(site)) continue;
			const host = new URL(dest).hostname;
			const childUrl = abuseEmailCaseUrl(child.id);
			rotated.set(site, { host, ...(childUrl ? { caseUrl: childUrl } : {}) });
		}
		for (const event of watchEvents) {
			const newSites = Array.isArray(event.data?.newSites) ? event.data.newSites : [];
			for (const entry of newSites) {
				if (typeof entry !== "string" || !entry || entry === feederSite || entry === destinationSite || rotated.has(entry)) continue;
				rotated.set(entry, { host: entry });
			}
		}
	}

	return {
		role,
		...(destinationUrl ? { destinationUrl } : {}),
		...(destinationTakenDown ? { destinationTakenDown } : {}),
		...(rotated.size ? { rotatedDestinations: [...rotated.values()] } : {}),
	};
}
