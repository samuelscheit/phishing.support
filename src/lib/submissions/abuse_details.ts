import { AbuseRepository } from "@/lib/abuse/repository";
import { safePublicError } from "@/lib/abuse/security/security";
import { getProviderSubmissionProvider } from "@/lib/abuse/providers/submission_registry_default";
import { buildProviderReportNarrative, reportAccess, type ReportAccess } from "@/lib/abuse/providers/kit/report_payload";
import { websiteAccessSteps } from "@/lib/abuse/access_steps";
import { abuseEmailCaseUrl } from "@/lib/abuse/mail/draft";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { reportSite } from "@/lib/campaign/members";
import type { Submission } from "@/lib/db/schema";
import type { JobType, AbuseMailClassification, AbuseProviderRoute, AbuseReport } from "@/lib/abuse/schema";
import { describeDecisionFollowUp, type DecisionFollowUpSummary } from "@/lib/abuse/followup/describe";
import { asRecord } from "../util/values";
import { parseFunnelPartyTarget, type FunnelPartyTarget } from "@/lib/abuse/funnel/target";
import type { CleanMailText } from "@/lib/abuse/mail/clean_text";
import { readProviderMessage, type ReadMessage } from "@/lib/abuse/providers/message_decision";
import { listSiteChecksForReport, livenessJobKey } from "@/lib/liveness/repository";
import { siteHistory, siteObservations, type SiteObservation } from "@/lib/liveness/observations";
import { hostMovesOf, type HostMove } from "@/lib/liveness/moves";
import type { ProviderDecision } from "@/lib/abuse/providers/submission_contracts";
import { organisationOf, type Organisation } from "@/lib/provider_stats/organisation";
import { FaviconStore } from "@/lib/favicon/store";
import { roleOf, type ProviderRole } from "@/lib/provider_stats/role";
import { routeEventFacts, routeOutcomeOf, type RouteOutcome } from "@/lib/provider_stats/route_outcome";
import { plannedEscalation, type PlannedEscalationStep } from "./planned_escalation";
import { reportSubjectOf, type ReportSubject } from "@/lib/abuse/case_report_subject";
import { REPORT_RETRACTED_EVENT } from "@/lib/abuse/retraction/events";
import type { RotationCoverage } from "./rotations";

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

const INTERNAL_REPLY_ADDRESS = /^abuse-[0-9a-f]{16,}@/i;
const INTERNAL_OUTBOUND_MIME_NAME = /^outbound-abuse-[0-9a-f]{16,}@/i;

export function publicArtifactName(artifact: { kind: string; name: string | null }): string {
	const name = artifact.name || "artifact";
	if (artifact.kind === "outbound_mail_mime" && INTERNAL_OUTBOUND_MIME_NAME.test(name)) {
		return "outbound-email.eml";
	}
	return name;
}

function publicArtifact(artifact: SubmissionReportArtifact): SubmissionReportArtifact {
	const name = publicArtifactName(artifact);
	return name === artifact.name ? artifact : { ...artifact, name };
}

/** One sent report or received reply on a route. Raw MIME and attachments are report artifacts. */
export type SubmissionReportMessage = {
	id: bigint;
	direction: "outbound" | "inbound";
	kind: string;
	status: string;
	classification: AbuseMailClassification | null;
	fromAddress: string | null;
	toAddresses: string[];
	subject: string | null;
	/** The body as clean text, with our report as the provider quoted it back split off; null for a review-state record or an empty body. */
	text: CleanMailText | null;
	/** A review state the provider's API reported ("accepted", "denied" with its reason), recorded by our poll: no message of the provider's own. */
	providerState: ReadMessage["providerState"];
	/** What the provider decided, as this message or state says it, read by the provider's own rules. */
	decision: ProviderDecision | null;
	rawArtifactId: bigint | null;
	attachmentArtifactIds: string[];
	/** An outbound answer to a provider's review decision, not the report itself. */
	decisionReply: boolean;
	/** An outbound message telling the provider that the reported site moved (abuse/host_move). */
	moveNotice: boolean;
	/** An outbound message withdrawing the report: the case was retracted as a false positive (abuse/retraction). */
	retraction: boolean;
	occurredAt: Date;
};

/** Work queued or currently running on a route that the case page tells as what happens now or next. */
export type RouteNextWork = { kind: "receipt_lookup" | "status_check" | "decision_answer" | "submission"; at: Date; running?: boolean };

const NEXT_WORK: Partial<Record<JobType, RouteNextWork["kind"]>> = {
	find_provider_receipt: "receipt_lookup",
	poll_provider_correspondence: "status_check",
	follow_up_provider_decision: "decision_answer",
	submit_provider: "submission",
	send_email: "submission",
	run_portal: "submission",
};

/** One provider route of the submission's report: an abuse mailbox, a direct provider, or a historical record. */
export type SubmissionReportRoute = {
	id: bigint;
	provider: string;
	/** The company the route reaches, named as people know it ("Cloudflare", "Sollutium-NL"). */
	organisation: string;
	/** Our copy of the company's website icon, once fetched; the pages show its initials until then. */
	icon: string | null;
	/** The part the company plays for the target: registrar, host, CDN, blocklist. */
	role: ProviderRole;
	/** How the report was filed: "email", or the provider's own channel ("dashboard API", "web form"). */
	channel: string;
	/** How the provider answered, as the provider statistics count it. */
	outcome: RouteOutcome;
	/** The route another route's answer led to: the host Cloudflare named for a proxied site. */
	namedBy: { routeId: bigint; organisation: string } | null;
	/** Queued work on the route, soonest first. */
	nextWork: RouteNextWork[];
	routeType: string;
	target: string;
	/** The mailbox a mail route sends to, once resolved and verified. */
	recipient: string | null;
	status: string;
	executionStatus: string | null;
	/** Provider-specific text; absent for mail routes, whose text is in `messages`. */
	body: string | null;
	bodySource: "prepared" | "preview" | "historical" | null;
	observedUrls: string[];
	submittedTargets: string[];
	confirmationId: string | null;
	confirmationText: string | null;
	finalUrl: string | null;
	error: string | null;
	/** Evidence/generated artifact IDs submitted with this route's initial provider/portal run. */
	submittedArtifactIds: string[];
	messages: SubmissionReportMessage[];
	/** How each review decision the provider sent was answered, or why it was not. */
	decisionFollowUps: DecisionFollowUpSummary[];
	/** The escalation steps still to come on this route if the provider does not act, soonest first. */
	escalation: PlannedEscalationStep[];
	createdAt: Date;
	updatedAt: Date;
};

export type SubmissionReportArtifact = {
	id: bigint;
	name: string;
	kind: string;
	mimeType: string;
	size: number;
	sha256: string;
	routeId: bigint | null;
	runId: bigint | null;
	createdAt: Date;
};

/** Artifact IDs referenced by a provider run's payload (`evidence`, `screenshot`, `source`, or portal `evidence[]`) plus generated submission attachments. */
function submittedArtifactIdsForRoute(
	routeId: bigint,
	providerPayload: unknown,
	artifacts: readonly SubmissionReportArtifact[],
): string[] {
	const knownIds = new Set(artifacts.map((artifact) => String(artifact.id)));
	const ids: string[] = [];
	const add = (value: unknown) => {
		if (typeof value === "string" && knownIds.has(value) && !ids.includes(value)) ids.push(value);
	};
	const payload = asRecord(providerPayload);
	if (payload) {
		for (const key of ["evidence", "screenshot", "source"] as const) {
			const entry = payload[key];
			if (Array.isArray(entry)) {
				for (const item of entry) add(asRecord(item)?.artifactId);
			} else {
				add(asRecord(entry)?.artifactId);
			}
		}
	}
	for (const artifact of artifacts) {
		if (artifact.routeId === routeId && artifact.kind === "provider_submission_attachment") {
			add(String(artifact.id));
		}
	}
	return ids;
}

/** "Sollutium-NL - SOLLUTIUM EU Sp z.o.o., PL" → "Sollutium-NL"; "NameSilo Phishing Report" → "NameSilo". */
function shortProviderName(displayName: string): string {
	return displayName.split(" - ")[0]!.replace(/\s+(?:abuse(?: team| desk| contact)?|(?:fraud & )?phishing report|abuse report)$/i, "").trim() || displayName;
}

/** A known company by its own name; another by the name its route carries, not its mailbox domain. */
function organisationName(route: Pick<AbuseProviderRoute, "providerDisplayName">, organisation: Organisation): string {
	return organisation.role ? organisation.name : shortProviderName(route.providerDisplayName);
}

export type SubmissionReport = {
	id: bigint;
	/** The website or email case the report was made from; null for reports made through the API. */
	submissionId: bigint | null;
	/** The case's own report of a site (or of its email), rather than one derived from its evidence (a data drop, a payload host, a redirector). */
	primary: boolean;
	/** What the report is about for its case. */
	subject: ReportSubject;
	/** What the report is about: its first target. */
	target: string | null;
	/** On shared origins a tenant is identified by its path as well as the hostname. */
	tenant?: string;
	/** Cancellations also include duplicate merges and dismissed holds. */
	withdrawnAt?: Date;
	/** Other cases that confirmed the same site, or led to the same affiliate, while this report was open, and joined it instead of a report of their own. */
	joinedCases: bigint[];
	/** For a deceptive funnel's report: the business it goes to and the affiliate it is about. */
	funnelParty?: FunnelPartyTarget;
	description: string;
	allegationCategory?: string;
	status: string;
	createdAt: Date;
	updatedAt: Date;
	routes: SubmissionReportRoute[];
	artifacts: SubmissionReportArtifact[];
	/** Where the reported site moved after the report, oldest first (liveness/host_move.ts). */
	hostMoves: HostMove[];
	/** The latest liveness check of the reported site, when there was one. */
	latestCheck: SiteObservation | null;
	/** First verified removal, retained even if the site responds again. */
	firstDownAt?: Date;
	confirmedRemovalAt?: Date;
	confirmedRecurrenceAt?: Date;
	rotations?: RotationCoverage;
	/** The actual queued check. The nominal schedule cannot account for retries or holds. */
	nextCheckAt?: Date;
	/** The escalation steps still to come for the whole site (oversight bodies, the operator's decision), soonest first. */
	siteEscalation: PlannedEscalationStep[];
	/** When this view was read: what "due" and "in 2 days" are counted from. */
	viewedAt: Date;
};

/**
 * Read a pinned provider-specific draft without exposing its complete payload.
 * Historical runs that predate provider-specific drafts show a reference
 * preview instead of the analysis excerpt they were filed with.
 */
/** Why the route reached its current status: the reason its latest change to that status recorded. */
function statusReason(events: ReadonlyArray<{ eventType: string; data: unknown; createdAt: Date }>, status: string): string | undefined {
	const changes = events.filter((event) => event.eventType === "route.status_changed" && asRecord(event.data)?.to === status);
	const latest = changes.reduce<(typeof changes)[number] | undefined>((last, event) => !last || event.createdAt >= last.createdAt ? event : last, undefined);
	const reason = asRecord(latest?.data)?.reason;
	return typeof reason === "string" && reason ? reason : undefined;
}

function providerReportBody(params: {
	providerRegistryKey: string;
	providerPayload: unknown;
	target: string;
	observedUrls: string[];
	description: string;
	allegationCategory?: string;
	legalBrandUrl?: string | null;
} & ReportAccess): { body: string; bodySource: "prepared" | "preview" | "historical" } {
	const payload = asRecord(params.providerPayload);
	// A prepared provider text or a migrated record's own text is shown verbatim.
	if (payload?.adapter === "historical_report") {
		const body = nonEmptyString(payload.body);
		if (body) return { body, bodySource: "historical" };
	}
	const prepared = [
		asRecord(payload?.report)?.reason,
		asRecord(payload?.report)?.explanation,
		asRecord(payload?.report)?.justification,
		asRecord(payload?.form)?.justification,
	].map(nonEmptyString).find(Boolean);
	if (prepared) return { body: prepared, bodySource: "prepared" };

	const provider = getProviderSubmissionProvider(params.providerRegistryKey);
	const preview = provider?.buildReportPreview?.({
		target: params.target,
		observedUrls: params.observedUrls,
		description: params.description,
		...(params.allegationCategory ? { allegationCategory: params.allegationCategory } : {}),
		legalBrandUrl: params.legalBrandUrl,
		...reportAccess(params),
	}) ?? buildProviderReportNarrative({
		provider: "generic",
		target: params.target,
		observedUrls: params.observedUrls,
		description: params.description,
		...(params.allegationCategory ? { allegationCategory: params.allegationCategory } : {}),
		...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
		...reportAccess(params),
		maximumLength: 1_000,
	});
	return {
		body: preview ?? "A provider-specific report draft will be shown when this route is prepared.",
		bodySource: payload ? "historical" : "preview",
	};
}

/**
 * The reports with their routes and correspondence, in their order: every
 * table is read once for all of them, so a page or feed of many reports
 * costs a fixed number of queries.
 */
async function hydrateReports(reports: readonly AbuseReport[], now: Date): Promise<SubmissionReport[]> {
	if (!reports.length) return [];
	const ids = reports.map((report) => report.id);
	const [targets, routes, runs, messages, artifacts, events, joinedCases, queuedJobs, checks] = await Promise.all([
		AbuseRepository.listTargetSummaries(ids),
		AbuseRepository.listRouteSummaries(ids),
		AbuseRepository.listProviderRunsForReport(ids),
		AbuseRepository.listMailForReport(ids),
		AbuseRepository.listArtifactMetadata(ids),
		AbuseRepository.listNonJobEvents(ids),
		AbuseRepository.listJoinedCaseLinks(ids),
		AbuseRepository.listActiveJobsForReport(ids),
		listSiteChecksForReport(ids),
	]);
	const byReport = <T extends { reportId: bigint | null }>(rows: readonly T[]) => Map.groupBy(rows, (row) => row.reportId);
	// Only reports with a queued `escalate_target` job need `resolutionSnapshot` (for planned follow-up greetings).
	const escalatingReportIds = [...new Set(queuedJobs.filter((job) => job.jobType === "escalate_target" && job.reportId !== null).map((job) => job.reportId!))];
	const fullRoutesById = escalatingReportIds.length
		? new Map((await AbuseRepository.listRoutes(escalatingReportIds)).map((route) => [route.id, route.resolutionSnapshot]))
		: new Map<bigint, Record<string, unknown>>();
	const routesWithOptionalSnapshot = routes.map((route) => ({ ...route, resolutionSnapshot: fullRoutesById.get(route.id) ?? {} }));
	const rows = { targets: byReport(targets), routes: byReport(routesWithOptionalSnapshot), runs: byReport(runs), messages: byReport(messages), artifacts: byReport(artifacts), events: byReport(events), queuedJobs: byReport(queuedJobs), checks: byReport(checks), joinedCases: byReport(joinedCases) };
	// A provider's draft preview tells the reviewer how the case's walk reached the content.
	const previewed = new Set(routes.filter((route) => route.routeType === "provider_submission").map((route) => route.reportId));
	const submissions = new Map((await SubmissionsEntity.getMany([...new Set(reports.flatMap((report) => (report.submissionId !== null && previewed.has(report.id) ? [report.submissionId] : [])))])).map((submission) => [submission.id, submission]));
	const icons = await FaviconStore.iconsFor(routes.flatMap((route) => organisationOf(route).site ?? []));
	return reports.map((report) => hydrateSubmissionReport(report, now, {
		targets: rows.targets.get(report.id) ?? [],
		routes: rows.routes.get(report.id) ?? [],
		runs: rows.runs.get(report.id) ?? [],
		messages: rows.messages.get(report.id) ?? [],
		artifacts: (rows.artifacts.get(report.id) ?? []).map(({ reportId: _, ...artifact }) => artifact),
		events: rows.events.get(report.id) ?? [],
		joinedCases: (rows.joinedCases.get(report.id) ?? []).map(({ submissionId }) => submissionId),
		queuedJobs: rows.queuedJobs.get(report.id) ?? [],
		checks: rows.checks.get(report.id) ?? [],
		submission: report.submissionId === null ? undefined : submissions.get(report.submissionId),
		icons,
	}));
}

type ReportRows = {
	targets: Awaited<ReturnType<typeof AbuseRepository.listTargetSummaries>>;
	routes: Array<Awaited<ReturnType<typeof AbuseRepository.listRouteSummaries>>[number] & { resolutionSnapshot: Record<string, unknown> }>;
	runs: Awaited<ReturnType<typeof AbuseRepository.listProviderRunsForReport>>;
	messages: Awaited<ReturnType<typeof AbuseRepository.listMailForReport>>;
	artifacts: Array<Omit<Awaited<ReturnType<typeof AbuseRepository.listArtifactMetadata>>[number], "reportId">>;
	events: Awaited<ReturnType<typeof AbuseRepository.listNonJobEvents>>;
	joinedCases: bigint[];
	queuedJobs: Awaited<ReturnType<typeof AbuseRepository.listActiveJobsForReport>>;
	checks: Awaited<ReturnType<typeof listSiteChecksForReport>>;
	submission: Submission | undefined;
	icons: Map<string, string>;
};

function hydrateSubmissionReport(report: AbuseReport, now: Date, { targets, routes, runs, messages, artifacts, events, joinedCases, queuedJobs, checks, submission, icons }: ReportRows): SubmissionReport {
	const website = submission?.data.kind === "website" ? submission.data.website : undefined;
	const caseUrl = abuseEmailCaseUrl(report.submissionId);
	const followUpsByRoute = new Map<bigint, DecisionFollowUpSummary[]>();
	for (const event of events) {
		const summary = event.routeId ? describeDecisionFollowUp(event) : undefined;
		if (!summary) continue;
		followUpsByRoute.set(event.routeId!, [...(followUpsByRoute.get(event.routeId!) ?? []), summary]);
	}
	const eventsByRoute = Map.groupBy(events, (event) => event.routeId);
	const targetsById = new Map(targets.map((target) => [target.id, target]));
	const latestRunByRoute = new Map<bigint, (typeof runs)[number]>();
	for (const run of runs) if (!latestRunByRoute.has(run.routeId)) latestRunByRoute.set(run.routeId, run);
	const messagesByRoute = Map.groupBy(messages, (message) => message.routeId);
	const routeOfMessage = new Map(messages.map((message) => [String(message.id), message.routeId]));
	const organisations = new Map(routes.map((route) => {
		const organisation = organisationOf(route);
		return [route.id, { organisation, name: organisationName(route, organisation) }];
	}));

	const sentOutboundMimeIds = new Set(
		messages
			.filter((message) => message.direction === "outbound" && message.status === "sent" && message.rawArtifactId !== null)
			.map((message) => message.rawArtifactId!),
	);
	const publicArtifacts = artifacts
		.filter((artifact) => artifact.kind !== "outbound_mail_mime" || sentOutboundMimeIds.has(artifact.id))
		.map(publicArtifact);

	/** A stored message as the case page shows it: its text cleaned, a review state told apart, and internal mail correlation tokens omitted. */
	const messageView = (route: Pick<AbuseProviderRoute, "providerRegistryKey">, message: (typeof messages)[number]): SubmissionReportMessage => {
		const { providerState, text, decision } = readProviderMessage(route, message);
		return {
			id: message.id,
			direction: message.direction,
			kind: message.kind,
			status: message.status,
			classification: message.classification,
			fromAddress: message.fromAddress,
			toAddresses: message.toAddresses.filter((address) => !INTERNAL_REPLY_ADDRESS.test(address.trim())),
			subject: message.subject,
			text,
			providerState,
			decision: decision ?? null,
			rawArtifactId: message.direction === "outbound" && message.status !== "sent" ? null : message.rawArtifactId,
			attachmentArtifactIds: message.attachmentArtifactIds,
			decisionReply: message.direction === "outbound" && Boolean(message.correlationKey?.startsWith("decision-follow-up:")),
			moveNotice: message.direction === "outbound" && Boolean(message.correlationKey?.startsWith("host-move:")),
			retraction: message.direction === "outbound" && Boolean(message.correlationKey?.startsWith("retraction:")),
			occurredAt: message.occurredAt,
		};
	};

	const funnelParty = report.idempotencyKey?.startsWith("funnel:") && targets[0] ? parseFunnelPartyTarget(targets[0].normalizedTarget) : undefined;
	const siteTarget = targets[0]?.id;
	const site = targets[0] && reportSite(targets[0]);
	const withdrawnAt = events.find((event) => event.eventType === REPORT_RETRACTED_EVENT)?.createdAt;
	const siteChecks = checks.filter((check) => check.targetId === siteTarget);
	const history = siteHistory(siteTarget === undefined ? [] : siteObservations(siteTarget, siteChecks, events));
	const nextCheckAt = siteTarget === undefined ? undefined : queuedJobs.find((job) =>
		job.jobType === "check_site_liveness" && job.status === "queued" && job.dedupeKey === livenessJobKey(siteTarget),
	)?.nextAttemptAt;
	const views = routes
		.filter((route) => route.routeType !== "manual_unroutable" || routes.length === 1)
		.map((route) => {
			const target = targetsById.get(route.targetId);
			const run = latestRunByRoute.get(route.id);
			const stored = messagesByRoute.get(route.id) ?? [];
			const routeMessages = stored.map((message) => messageView(route, message));
			const { organisation, name } = organisations.get(route.id)!;
			const sourceMessage = asRecord(route.resolverProvenance)?.sourceMessageId;
			const namedByRoute = typeof sourceMessage === "string" ? routeOfMessage.get(sourceMessage) : undefined;
			const outcome = routeOutcomeOf({
				routeType: route.routeType,
				status: route.status,
				createdAt: route.createdAt,
				...routeEventFacts(eventsByRoute.get(route.id) ?? []),
				messages: stored,
			});
			const draft = route.routeType === "provider_submission"
				? providerReportBody({
					providerRegistryKey: route.providerRegistryKey,
					providerPayload: run?.providerPayload,
					target: target?.normalizedTarget ?? "Unknown target",
					observedUrls: target?.observedUrls ?? [],
					description: report.description,
					allegationCategory: report.allegationCategory,
					legalBrandUrl: report.legalBrandUrl,
					...reportAccess({ ...(website ? { accessSteps: websiteAccessSteps(website, target?.observedUrls ?? []) } : {}), ...(caseUrl ? { caseUrl } : {}) }),
				})
				: undefined;
			return {
				id: route.id,
				provider: route.providerDisplayName,
				organisation: name,
				icon: (organisation.site && icons.get(organisation.site)) ?? null,
				role: roleOf(route, target?.targetType ?? "domain", organisation),
				channel: route.routeType === "email" ? "email" : getProviderSubmissionProvider(route.providerRegistryKey)?.channel ?? "online form",
				outcome,
				namedBy: namedByRoute !== undefined && namedByRoute !== route.id ? { routeId: namedByRoute, organisation: organisations.get(namedByRoute)?.name ?? "another provider" } : null,
				nextWork: queuedJobs.flatMap((job) => {
					const kind = NEXT_WORK[job.jobType];
					return job.routeId === route.id && kind ? [{ kind, at: job.nextAttemptAt, ...(job.status === "running" ? { running: true } : {}) }] : [];
				}),
				routeType: route.routeType,
				recipient: route.verifiedEmail ?? null,
				target: target?.normalizedTarget ?? "Unknown target",
				status: route.status,
				executionStatus: run?.executionStatus ?? null,
				body: draft?.body ?? null,
				bodySource: draft?.bodySource ?? null,
				observedUrls: target?.observedUrls ?? [],
				submittedTargets: run?.submittedTargets ?? [],
				confirmationId: run?.confirmationId ?? null,
				confirmationText: run?.confirmationText ?? null,
				finalUrl: run?.finalUrl ?? null,
				error: safePublicError(route.status, statusReason(eventsByRoute.get(route.id) ?? [], route.status) ?? run?.failureReason ?? target?.disposition, { key: route.providerRegistryKey, name }) ?? null,
				submittedArtifactIds: submittedArtifactIdsForRoute(route.id, run?.providerPayload, publicArtifacts),
				messages: routeMessages,
				decisionFollowUps: followUpsByRoute.get(route.id) ?? [],
				createdAt: run?.createdAt ?? route.createdAt,
				updatedAt: run?.updatedAt ?? route.updatedAt,
			};
		});
	const planned = plannedEscalation({ report, targets, routes, views, events, checks, queuedJobs, now });
	return {
		id: report.id,
		submissionId: report.submissionId,
		primary: !report.idempotencyKey,
		subject: reportSubjectOf(report.idempotencyKey, targets[0]?.normalizedTarget),
		target: targets[0]?.normalizedTarget ?? null,
		...(site && site !== targets[0]?.normalizedTarget ? { tenant: site } : {}),
		...(withdrawnAt ? { withdrawnAt } : {}),
		joinedCases,
		...(funnelParty ? { funnelParty } : {}),
		description: report.description,
		allegationCategory: report.allegationCategory,
		status: report.status,
		createdAt: report.createdAt,
		updatedAt: report.updatedAt,
		routes: views.map((view) => ({ ...view, escalation: planned.filter((step) => step.routeId === view.id) })),
		artifacts: publicArtifacts,
		hostMoves: hostMovesOf(events).filter((move) => move.targetId === String(siteTarget)),
		...history,
		...(nextCheckAt ? { nextCheckAt } : {}),
		siteEscalation: planned.filter((step) => step.routeId === undefined),
		viewedAt: now,
	};
}

/** The given reports with their provider routes and correspondence, in the order asked for; unknown ids are left out. Planned steps are told as of `now`. */
export async function getReportsByIds(reportIds: readonly bigint[], now = new Date()): Promise<SubmissionReport[]> {
	const found = new Map((await AbuseRepository.listReportsByIds(reportIds)).map((report) => [report.id, report]));
	return hydrateReports([...new Set(reportIds)].flatMap((id) => found.get(id) ?? []), now);
}

/**
 * Every report of a submission, with its provider routes and correspondence:
 * its own reports (each confirmed site's first, then those derived from
 * them), then the open reports of other cases it joined for a site they
 * already report (`submissionId` names the owning case).
 */
export async function getReportsForSubmission(submissionId: bigint, now = new Date()): Promise<SubmissionReport[]> {
	return (await getReportsForSubmissions([submissionId], now)).get(submissionId) ?? [];
}

/** Multiple linked cases may share a primary report. Hydrate its history once. */
export async function getReportsForSubmissions(ids: readonly bigint[], now = new Date()): Promise<Map<bigint, SubmissionReport[]>> {
	if (!ids.length) return new Map();
	const [owned, joined] = await Promise.all([
		AbuseRepository.listReportsForSubmission(ids),
		AbuseRepository.listJoinedReportLinksForSubmission(ids),
	]);
	const distinct = new Map([...owned, ...joined.map(({ report }) => report)].map((report) => [report.id, report]));
	const hydrated = new Map((await hydrateReports([...distinct.values()], now)).map((report) => [report.id, report]));
	const owners = Map.groupBy(owned, (report) => report.submissionId);
	const links = Map.groupBy(joined, (link) => link.submissionId);
	return new Map(ids.map((id) => {
		const own = (owners.get(id) ?? []).map((report) => hydrated.get(report.id)!);
		const shared = (links.get(id) ?? []).map(({ report, role }) => ({ ...hydrated.get(report.id)!, primary: role === "primary" }));
		return [id, [...own.filter((report) => report.primary), ...own.filter((report) => !report.primary), ...shared]];
	}));
}
