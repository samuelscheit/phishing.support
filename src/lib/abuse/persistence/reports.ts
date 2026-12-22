import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, like, ne, or, sql } from "drizzle-orm";

import { getDb, type DbExecutor, type Transaction } from "../../db";
import { submissions } from "../../db/schema";
import { siteGroupOf } from "../../network/registered_domain";
import { isOwnServiceHost, isOwnServiceUrl } from "../../network/service_identity";
import { generateId, idList } from "../../db/ids";
import type { ReporterMetadata } from "../../http/reporter_headers";
import type { ValidatedAbuseReportRequest } from "../contracts";
import {
	jobs,
	abuseArtifacts,
	abuseEvents,
	abuseProviderRoutes,
	abuseProviderRuns,
	abuseReportCases,
	abuseReports,
	abuseTargets,
	type AbuseProviderRoute,
	type AbuseReport,
	type AbuseReportCaseRole,
	type AbuseReportStatus,
	type AbuseTargetType,
} from "../schema";
import { AbuseInputError, createIdempotentTrackingToken, createTrackingToken, hashTrackingToken } from "../security/security";
import { listArtifacts } from "./artifacts";
import { activeJobByDedupeKey, insertQueuedJob } from "./jobs";
import { insertArtifact, now, recordEvent } from "./shared";
import { RetractedSiteError, retractedSiteGroupIn, targetSiteGroup } from "./retraction";
import { stableJson } from "../../util/hash";
import { siteChecks, type SiteCheckState } from "../../liveness/schema";
import { hasPathTenants, websiteSite } from "../../website/info/site";
import { DAY_MS } from "../../util/date_time";
import { asRecord } from "../../util/values";

function selectExistingIdempotentReport(tx: Transaction, idempotencyKey: string) {
	return tx
		.select({ id: abuseReports.id, requestPayloadHash: abuseReports.requestPayloadHash, trackingTokenHash: abuseReports.trackingTokenHash })
		.from(abuseReports)
		.where(eq(abuseReports.idempotencyKey, idempotencyKey))
		.get();
}

export type CreatedAbuseReport = {
	reportId: bigint;
	trackingToken: string;
	created: boolean;
	/** Set when the site already had an open report of another case, which now names this case too. */
	joined?: { submissionId: bigint };
};

/** Reports that ended without reaching any provider, or were canceled: they stand for nothing any more. */
const ENDED_REPORT_STATUSES = new Set<AbuseReportStatus>(["insufficient_evidence", "no_route", "failed", "canceled"]);
/**
 * Reports an immediately-sendable case does not join: those that ended, those
 * an operator must still decide on (`needs_human`), and those still held in
 * `awaiting_malware_proof` with zero providers contacted. A later ready-to-send
 * case reports their subject anew with its own evidence.
 */
const UNJOINABLE_REPORT_STATUSES = new Set<AbuseReportStatus>([...ENDED_REPORT_STATUSES, "needs_human", "awaiting_malware_proof"]);
/** Another report that is itself held in `awaiting_malware_proof` may join an existing held report so duplicates do not pile up. */
const MALWARE_HOLD_UNJOINABLE_STATUSES = new Set<AbuseReportStatus>([...ENDED_REPORT_STATUSES, "needs_human"]);
/** Statuses that cannot supersede a verified held report: unsent/ended reports, holds, and `investigating` reports that may themselves become held. */
const RELEASE_DUPLICATE_EXCLUDED_STATUSES = new Set<AbuseReportStatus>([...UNJOINABLE_REPORT_STATUSES, "investigating"]);
/**
 * Takedown states that prove the domain or host itself was actually taken away
 * by its registrar or hoster, so seeing the site live again means it genuinely
 * returned and warrants a fresh report within the join window.
 * `cdn_blocked` (interstitial in front of a still-live origin), `backend_down`
 * (the phishing page itself is still up), and `persistently_unreachable`
 * (cloaked or intermittent hosts) still count as neutralized for reporting and
 * stats (`TAKEN_DOWN_STATES`) but do NOT reopen a site group for duplicate
 * re-reporting.
 */
export const REOPENABLE_TAKEDOWN_STATES: readonly SiteCheckState[] = ["domain_suspended", "domain_gone", "host_suspended"];
/**
 * How long a report stays the one report of its site for later cases. A host
 * that ignored it this long, or a site that came back after its registrar/host
 * takedown, is reported again with the newer case's evidence.
 */
export const REPORT_JOIN_WINDOW_MS = 30 * DAY_MS;

/**
 * What a case's report is about, so that it is reported once across cases: a
 * later case that finds the same subject joins the open report of the case
 * that reported it first (`abuse_report_cases`) instead of filing a second
 * report. A report that ended unsent, awaits an operator, awaits malware proof
 * (for ready-to-send callers), is older than the window, or whose target our
 * checks confirmed removed at the registrar/host layer is reported anew.
 */
export type ReportSubject =
	/**
	 * A domain or IP site group (`websiteReportSubject`): matches every
	 * non-campaign case report (primary website, payload-host, data-drop,
	 * exfiltration collector, redirector, doorway, forged-validator) whose
	 * primary target (`ordinal = 0`) lies in `group` (`targetDedupeGroup`).
	 */
	| { site: string; group: string; windowMs?: number }
	/**
	 * A canonical service-account target (`telegram-bot:<id>`,
	 * `discord-webhook:<id>`, `banxa-merchant:<id>`, `onramper-key:<id>`,
	 * `short-link:<provider>:<slug>`, etc.): matches every non-campaign case
	 * report whose primary target (`ordinal = 0`) equals `target`.
	 */
	| { target: string; windowMs: number }
	/** A subject its reports name in their idempotency keys, `<key>:<submission id>`: a deceptive funnel's business and affiliate. */
	| { key: string; windowMs: number };

/** A website report's subject: the site its first URL names, and that site's group. */
export function websiteReportSubject(url: string): Extract<ReportSubject, { site: string; group: string }> {
	return { site: websiteSite(url), group: siteGroupOf(url).key };
}

/**
 * Canonical deduplication subject for a single-target report request, derived
 * from its primary target (`ordinal = 0`). Returns `undefined` for report
 * families intentionally scoped per-submission or per-item (email phishing
 * reports, multi-target reports, X posts `x-post:*`, campaign referrals).
 */
export function reportSubjectForRequest(request: Pick<ValidatedAbuseReportRequest, "targets" | "idempotencyKey">): ReportSubject | undefined {
	if (request.targets.length !== 1) return undefined;
	const primary = request.targets[0]!;
	// Each X post ID is its own DSA notice (`x-post:<postId>`), even when one account posts several ads.
	if (request.idempotencyKey?.startsWith("x-post:")) return undefined;
	if (primary.targetType === "domain" || primary.targetType === "ip") {
		const group = targetDedupeGroup(primary);
		if (!group) return undefined;
		return { site: targetSite(primary), group };
	}
	if (primary.targetType === "service_account") {
		return { target: primary.normalizedTarget, windowMs: REPORT_JOIN_WINDOW_MS };
	}
	return undefined;
}

/** The site a report's target stands for: its first reported URL's, else its host. */
function targetSite(target: { normalizedTarget: string; observedUrls: string[] }): string {
	try {
		return target.observedUrls[0] ? websiteSite(target.observedUrls[0]) : formatHostForUrl(target.normalizedTarget);
	} catch {
		return formatHostForUrl(target.normalizedTarget);
	}
}

/** Wrap a bare IPv6 literal in brackets for URL construction; leave domains and IPv4 as-is. */
function formatHostForUrl(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Extract the bare host/IP stored in `abuse_targets.normalized_target` from a site-group key (stripping path suffix and IPv6 brackets). */
function hostFromGroup(group: string): string {
	return group.split("/")[0]!.replace(/^\[(.*)\]$/, "$1");
}

type SubjectReport = {
	id: bigint;
	submissionId: bigint | null;
	idempotencyKey: string | null;
	status: AbuseReportStatus;
	createdAt: Date;
	/** Whether this report ever reached a registrar/host takedown state (closes `standing()` so a revived site opens a fresh report). */
	takenDown: boolean;
	/** Latest liveness check state on this report, if any. */
	latestCheckState: SiteCheckState | null;
	/** Timestamp (epoch ms) of the latest liveness check on this report, if any. */
	latestCheckAtMs: number | null;
	/** Row ID of the latest liveness check on this report, if any (tie-breaker for same-ms checks). */
	latestCheckId: bigint | null;
	site?: string;
};

const REOPENABLE_TAKEDOWN_STATE_SET = new Set<SiteCheckState>(REOPENABLE_TAKEDOWN_STATES);

const reportColumns = (tx: DbExecutor) => {
	const takedown = tx.select({ id: siteChecks.id }).from(siteChecks)
		.where(and(eq(siteChecks.reportId, abuseReports.id), inArray(siteChecks.state, [...REOPENABLE_TAKEDOWN_STATES])));
	const latestCheckState = sql<SiteCheckState | null>`(SELECT ${siteChecks.state} FROM ${siteChecks} WHERE ${siteChecks.reportId} = ${abuseReports.id} ORDER BY ${siteChecks.checkedAt} DESC, ${siteChecks.id} DESC LIMIT 1)`;
	const latestCheckAtMs = sql<number | null>`(SELECT ${siteChecks.checkedAt} FROM ${siteChecks} WHERE ${siteChecks.reportId} = ${abuseReports.id} ORDER BY ${siteChecks.checkedAt} DESC, ${siteChecks.id} DESC LIMIT 1)`.mapWith((value) => (value === null || value === undefined ? null : Number(value)));
	const latestCheckId = sql<bigint | null>`(SELECT ${siteChecks.id} FROM ${siteChecks} WHERE ${siteChecks.reportId} = ${abuseReports.id} ORDER BY ${siteChecks.checkedAt} DESC, ${siteChecks.id} DESC LIMIT 1)`.mapWith((value) => (value === null || value === undefined ? null : BigInt(value)));
	return {
		id: abuseReports.id,
		submissionId: abuseReports.submissionId,
		idempotencyKey: abuseReports.idempotencyKey,
		status: abuseReports.status,
		createdAt: abuseReports.createdAt,
		takenDown: exists(takedown).mapWith(Boolean),
		latestCheckState,
		latestCheckAtMs,
		latestCheckId,
	};
};

/** The site group a report's target stands for. */
function targetGroup(target: { normalizedTarget: string; observedUrls: string[] }): string {
	try {
		return siteGroupOf(target.observedUrls[0] ?? `https://${formatHostForUrl(target.normalizedTarget)}/`).key;
	} catch {
		return target.normalizedTarget;
	}
}

/**
 * Every non-campaign case report of a domain/IP site group, oldest first:
 * primary website reports, payload hosts, data drops, exfiltration collectors,
 * redirectors, doorways, and forged validators whose primary target (`ordinal = 0`)
 * lies in `group`. Email reports name `phishing-email` at ordinal 0 and their
 * sending IP at ordinal 1, so they are excluded.
 */
function siteGroupReports(tx: DbExecutor, group: string): SubjectReport[] {
	const host = hostFromGroup(group);
	return tx
		.select({ ...reportColumns(tx), targetType: abuseTargets.targetType, normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls })
		.from(abuseReports)
		.innerJoin(abuseTargets, eq(abuseTargets.reportId, abuseReports.id))
		.where(and(
			or(eq(abuseTargets.normalizedTarget, host), like(abuseTargets.normalizedTarget, `%.${host}`)),
			eq(abuseTargets.ordinal, 0),
			inArray(abuseTargets.targetType, ["domain", "ip"]),
			isNull(abuseReports.campaignId),
			isNotNull(abuseReports.submissionId),
		))
		.orderBy(asc(abuseReports.createdAt), asc(abuseReports.id))
		.all()
		.filter((candidate) => targetDedupeGroup(candidate) === group)
		.map((candidate) => ({ ...candidate, site: targetSite(candidate) }));
}

/** Every non-campaign case report targeting a canonical service-account identifier, oldest first. */
function targetReports(tx: DbExecutor, target: string): SubjectReport[] {
	return tx
		.select(reportColumns(tx))
		.from(abuseReports)
		.innerJoin(abuseTargets, eq(abuseTargets.reportId, abuseReports.id))
		.where(and(
			eq(abuseTargets.normalizedTarget, target),
			eq(abuseTargets.targetType, "service_account"),
			eq(abuseTargets.ordinal, 0),
			isNull(abuseReports.campaignId),
			isNotNull(abuseReports.submissionId),
		))
		.orderBy(asc(abuseReports.createdAt), asc(abuseReports.id))
		.all();
}

/** The case reports of a subject, oldest first, each with its takedown flag. */
function subjectReports(tx: Transaction, subject: ReportSubject): SubjectReport[] {
	if ("key" in subject) {
		return tx.select(reportColumns(tx)).from(abuseReports)
			.where(and(like(abuseReports.idempotencyKey, `${subject.key}:%`), isNotNull(abuseReports.submissionId)))
			.orderBy(asc(abuseReports.createdAt), asc(abuseReports.id))
			.all();
	}
	if ("target" in subject) return targetReports(tx, subject.target);
	return siteGroupReports(tx, subject.group);
}

/** Whether a report still stands for its subject at `at`: its status is none of `ended`, it was not taken down at registrar/host layer, and it is younger than the window. */
function standing(candidate: SubjectReport, at: Date, windowMs: number, ended: ReadonlySet<AbuseReportStatus>): boolean {
	return !ended.has(candidate.status) && !candidate.takenDown && at.getTime() - candidate.createdAt.getTime() < windowMs;
}

/** Whether a later case may join a report: open, not ended unsent, younger than the window. */
function joinable(candidate: SubjectReport, at: Date, windowMs: number, options: { allowMalwareProofHold?: boolean } = {}): boolean {
	return standing(candidate, at, windowMs, options.allowMalwareProofHold ? MALWARE_HOLD_UNJOINABLE_STATUSES : UNJOINABLE_REPORT_STATUSES);
}

/**
 * The site group a target is compared by when a report without a case would
 * duplicate another (`targetSiteGroup`): kit.pages.dev and other.pages.dev
 * apart, two forms of docs.google.com apart, two pages of one registrable
 * domain together. None for a mailbox, an account or a campaign, and none
 * for a host whose tenants are paths (docs.google.com, sites.google.com)
 * named without a URL: which tenant it means is unknown.
 */
export function targetDedupeGroup(target: { targetType: AbuseTargetType; normalizedTarget: string; observedUrls: readonly string[] }): string | undefined {
	if (target.observedUrls.length === 0 && hasPathTenants(target.normalizedTarget)) return undefined;
	return targetSiteGroup(target);
}

/** A report that already names a site group, as a report without a case would duplicate it. */
export type OpenTargetReport = {
	/** The site group both name (`targetDedupeGroup`). */
	group: string;
	target: string;
	reportId: bigint;
	submissionId: bigint | null;
	status: AbuseReportStatus;
	createdAt: Date;
	/** Its target names a URL: liveness checks it, so a takedown ends it. */
	checkable: boolean;
	/** A provider run of it was delivered or completed: a provider was told. */
	reached: boolean;
};

/**
 * The open reports made by `at` with a target in one of these site groups
 * (`targetDedupeGroup`), oldest first, one row per report and target:
 * reports of a case or without one, not criminal referrals. Ended reports,
 * those our checks found taken down (the site came back) and those older
 * than the join window stand for nothing.
 */
export function openReportsOfGroups(tx: DbExecutor, groups: readonly string[], at: Date): OpenTargetReport[] {
	const wanted = new Set(groups);
	if (wanted.size === 0) return [];
	const hosts = [...new Set([...wanted].map(hostFromGroup))];
	const reached = tx.select({ id: abuseProviderRuns.id }).from(abuseProviderRuns)
		.where(and(eq(abuseProviderRuns.reportId, abuseReports.id), inArray(abuseProviderRuns.executionStatus, ["delivered", "completed"])));
	return tx
		.select({ ...reportColumns(tx), reached: exists(reached).mapWith(Boolean), target: abuseTargets.normalizedTarget, targetType: abuseTargets.targetType, observedUrls: abuseTargets.observedUrls })
		.from(abuseReports)
		.innerJoin(abuseTargets, eq(abuseTargets.reportId, abuseReports.id))
		.where(and(or(...hosts.flatMap((host) => [eq(abuseTargets.normalizedTarget, host), like(abuseTargets.normalizedTarget, `%.${host}`)])), isNull(abuseReports.campaignId)))
		.orderBy(asc(abuseReports.createdAt), asc(abuseReports.id))
		.all()
		.flatMap((candidate) => {
			const group = targetDedupeGroup({ ...candidate, normalizedTarget: candidate.target });
			if (!group || !wanted.has(group) || candidate.createdAt.getTime() > at.getTime() || !standing(candidate, at, REPORT_JOIN_WINDOW_MS, ENDED_REPORT_STATUSES)) return [];
			return [{ group, target: candidate.target, reportId: candidate.id, submissionId: candidate.submissionId, status: candidate.status, createdAt: candidate.createdAt, checkable: candidate.observedUrls.length > 0, reached: candidate.reached }];
		});
}

/**
 * The report that stands for a site group, which a host of the group is
 * collected into instead of visited: the oldest open one a later case may
 * join, else the newest one our checks found taken down (the registrar or
 * host acted on the group already). A canceled report stands for nothing.
 * Undefined when the group has none.
 */
export async function siteGroupReport(group: string, at = new Date()): Promise<{ reportId: bigint; submissionId: bigint; takenDown: boolean } | undefined> {
	const candidates = siteGroupReports(await getDb(), group).filter((candidate) => candidate.status !== "canceled");
	const open = candidates.find((candidate) => joinable(candidate, at, REPORT_JOIN_WINDOW_MS));
	if (open) return { reportId: open.id, submissionId: open.submissionId!, takenDown: false };
	// Only suppress sibling visits as taken down when the globally newest liveness check
	// across all non-canceled reports of this group is STILL in a registrar/host takedown
	// state and no newer non-canceled report was opened after that check.
	let freshest: SubjectReport | undefined;
	for (const candidate of candidates) {
		if (candidate.latestCheckAtMs === null || candidate.latestCheckState === null) continue;
		if (!freshest) {
			freshest = candidate;
			continue;
		}
		if (
			candidate.latestCheckAtMs > freshest.latestCheckAtMs!
			|| (candidate.latestCheckAtMs === freshest.latestCheckAtMs && (candidate.latestCheckId ?? 0n) > (freshest.latestCheckId ?? 0n))
		) {
			freshest = candidate;
		}
	}
	if (!freshest || !freshest.latestCheckState || !REOPENABLE_TAKEDOWN_STATE_SET.has(freshest.latestCheckState)) return undefined;
	if (candidates.some((candidate) => candidate.id !== freshest.id && candidate.createdAt.getTime() > freshest.latestCheckAtMs!)) return undefined;
	return { reportId: freshest.id, submissionId: freshest.submissionId!, takenDown: true };
}

/**
 * Minimum cooldown before a `redirector-watch:*` probe submission may file a
 * new primary website report for a site group that already has a non-canceled
 * report (even if that report ended `no_route`/`failed` or tripped a transient
 * liveness `takenDown` check). Stops 30-minute watch probes from filing dozens
 * of duplicate reports against the same destination domain within 24 hours.
 */
const WATCH_REOPEN_COOLDOWN_MS = DAY_MS;

function isRedirectorWatchSubmission(tx: Transaction, submissionId: bigint): boolean {
	const row = tx.select({ source: submissions.source }).from(submissions).where(eq(submissions.id, submissionId)).get();
	return Boolean(row?.source?.startsWith("redirector-watch:"));
}

type ExistingCaseReportMatch = {
	reportId: bigint;
	ownerId: bigint;
	status?: AbuseReportStatus;
	/**
	 * True when the case replayed one of its own held derived reports (e.g.
	 * `payload-host`) now carrying verified malicious proof, so the held report
	 * should be upgraded in-place into `accepted` (or superseded if another
	 * standing ready report already covers the group).
	 */
	upgradeMalwareHold?: boolean;
};

/**
 * The case report this one would duplicate: the case's own report of the
 * subject (a replayed analysis), or another case's open report of it within
 * the subject's window (another lure of the same kit, another link of the
 * same affiliate). Without a subject (an email), a case owns one report.
 */
function existingCaseReport(
	tx: Transaction,
	submissionId: bigint,
	request: Pick<ValidatedAbuseReportRequest, "idempotencyKey">,
	subject: ReportSubject | undefined,
	at: Date,
	options: { allowMalwareProofHold?: boolean; isInvestigation?: boolean } = {},
): ExistingCaseReportMatch | undefined {
	if (subject === undefined) {
		const owned = tx.select({ id: abuseReports.id, status: abuseReports.status }).from(abuseReports).where(and(eq(abuseReports.submissionId, submissionId), isNull(abuseReports.idempotencyKey))).get();
		return owned && { reportId: owned.id, ownerId: submissionId, status: owned.status };
	}
	const candidates = subjectReports(tx, subject);
	const windowMs = subject.windowMs ?? REPORT_JOIN_WINDOW_MS;
	// 1. Exact replay of the case's own report (same submissionId + same idempotencyKey,
	//    or unkeyed primary report on the same site). Always matches even if held in
	//    `awaiting_malware_proof` so replaying a primary malware investigation never
	//    creates a second investigating report; a held derived report replayed WITH
	//    malicious proof is flagged for in-place upgrade.
	const exactOwned = candidates.find((candidate) => {
		if (candidate.submissionId !== submissionId) return false;
		if (request.idempotencyKey) return candidate.idempotencyKey === request.idempotencyKey;
		return candidate.idempotencyKey === null && ("site" in subject ? candidate.site === subject.site : true);
	});
	if (exactOwned) {
		const upgradeMalwareHold = exactOwned.status === "awaiting_malware_proof"
			&& !options.allowMalwareProofHold
			&& !options.isInvestigation
			&& Boolean(request.idempotencyKey);
		return { reportId: exactOwned.id, ownerId: submissionId, status: exactOwned.status, upgradeMalwareHold };
	}
	// 2. Same-submission cross-kind deduplication on the EXACT same site or service account
	//    (e.g. `payload-host` + `data-drop` on `92haoyun.icu`). Only reuses standing/joinable
	//    reports so an ended (`failed`/`no_route`/`canceled`) or unsent held report never
	//    suppresses a fresh ready-to-send report of another kind; distinct subdomains within
	//    one submission (`studiofork.cc` vs `cdn.studiofork.cc`) stay separate. A primary
	//    unkeyed website report never collapses into its own submission's keyed derived report
	//    so campaign site ownership (`idempotencyKey IS NULL`) stays intact.
	const sameCaseOtherKind = candidates.find((candidate) => {
		if (candidate.submissionId !== submissionId) return false;
		if ("key" in subject) return false;
		if (!request.idempotencyKey && candidate.idempotencyKey !== null) return false;
		if ("site" in subject && candidate.site !== subject.site) return false;
		return joinable(candidate, at, windowMs, options);
	});
	if (sameCaseOtherKind) {
		return { reportId: sameCaseOtherKind.id, ownerId: submissionId, status: sameCaseOtherKind.status };
	}
	// 3. Another case's open report covering the same site group, service account, or funnel key.
	const open = candidates.find((candidate) => candidate.submissionId !== submissionId && joinable(candidate, at, windowMs, options));
	if (open) return { reportId: open.id, ownerId: open.submissionId!, status: open.status };
	// 4. Redirector-watch probes exist to catch rotations to NEW sites, never to file
	//    repeated reports against a destination group that already has a standing
	//    `needs_human` report or any non-canceled/non-held report created within 24 hours.
	if ("group" in subject && isRedirectorWatchSubmission(tx, submissionId)) {
		const watchCovered = candidates.find((candidate) =>
			candidate.submissionId !== submissionId
			&& candidate.status !== "canceled"
			&& candidate.status !== "awaiting_malware_proof"
			&& (standing(candidate, at, windowMs, ENDED_REPORT_STATUSES)
				|| at.getTime() - candidate.createdAt.getTime() < WATCH_REOPEN_COOLDOWN_MS),
		);
		if (watchCovered) return { reportId: watchCovered.id, ownerId: watchCovered.submissionId!, status: watchCovered.status };
	}
	return undefined;
}

/**
 * When a second held malware report (or retry) matches an existing
 * `awaiting_malware_proof` report, merge its distinct payload hashes/URLs into
 * the held report's scanner polling state so a later malicious verdict on ANY
 * joined payload releases it — including across multiple concurrent joins while
 * a check job is running, and refreshing the polling window when new payloads arrive.
 */
function mergeMalwareProofHoldPayloads(
	tx: Transaction,
	reportId: bigint,
	incomingPayload: Record<string, unknown>,
	nextAttemptAt: Date,
): void {
	const incomingRaw = Array.isArray(incomingPayload.payloads) ? incomingPayload.payloads : [];
	if (incomingRaw.length === 0) return;
	const dedupeKey = `malware-proof:${reportId.toString()}`;
	const queuedJob = tx
		.select()
		.from(jobs)
		.where(and(eq(jobs.dedupeKey, dedupeKey), eq(jobs.status, "queued")))
		.orderBy(desc(jobs.id))
		.get();
	const runningJob = tx
		.select()
		.from(jobs)
		.where(and(eq(jobs.dedupeKey, dedupeKey), eq(jobs.status, "running")))
		.orderBy(desc(jobs.id))
		.get();
	const latestEvent = tx
		.select({ data: abuseEvents.data })
		.from(abuseEvents)
		.where(and(eq(abuseEvents.reportId, reportId), inArray(abuseEvents.eventType, ["report.malware_proof_checked", "report.malware_proof_held"])))
		.orderBy(desc(abuseEvents.id))
		.get();

	const baseState = asRecord(latestEvent?.data) ?? asRecord(queuedJob?.payload) ?? asRecord(runningJob?.payload) ?? {};
	const keyOf = (item: unknown): string | undefined => {
		const record = asRecord(item);
		if (!record || typeof record.sha256 !== "string") return undefined;
		const url = typeof record.url === "string" ? record.url : "";
		return `${record.sha256.toLowerCase()}|${url}`;
	};
	const seen = new Set<string>();
	const merged: unknown[] = [];
	for (const source of [asRecord(queuedJob?.payload), asRecord(latestEvent?.data), asRecord(runningJob?.payload)]) {
		const list = Array.isArray(source?.payloads) ? source.payloads : [];
		for (const item of list) {
			const k = keyOf(item);
			if (!k || seen.has(k)) continue;
			seen.add(k);
			merged.push(item);
		}
	}
	let added = 0;
	for (const item of incomingRaw) {
		const k = keyOf(item);
		if (!k || seen.has(k)) continue;
		seen.add(k);
		merged.push(item);
		added++;
	}
	if (added === 0) return;

	const timestamp = now();
	// Refresh `heldAt` and reset `checkCount` when brand-new distinct payloads are merged so
	// an older/expired hold does not prematurely drop polling for newly observed hashes.
	const nextState: Record<string, unknown> = {
		...baseState,
		payloads: merged,
		heldAt: timestamp.toISOString(),
		checkCount: 0,
	};
	if (queuedJob) {
		const earlierAttempt = nextAttemptAt.getTime() < queuedJob.nextAttemptAt.getTime() ? nextAttemptAt : queuedJob.nextAttemptAt;
		tx.update(jobs)
			.set({ payload: nextState, nextAttemptAt: earlierAttempt, updatedAt: timestamp })
			.where(eq(jobs.id, queuedJob.id))
			.run();
	} else if (!runningJob) {
		insertQueuedJob(tx, {
			jobType: "check_malware_proof",
			reportId,
			payload: nextState,
			dedupeKey,
			nextAttemptAt,
		});
	}
	recordEvent(tx, {
		reportId,
		...(queuedJob ? { jobId: queuedJob.id } : {}),
		eventType: "report.malware_proof_held",
		data: nextState,
	});
}

/**
 * Find another standing, already-dispatched/accepted report (NOT
 * `awaiting_malware_proof`, NOT `investigating`, NOT `selfReportId`) that
 * already covers `primaryTarget`'s site group or service account. Used when a
 * held malware report is about to release or upgrade so it never dispatches
 * duplicate provider work alongside a ready report created while it was held.
 */
function findStandingReadyDuplicate(
	tx: Transaction,
	selfReportId: bigint,
	submissionId: bigint | null,
	primaryTarget: { targetType: AbuseTargetType; normalizedTarget: string; observedUrls: string[] } | undefined,
	at: Date,
): SubjectReport | undefined {
	if (!primaryTarget) return undefined;
	if (primaryTarget.targetType === "domain" || primaryTarget.targetType === "ip") {
		const group = targetDedupeGroup(primaryTarget);
		if (!group) return undefined;
		const selfSite = targetSite(primaryTarget);
		return siteGroupReports(tx, group).find((candidate) => {
			if (candidate.id === selfReportId) return false;
			if (!standing(candidate, at, REPORT_JOIN_WINDOW_MS, RELEASE_DUPLICATE_EXCLUDED_STATUSES)) return false;
			if (submissionId !== null && candidate.submissionId === submissionId) return candidate.site === selfSite;
			return true;
		});
	}
	if (primaryTarget.targetType === "service_account") {
		return targetReports(tx, primaryTarget.normalizedTarget).find((candidate) =>
			candidate.id !== selfReportId && standing(candidate, at, REPORT_JOIN_WINDOW_MS, RELEASE_DUPLICATE_EXCLUDED_STATUSES),
		);
	}
	return undefined;
}

/** All `urls` recorded across `report.case_joined` events for a report, keyed by submission ID string. */
function joinedUrlsBySubmission(tx: DbExecutor, reportId: bigint): Map<string, string[]> {
	const result = new Map<string, string[]>();
	const events = tx
		.select({ data: abuseEvents.data })
		.from(abuseEvents)
		.where(and(eq(abuseEvents.reportId, reportId), eq(abuseEvents.eventType, "report.case_joined")))
		.orderBy(asc(abuseEvents.createdAt), asc(abuseEvents.id))
		.all();
	for (const event of events) {
		const record = asRecord(event.data);
		const subId = typeof record?.submissionId === "string" ? record.submissionId : undefined;
		const eventUrls = Array.isArray(record?.urls) ? record.urls.filter((item): item is string => typeof item === "string") : [];
		if (!subId || eventUrls.length === 0) continue;
		const list = result.get(subId) ?? [];
		list.push(...eventUrls);
		result.set(subId, list);
	}
	return result;
}

/**
 * Cancel a held or investigating report superseded by an already-standing
 * ready report: rotate its idempotency key (`superseded:<id>`) and tracking
 * token hash so repeated retries neither collide with unique constraints nor
 * mistake the canceled report for an unkeyed primary report, and transfer BOTH
 * its owner and every previously joined case (with their observed URLs and
 * roles) onto the survivor.
 */
function supersedeReport(
	tx: Transaction,
	params: {
		supersededReportId: bigint;
		fromStatus: "awaiting_malware_proof" | "investigating";
		supersededSubmissionId: bigint | null;
		supersededIdempotencyKey: string | null;
		observedUrls: readonly string[];
		survivor: SubjectReport;
		mode: "verified" | "bypassed" | "retry_upgrade" | "investigation_released";
		timestamp: Date;
	},
): void {
	const rotatedKey = `superseded:${params.supersededReportId.toString()}`;
	const rotatedTokenHash = hashTrackingToken(createTrackingToken());
	tx.update(abuseReports)
		.set({
			status: "canceled",
			idempotencyKey: rotatedKey,
			trackingTokenHash: rotatedTokenHash,
			updatedAt: params.timestamp,
		})
		.where(and(eq(abuseReports.id, params.supersededReportId), eq(abuseReports.status, params.fromStatus)))
		.run();
	tx.delete(jobs).where(and(eq(jobs.dedupeKey, `malware-proof:${params.supersededReportId.toString()}`), eq(jobs.status, "queued"))).run();

	const appendToSurvivorTarget = (extraUrls: readonly string[]) => {
		if (extraUrls.length === 0) return;
		const survivorTarget = tx
			.select({ id: abuseTargets.id, observedUrls: abuseTargets.observedUrls })
			.from(abuseTargets)
			.where(and(eq(abuseTargets.reportId, params.survivor.id), eq(abuseTargets.ordinal, 0)))
			.get();
		if (!survivorTarget) return;
		const existing = new Set(survivorTarget.observedUrls);
		const additions = extraUrls.filter((url) => !existing.has(url));
		if (additions.length === 0) return;
		tx.update(abuseTargets)
			.set({ observedUrls: [...survivorTarget.observedUrls, ...additions], updatedAt: params.timestamp })
			.where(eq(abuseTargets.id, survivorTarget.id))
			.run();
	};

	if (params.supersededSubmissionId !== null && params.survivor.submissionId !== null) {
		if (params.survivor.submissionId !== params.supersededSubmissionId) {
			joinCase(
				tx,
				params.survivor.id,
				params.supersededSubmissionId,
				params.observedUrls,
				{ supersededReportId: params.supersededReportId.toString() },
				params.supersededIdempotencyKey ? "derived" : "primary",
			);
		} else {
			appendToSurvivorTarget(params.observedUrls);
		}
	}
	const priorJoined = tx
		.select({ submissionId: abuseReportCases.submissionId, role: abuseReportCases.role })
		.from(abuseReportCases)
		.where(eq(abuseReportCases.reportId, params.supersededReportId))
		.orderBy(asc(abuseReportCases.createdAt))
		.all();
	if (priorJoined.length > 0) {
		const urlsBySub = joinedUrlsBySubmission(tx, params.supersededReportId);
		for (const row of priorJoined) {
			const urls = urlsBySub.get(row.submissionId.toString()) ?? [];
			if (params.survivor.submissionId !== null && row.submissionId === params.survivor.submissionId) {
				appendToSurvivorTarget(urls);
				continue;
			}
			joinCase(
				tx,
				params.survivor.id,
				row.submissionId,
				urls,
				{ supersededReportId: params.supersededReportId.toString() },
				row.role,
			);
		}
	}
	recordEvent(tx, {
		reportId: params.supersededReportId,
		eventType: params.fromStatus === "investigating" ? "report.investigation_superseded" : "report.malware_proof_superseded",
		data: {
			from: params.fromStatus,
			to: "canceled",
			supersededByReportId: params.survivor.id.toString(),
			mode: params.mode,
		},
	});
}

export async function createReport(params: {
	request: ValidatedAbuseReportRequest;
	reporter: ReporterMetadata;
	/** The submission that owns this report, when it came from website/email analysis. */
	submissionId?: bigint;
	/**
	 * What a case's report is about. A case reports each subject once, and a
	 * subject another case's open report covers is not reported again: that
	 * report is linked to this case instead.
	 */
	subject?: ReportSubject;
	/**
	 * Collect evidence before any provider is contacted: the report is held in
	 * `investigating` with this job queued instead of `resolve_report`, and
	 * `releaseInvestigatedReport` starts resolution once the evidence is in.
	 */
	investigation?: { payload: Record<string, unknown> };
	/**
	 * Hold a download-based malware report in `awaiting_malware_proof` until a
	 * third-party scanner marks the payload malicious or an operator bypasses it.
	 */
	malwareProofHold?: { payload: Record<string, unknown>; nextAttemptAt: Date };
	/**
	 * A criminal referral of a campaign: its routes are drafted for the
	 * operator's approval instead of resolved, so no first job is queued.
	 */
	campaignId?: bigint;
}): Promise<CreatedAbuseReport> {
	// Every kind of report (a case's site, its payload host, data drop or redirector, an email's sender, the public API)
	// passes here: a site group an operator found legitimate is reported by none of them (RetractedSiteError).
	const db = await getDb();
	const { request, reporter } = params;
	const idempotencyKey = request.idempotencyKey;
	const trackingToken = idempotencyKey
		? createIdempotentTrackingToken(idempotencyKey, request.requestPayloadHash)
		: createTrackingToken();
	const trackingTokenHash = hashTrackingToken(trackingToken);

	return db.transaction(
		(tx) => {
			// Defense in depth: never persist a report targeting Phishing Support's own domain, email domain, or URLs.
			for (const target of request.targets) {
				if ((target.targetType === "domain" || target.targetType === "ip") && isOwnServiceHost(target.normalizedTarget)) {
					throw new AbuseInputError(`Target ${target.normalizedTarget} belongs to Phishing Support and cannot be reported.`);
				}
				if (target.targetType === "email" && target.normalizedTarget.includes("@")) {
					const mailboxDomain = target.normalizedTarget.slice(target.normalizedTarget.lastIndexOf("@") + 1);
					if (isOwnServiceHost(mailboxDomain)) {
						throw new AbuseInputError(`Target ${target.normalizedTarget} belongs to Phishing Support and cannot be reported.`);
					}
				}
				if (target.observedUrls.some((url) => isOwnServiceUrl(url))) {
					throw new AbuseInputError(`Target ${target.normalizedTarget} includes a Phishing Support URL and cannot be reported.`);
				}
			}
			// Any site or address it names: an email report names the message first and its sender's address after it.
			for (const target of request.targets) {
				const siteGroup = targetSiteGroup(target);
				const blocked = siteGroup ? retractedSiteGroupIn(tx, siteGroup) : undefined;
				if (blocked) throw new RetractedSiteError(blocked);
			}
			// A case's own reports stay idempotent by case and subject, also when a replayed analysis saw its chain
			// anew (other times, other evidence). Derived reports with an idempotency key default to the canonical
			// target/site-group subject (`reportSubjectForRequest`) unless explicitly scoped (e.g. `x-post:*`, `funnel:*`).
			const effectiveSubject = params.subject ?? (idempotencyKey ? reportSubjectForRequest(request) : undefined);
			if (params.submissionId !== undefined && (effectiveSubject || !idempotencyKey)) {
				const timestamp = now();
				const existing = existingCaseReport(tx, params.submissionId, request, effectiveSubject, timestamp, {
					allowMalwareProofHold: Boolean(params.malwareProofHold),
					isInvestigation: Boolean(params.investigation),
				});
				if (existing?.upgradeMalwareHold) {
					const primaryTarget = request.targets[0];
					const survivor = findStandingReadyDuplicate(tx, existing.reportId, params.submissionId, primaryTarget, timestamp);
					if (survivor) {
						supersedeReport(tx, {
							supersededReportId: existing.reportId,
							fromStatus: "awaiting_malware_proof",
							supersededSubmissionId: params.submissionId,
							supersededIdempotencyKey: idempotencyKey ?? null,
							observedUrls: request.targets.flatMap((target) => target.observedUrls),
							survivor,
							mode: "retry_upgrade",
							timestamp,
						});
						return {
							reportId: survivor.id,
							trackingToken,
							created: false,
							...(survivor.submissionId !== null && survivor.submissionId !== params.submissionId ? { joined: { submissionId: survivor.submissionId } } : {}),
						};
					}
					const upgraded = tx
						.update(abuseReports)
						.set({
							status: "accepted",
							description: request.description,
							requestPayloadHash: request.requestPayloadHash,
							updatedAt: timestamp,
						})
						.where(and(eq(abuseReports.id, existing.reportId), eq(abuseReports.status, "awaiting_malware_proof")))
						.returning({ id: abuseReports.id })
						.get();
					if (upgraded) {
						const existingHashes = new Set(
							tx.select({ sha256: abuseArtifacts.sha256 }).from(abuseArtifacts).where(eq(abuseArtifacts.reportId, existing.reportId)).all().map((row) => row.sha256),
						);
						for (const evidence of request.evidence) {
							if (existingHashes.has(evidence.sha256)) continue;
							existingHashes.add(evidence.sha256);
							insertArtifact(tx, {
								reportId: existing.reportId,
								name: evidence.filename,
								kind: "user_evidence_original",
								mimeType: evidence.mimeType,
								buffer: evidence.buffer,
								metadata: { source: "submission", decodedMimeType: evidence.mimeType },
							});
						}
						tx.delete(jobs).where(and(eq(jobs.dedupeKey, `malware-proof:${existing.reportId.toString()}`), eq(jobs.status, "queued"))).run();
						const resolveDedupeKey = `resolve:${existing.reportId.toString()}`;
						const resolveJob = activeJobByDedupeKey(tx, resolveDedupeKey) ?? insertQueuedJob(tx, {
							jobType: "resolve_report",
							reportId: existing.reportId,
							dedupeKey: resolveDedupeKey,
						});
						recordEvent(tx, {
							reportId: existing.reportId,
							jobId: resolveJob.id,
							eventType: "report.malware_proof_released",
							data: { from: "awaiting_malware_proof", to: "accepted", upgradedOnRetry: true },
						});
					}
					return { reportId: existing.reportId, trackingToken, created: false };
				}
				if (existing?.ownerId === params.submissionId) {
					if (params.malwareProofHold && existing.status === "awaiting_malware_proof") {
						mergeMalwareProofHoldPayloads(tx, existing.reportId, params.malwareProofHold.payload, params.malwareProofHold.nextAttemptAt);
					}
					return { reportId: existing.reportId, trackingToken, created: false };
				}
				if (existing) {
					const joinRole: AbuseReportCaseRole = idempotencyKey ? "derived" : "primary";
					joinCase(tx, existing.reportId, params.submissionId, request.targets.flatMap((target) => target.observedUrls), {}, joinRole);
					if (params.malwareProofHold && existing.status === "awaiting_malware_proof") {
						mergeMalwareProofHoldPayloads(tx, existing.reportId, params.malwareProofHold.payload, params.malwareProofHold.nextAttemptAt);
					}
					return { reportId: existing.reportId, trackingToken, created: false, joined: { submissionId: existing.ownerId } };
				}
			}
			if (idempotencyKey) {
				const existing = selectExistingIdempotentReport(tx, idempotencyKey);
				if (existing) {
					if (existing.requestPayloadHash !== request.requestPayloadHash) {
						throw new AbuseInputError("This idempotency key was already used for a different report.");
					}
					if (existing.trackingTokenHash !== trackingTokenHash) {
						throw new Error("The stored idempotency record does not match its derived tracking token.");
					}
					return { reportId: existing.id, trackingToken, created: false };
				}
			}

			const reportId = generateId();
			const timestamp = now();
			tx.insert(abuseReports)
				.values({
					id: reportId,
					submissionId: params.submissionId,
					campaignId: params.campaignId,
					trackingTokenHash,
					idempotencyKey,
					requestPayloadHash: request.requestPayloadHash,
					allegationCategory: request.allegationCategory,
					description: request.description,
					legalBrandUrl: request.legalBrandUrl,
					reportedUserAgent: request.reportedUserAgent,
					reporterName: request.reporter?.name,
					reporterContactEmail: request.reporter?.email,
					status: params.investigation ? "investigating" : params.malwareProofHold ? "awaiting_malware_proof" : "accepted",
					requesterIp: reporter.reporterIp,
					requesterCountry: reporter.reporterCountry,
					requesterHeaders: reporter.reporterHeaders,
					createdAt: timestamp,
					updatedAt: timestamp,
				})
				.run();

			const targetIds = new Map<string, bigint>();
			for (const target of request.targets) {
				const targetId = generateId();
				targetIds.set(target.normalizedTarget, targetId);
				tx.insert(abuseTargets)
					.values({
						id: targetId,
						reportId,
						ordinal: target.ordinal,
						originalInput: target.originalInput,
						originalInputs: target.originalInputs,
						normalizedTarget: target.normalizedTarget,
						targetType: target.targetType,
						observedUrls: target.observedUrls,
						resolutionStatus: "pending",
						createdAt: timestamp,
						updatedAt: timestamp,
					})
					.run();
			}

			const requestArtifact = Buffer.from(stableJson(request.originalRequest), "utf8");
			insertArtifact(tx, {
				reportId,
				name: "original-request.json",
				kind: "original_request",
				mimeType: "application/json",
				buffer: requestArtifact,
			});
			for (const evidence of request.evidence) {
				insertArtifact(tx, {
					reportId,
					name: evidence.filename,
					kind: "user_evidence_original",
					mimeType: evidence.mimeType,
					buffer: evidence.buffer,
					metadata: { source: params.campaignId !== undefined ? "campaign" : "submission", decodedMimeType: evidence.mimeType },
				});
			}

			recordEvent(tx, {
				reportId,
				eventType: "report.accepted",
				data: { targetCount: targetIds.size, evidenceCount: request.evidence.length },
			});
			if (params.campaignId !== undefined) return { reportId, trackingToken, created: true };

			if (params.malwareProofHold) {
				const { id: jobId } = insertQueuedJob(tx, {
					jobType: "check_malware_proof",
					reportId,
					payload: params.malwareProofHold.payload,
					dedupeKey: `malware-proof:${reportId.toString()}`,
					nextAttemptAt: params.malwareProofHold.nextAttemptAt,
				});
				recordEvent(tx, {
					reportId,
					jobId,
					eventType: "report.malware_proof_held",
					data: params.malwareProofHold.payload,
				});
				return { reportId, trackingToken, created: true };
			}

			insertQueuedJob(tx, params.investigation
				? { jobType: "investigate_report", reportId, payload: params.investigation.payload, dedupeKey: `investigate:${reportId.toString()}` }
				: { jobType: "resolve_report", reportId, dedupeKey: `resolve:${reportId.toString()}` });

			return { reportId, trackingToken, created: true };
		},
			{ behavior: "immediate" }
		);
	}

/** Link a case to another case's report of the same subject, recording any newly observed URLs or role upgrade. */
function joinCase(
	tx: DbExecutor,
	reportId: bigint,
	submissionId: bigint,
	urls: readonly string[],
	data: Record<string, unknown> = {},
	role: AbuseReportCaseRole = "primary",
): boolean {
	const existing = tx
		.select({ id: abuseReportCases.id, role: abuseReportCases.role })
		.from(abuseReportCases)
		.where(and(eq(abuseReportCases.reportId, reportId), eq(abuseReportCases.submissionId, submissionId)))
		.get();
	if (existing) {
		const roleUpgraded = role === "primary" && existing.role !== "primary";
		if (roleUpgraded) {
			tx.update(abuseReportCases).set({ role: "primary" }).where(eq(abuseReportCases.id, existing.id)).run();
		}
		const recorded = new Set(joinedUrlsBySubmission(tx, reportId).get(submissionId.toString()) ?? []);
		const unseenUrls = [...new Set(urls)].filter((url) => !recorded.has(url));
		if (!roleUpgraded && unseenUrls.length === 0) return false;
		recordEvent(tx, {
			reportId,
			eventType: "report.case_joined",
			data: { submissionId: submissionId.toString(), urls: roleUpgraded ? [...urls] : unseenUrls, ...data },
		});
		return true;
	}
	tx.insert(abuseReportCases)
		.values({ id: generateId(), reportId, submissionId, role, createdAt: now() })
		.run();
	recordEvent(tx, { reportId, eventType: "report.case_joined", data: { submissionId: submissionId.toString(), urls: [...urls], ...data } });
	return true;
}

/**
 * Name a case a report covers without the case having been visited: a host
 * collected into its site group's report (website/visit_queue/collect.ts).
 */
export async function collectCaseIntoReport(reportId: bigint, submissionId: bigint, url: string): Promise<boolean> {
	const db = await getDb();
	return db.transaction((tx) => joinCase(tx, reportId, submissionId, [url], { collected: true }, "primary"), { behavior: "immediate" });
}

/** Undo a collection: the case is visited on its own after all, so the report no longer names it. */
export async function releaseCollectedCase(reportId: bigint, submissionId: bigint): Promise<void> {
	const db = await getDb();
	db.transaction((tx) => {
		const left = tx.delete(abuseReportCases)
			.where(and(eq(abuseReportCases.reportId, reportId), eq(abuseReportCases.submissionId, submissionId)))
			.returning({ id: abuseReportCases.id })
			.get();
		if (left) recordEvent(tx, { reportId, eventType: "report.case_released", data: { submissionId: submissionId.toString() } });
	}, { behavior: "immediate" });
}

/**
 * The addresses of the other hosts of a report's site group that active
 * (non-retracted) cases this report names (collected or joined — whether as a
 * primary site or derived sibling host) observed, first seen first: what the
 * registrar is told besides the reported host.
 */
export async function listGroupHostUrls(reportId: bigint): Promise<string[]> {
	const db = await getDb();
	const target = db.select({ normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls }).from(abuseTargets)
		.where(and(eq(abuseTargets.reportId, reportId), eq(abuseTargets.ordinal, 0))).get();
	if (!target) return [];
	const targetSiteGroupKey = targetGroup(target);
	const targetHost = target.normalizedTarget.toLowerCase();
	const rows = db.select({ submissionId: abuseReportCases.submissionId, data: submissions.data }).from(abuseReportCases)
		.innerJoin(submissions, eq(submissions.id, abuseReportCases.submissionId))
		.where(and(eq(abuseReportCases.reportId, reportId), ne(submissions.status, "retracted")))
		.orderBy(asc(abuseReportCases.createdAt))
		.all();
	const joinedEventUrlsBySub = rows.length > 0 ? joinedUrlsBySubmission(db, reportId) : new Map<string, string[]>();
	const urls = new Map<string, string>();
	const addIfSameGroupOtherHost = (url: string) => {
		let host: string;
		let groupKey: string;
		try {
			host = new URL(url).hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
			groupKey = siteGroupOf(url).key;
		} catch {
			return;
		}
		if (groupKey !== targetSiteGroupKey) return;
		if (host !== targetHost && !urls.has(host)) urls.set(host, url);
	};
	for (const url of target.observedUrls) addIfSameGroupOtherHost(url);
	for (const { submissionId, data } of rows) {
		if (data.kind === "website" && data.website.url) addIfSameGroupOtherHost(data.website.url);
		for (const eventUrl of joinedEventUrlsBySub.get(submissionId.toString()) ?? []) addIfSameGroupOtherHost(eventUrl);
	}
	return [...urls.values()];
}

/**
 * End a report's investigation: append the collected evidence to its
 * description and attachments, then queue provider resolution. Runs once;
 * a replayed investigation finds the report already released.
 */
export async function releaseInvestigatedReport(params: {
	reportId: bigint;
	/** Evidence sentences appended to the description providers receive. */
	findings: string[];
	evidence: Array<{ filename: string; mimeType: string; buffer: Buffer; metadata?: Record<string, unknown> }>;
}): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const report = tx.select().from(abuseReports).where(eq(abuseReports.id, params.reportId)).get();
			if (!report || report.status !== "investigating") return false;
			const timestamp = now();
			const primaryTarget = tx
				.select({ targetType: abuseTargets.targetType, normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls })
				.from(abuseTargets)
				.where(and(eq(abuseTargets.reportId, params.reportId), eq(abuseTargets.ordinal, 0)))
				.get();
			const survivor = findStandingReadyDuplicate(tx, params.reportId, report.submissionId, primaryTarget, timestamp);
			if (survivor) {
				supersedeReport(tx, {
					supersededReportId: params.reportId,
					fromStatus: "investigating",
					supersededSubmissionId: report.submissionId,
					supersededIdempotencyKey: report.idempotencyKey,
					observedUrls: primaryTarget?.observedUrls ?? [],
					survivor,
					mode: "investigation_released",
					timestamp,
				});
				return false;
			}
			const description = [report.description, ...params.findings].join("\n").slice(0, 30_000);
			tx.update(abuseReports).set({ status: "accepted", description, updatedAt: timestamp }).where(eq(abuseReports.id, params.reportId)).run();
			for (const evidence of params.evidence) {
				insertArtifact(tx, {
					reportId: params.reportId,
					name: evidence.filename,
					kind: "user_evidence_original",
					mimeType: evidence.mimeType,
					buffer: evidence.buffer,
					metadata: { source: "investigation", decodedMimeType: evidence.mimeType, ...evidence.metadata },
				});
			}
			const { id: jobId } = insertQueuedJob(tx, { jobType: "resolve_report", reportId: params.reportId, dedupeKey: `resolve:${params.reportId.toString()}` });
			recordEvent(tx, {
				reportId: params.reportId,
				jobId,
				eventType: "report.investigated",
				data: { findingCount: params.findings.length, evidenceCount: params.evidence.length },
			});
			return true;
		},
		{ behavior: "immediate" },
	);
}

/**
 * End a report's investigation into `awaiting_malware_proof`: keep the
 * collected evidence and schedule periodic third-party scanner checks instead
 * of dispatching to providers yet.
 */
export async function holdInvestigatedReportForMalwareProof(params: {
	reportId: bigint;
	findings: string[];
	evidence: Array<{ filename: string; mimeType: string; buffer: Buffer; metadata?: Record<string, unknown> }>;
	hold: Record<string, unknown>;
	nextAttemptAt: Date;
}): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const report = tx.select().from(abuseReports).where(eq(abuseReports.id, params.reportId)).get();
			if (!report || report.status !== "investigating") return false;
			const timestamp = now();
			const primaryTarget = tx
				.select({ targetType: abuseTargets.targetType, normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls })
				.from(abuseTargets)
				.where(and(eq(abuseTargets.reportId, params.reportId), eq(abuseTargets.ordinal, 0)))
				.get();
			const survivor = findStandingReadyDuplicate(tx, params.reportId, report.submissionId, primaryTarget, timestamp);
			if (survivor) {
				supersedeReport(tx, {
					supersededReportId: params.reportId,
					fromStatus: "investigating",
					supersededSubmissionId: report.submissionId,
					supersededIdempotencyKey: report.idempotencyKey,
					observedUrls: primaryTarget?.observedUrls ?? [],
					survivor,
					mode: "investigation_released",
					timestamp,
				});
				return false;
			}
			const description = [report.description, ...params.findings].join("\n").slice(0, 30_000);
			tx.update(abuseReports).set({ status: "awaiting_malware_proof", description, updatedAt: timestamp }).where(eq(abuseReports.id, params.reportId)).run();
			for (const evidence of params.evidence) {
				insertArtifact(tx, {
					reportId: params.reportId,
					name: evidence.filename,
					kind: "user_evidence_original",
					mimeType: evidence.mimeType,
					buffer: evidence.buffer,
					metadata: { source: "investigation", decodedMimeType: evidence.mimeType, ...evidence.metadata },
				});
			}
			const { id: jobId } = insertQueuedJob(tx, {
				jobType: "check_malware_proof",
				reportId: params.reportId,
				payload: params.hold,
				dedupeKey: `malware-proof:${params.reportId.toString()}`,
				nextAttemptAt: params.nextAttemptAt,
			});
			recordEvent(tx, {
				reportId: params.reportId,
				jobId,
				eventType: "report.investigated",
				data: { findingCount: params.findings.length, evidenceCount: params.evidence.length, heldForMalwareProof: true },
			});
			recordEvent(tx, {
				reportId: params.reportId,
				jobId,
				eventType: "report.malware_proof_held",
				data: params.hold,
			});
			return true;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Release a report held in `awaiting_malware_proof` into `accepted` and queue
 * `resolve_report` — either because a third-party scanner marked the payload
 * malicious (`verified`) or because an operator explicitly bypassed the gate (`bypassed`).
 */
export async function releaseMalwareProofReport(params: {
	reportId: bigint;
	mode: "verified" | "bypassed";
	findings?: string[];
	evidence?: Array<{ filename: string; mimeType: string; buffer: Buffer; metadata?: Record<string, unknown> }>;
	eventData?: Record<string, unknown>;
}): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const report = tx.select().from(abuseReports).where(eq(abuseReports.id, params.reportId)).get();
			if (!report || report.status !== "awaiting_malware_proof") return false;
			const timestamp = now();
			const primaryTarget = tx
				.select({ targetType: abuseTargets.targetType, normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls })
				.from(abuseTargets)
				.where(and(eq(abuseTargets.reportId, params.reportId), eq(abuseTargets.ordinal, 0)))
				.get();
			const survivor = findStandingReadyDuplicate(tx, params.reportId, report.submissionId, primaryTarget, timestamp);
			if (survivor) {
				supersedeReport(tx, {
					supersededReportId: params.reportId,
					fromStatus: "awaiting_malware_proof",
					supersededSubmissionId: report.submissionId,
					supersededIdempotencyKey: report.idempotencyKey,
					observedUrls: primaryTarget?.observedUrls ?? [],
					survivor,
					mode: params.mode,
					timestamp,
				});
				return false;
			}
			const findings = params.findings ?? [];
			const description = findings.length ? [report.description, ...findings].join("\n").slice(0, 30_000) : report.description;
			const updated = tx
				.update(abuseReports)
				.set({ status: "accepted", description, updatedAt: timestamp })
				.where(and(eq(abuseReports.id, params.reportId), eq(abuseReports.status, "awaiting_malware_proof")))
				.returning({ id: abuseReports.id })
				.get();
			if (!updated) return false;
			for (const evidence of params.evidence ?? []) {
				insertArtifact(tx, {
					reportId: params.reportId,
					name: evidence.filename,
					kind: "user_evidence_original",
					mimeType: evidence.mimeType,
					buffer: evidence.buffer,
					metadata: { source: "malware_proof", decodedMimeType: evidence.mimeType, ...evidence.metadata },
				});
			}
			tx.delete(jobs).where(and(eq(jobs.dedupeKey, `malware-proof:${params.reportId.toString()}`), eq(jobs.status, "queued"))).run();
			const { id: jobId } = insertQueuedJob(tx, {
				jobType: "resolve_report",
				reportId: params.reportId,
				dedupeKey: `resolve:${params.reportId.toString()}`,
			});
			recordEvent(tx, {
				reportId: params.reportId,
				jobId,
				eventType: params.mode === "verified" ? "report.malware_proof_released" : "report.malware_proof_bypassed",
				data: { from: "awaiting_malware_proof", to: "accepted", ...(params.eventData ?? {}) },
			});
			return true;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Atomically merge any payloads joined while a `check_malware_proof` job was
 * running, record `report.malware_proof_checked`, and schedule the successor
 * check job inside one `BEGIN IMMEDIATE` transaction so concurrent joins can
 * never slip between the read, event append, and enqueue.
 */
export async function recordMalwareProofCheckAndReschedule(params: {
	reportId: bigint;
	jobId: bigint;
	updatedPayloads: ReadonlyArray<Record<string, unknown>>;
	heldAt: string;
	checkedAt: Date;
	nextCheckCount: number;
	maxPollAgeMs: number;
	nextDelayMs: (checkCount: number) => number;
}): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, params.reportId)).get();
			if (!report || report.status !== "awaiting_malware_proof") return false;

			const latestEvent = tx
				.select({ data: abuseEvents.data })
				.from(abuseEvents)
				.where(and(eq(abuseEvents.reportId, params.reportId), inArray(abuseEvents.eventType, ["report.malware_proof_checked", "report.malware_proof_held"])))
				.orderBy(desc(abuseEvents.id))
				.get();
			const latestState = asRecord(latestEvent?.data);
			const keyOf = (item: unknown): string | undefined => {
				const record = asRecord(item);
				if (!record || typeof record.sha256 !== "string") return undefined;
				const url = typeof record.url === "string" ? record.url : "";
				return `${record.sha256.toLowerCase()}|${url}`;
			};
			const merged: unknown[] = [...params.updatedPayloads];
			const seenKeys = new Set(merged.map(keyOf).filter((k): k is string => Boolean(k)));
			let addedWhileRunning = false;
			for (const extra of Array.isArray(latestState?.payloads) ? latestState.payloads : []) {
				const k = keyOf(extra);
				if (!k || seenKeys.has(k)) continue;
				seenKeys.add(k);
				merged.push(extra);
				addedWhileRunning = true;
			}

			const refreshedHeldAt = addedWhileRunning && typeof latestState?.heldAt === "string" ? latestState.heldAt : params.heldAt;
			const checkCount = addedWhileRunning ? 0 : params.nextCheckCount;
			const nextHold: Record<string, unknown> = {
				payloads: merged,
				heldAt: refreshedHeldAt,
				lastCheckedAt: params.checkedAt.toISOString(),
				checkCount,
			};
			recordEvent(tx, {
				reportId: params.reportId,
				jobId: params.jobId,
				eventType: "report.malware_proof_checked",
				data: nextHold,
			});

			const heldMs = Date.parse(refreshedHeldAt);
			const ageMs = Number.isFinite(heldMs) ? params.checkedAt.getTime() - heldMs : 0;
			const dedupeKey = `malware-proof:${params.reportId.toString()}`;
			if (ageMs < params.maxPollAgeMs && !activeJobByDedupeKey(tx, dedupeKey, params.jobId)) {
				insertQueuedJob(tx, {
					jobType: "check_malware_proof",
					reportId: params.reportId,
					payload: nextHold,
					dedupeKey,
					nextAttemptAt: new Date(params.checkedAt.getTime() + params.nextDelayMs(checkCount)),
				});
			}
			return true;
		},
		{ behavior: "immediate" },
	);
}

/** Cancel a held malware report when an operator decides it should not be sent. */
export async function dismissMalwareProofReport(reportId: bigint): Promise<boolean> {
	const db = await getDb();
	return db.transaction(
		(tx) => {
			const report = tx.select().from(abuseReports).where(eq(abuseReports.id, reportId)).get();
			if (!report || report.status !== "awaiting_malware_proof") return false;
			const updated = tx
				.update(abuseReports)
				.set({ status: "canceled", updatedAt: now() })
				.where(and(eq(abuseReports.id, reportId), eq(abuseReports.status, "awaiting_malware_proof")))
				.returning({ id: abuseReports.id })
				.get();
			if (!updated) return false;
			tx.delete(jobs).where(and(eq(jobs.dedupeKey, `malware-proof:${reportId.toString()}`), eq(jobs.status, "queued"))).run();
			recordEvent(tx, {
				reportId,
				eventType: "report.status_changed",
				data: { from: "awaiting_malware_proof", to: "canceled", reason: "operator_dismissed" },
			});
			return true;
		},
		{ behavior: "immediate" },
	);
}

/** Every report currently waiting for third-party malware proof, oldest first. */
export async function listReportsAwaitingMalwareProof(): Promise<AbuseReport[]> {
	const db = await getDb();
	return db.select().from(abuseReports).where(eq(abuseReports.status, "awaiting_malware_proof")).orderBy(asc(abuseReports.createdAt)).all();
}

export async function getReport(reportId: bigint): Promise<AbuseReport | undefined> {
	const db = await getDb();
	return db.select().from(abuseReports).where(eq(abuseReports.id, reportId)).get();
}

/** The reports of these ids, in no particular order; unknown ids are left out. */
export async function listReportsByIds(reportIds: readonly bigint[]): Promise<AbuseReport[]> {
	const db = await getDb();
	return db.select().from(abuseReports).where(inArray(abuseReports.id, [...reportIds])).all();
}

/**
 * The first report a case owns: an email case's only one, a website case's
 * first confirmed site's or funnel business's. A case may own several (one
 * per site and business, and those derived from them): see
 * listReportsForSubmission and, for those it joined, listJoinedReportsForSubmission.
 */
export async function getReportForSubmission(submissionId: bigint): Promise<AbuseReport | undefined> {
	const db = await getDb();
	return db.select().from(abuseReports).where(eq(abuseReports.submissionId, submissionId)).orderBy(asc(abuseReports.createdAt)).get();
}

export async function listReportsForSubmission(submissionId: bigint | readonly bigint[]): Promise<AbuseReport[]> {
	const db = await getDb();
	return db.select().from(abuseReports).where(inArray(abuseReports.submissionId, idList(submissionId))).orderBy(asc(abuseReports.createdAt)).all();
}

/** Other cases' reports this case joined, with whether the join was primary or derived. */
export async function listJoinedReportLinksForSubmission(submissionId: bigint): Promise<Array<{ report: AbuseReport; role: AbuseReportCaseRole }>> {
	const db = await getDb();
	return db.select({ report: abuseReports, role: abuseReportCases.role }).from(abuseReportCases)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseReportCases.reportId))
		.where(eq(abuseReportCases.submissionId, submissionId))
		.orderBy(asc(abuseReportCases.createdAt))
		.all();
}

/** Other cases' reports this case joined: the open report of a site it confirmed too, or of an affiliate its funnel led to. */
export async function listJoinedReportsForSubmission(submissionId: bigint): Promise<AbuseReport[]> {
	return (await listJoinedReportLinksForSubmission(submissionId)).map(({ report }) => report);
}

/** The cases that joined a report besides the one owning it, oldest first, with join role. */
export async function listJoinedCaseLinks(reportId: bigint): Promise<Array<{ submissionId: bigint; role: AbuseReportCaseRole }>> {
	const db = await getDb();
	return db.select({ submissionId: abuseReportCases.submissionId, role: abuseReportCases.role }).from(abuseReportCases)
		.where(eq(abuseReportCases.reportId, reportId))
		.orderBy(asc(abuseReportCases.createdAt))
		.all();
}

/** The cases that joined a report besides the one owning it, oldest first. */
export async function listJoinedCases(reportId: bigint): Promise<bigint[]> {
	return (await listJoinedCaseLinks(reportId)).map(({ submissionId }) => submissionId);
}

export async function listTargets(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db.select().from(abuseTargets).where(inArray(abuseTargets.reportId, idList(reportId))).orderBy(asc(abuseTargets.ordinal)).all();
}

/** Targets without `resolverSnapshot` (a multi-megabyte JSON blob unused by report/campaign views). */
export async function listTargetSummaries(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db
		.select({
			id: abuseTargets.id,
			reportId: abuseTargets.reportId,
			ordinal: abuseTargets.ordinal,
			originalInput: abuseTargets.originalInput,
			originalInputs: abuseTargets.originalInputs,
			normalizedTarget: abuseTargets.normalizedTarget,
			targetType: abuseTargets.targetType,
			observedUrls: abuseTargets.observedUrls,
			resolutionStatus: abuseTargets.resolutionStatus,
			disposition: abuseTargets.disposition,
			createdAt: abuseTargets.createdAt,
			updatedAt: abuseTargets.updatedAt,
		})
		.from(abuseTargets)
		.where(inArray(abuseTargets.reportId, idList(reportId)))
		.orderBy(asc(abuseTargets.ordinal))
		.all();
}

/** Add or refresh a code-derived target without duplicating it on job replay. */
export async function upsertDerivedTarget(params: {
	reportId: bigint;
	normalizedTarget: string;
	targetType: "domain" | "ip";
	observedUrls: string[];
	resolverSnapshot: Record<string, unknown>;
	disposition: string;
}) {
	const db = await getDb();
	return db.transaction((tx) => {
		const existing = tx
			.select()
			.from(abuseTargets)
			.where(and(eq(abuseTargets.reportId, params.reportId), eq(abuseTargets.normalizedTarget, params.normalizedTarget)))
			.get();
		const timestamp = now();
		if (existing) {
			if (existing.resolutionStatus === "pending") {
				tx.update(abuseTargets).set({
					observedUrls: params.observedUrls,
					resolutionStatus: "resolved",
					resolverSnapshot: params.resolverSnapshot,
					disposition: params.disposition,
					updatedAt: timestamp,
				}).where(eq(abuseTargets.id, existing.id)).run();
			}
			return tx.select().from(abuseTargets).where(eq(abuseTargets.id, existing.id)).get()!;
		}
		const maximum = tx.select({ ordinal: abuseTargets.ordinal }).from(abuseTargets)
			.where(eq(abuseTargets.reportId, params.reportId)).orderBy(asc(abuseTargets.ordinal)).all().at(-1)?.ordinal ?? -1;
		const id = generateId();
		tx.insert(abuseTargets).values({
			id,
			reportId: params.reportId,
			ordinal: maximum + 1,
			originalInput: params.normalizedTarget,
			originalInputs: [params.normalizedTarget],
			normalizedTarget: params.normalizedTarget,
			targetType: params.targetType,
			observedUrls: params.observedUrls,
			resolutionStatus: "resolved",
			resolverSnapshot: params.resolverSnapshot,
			disposition: params.disposition,
			createdAt: timestamp,
			updatedAt: timestamp,
		}).run();
		recordEvent(tx, {
			reportId: params.reportId,
			targetId: id,
			eventType: "target.derived",
			data: { normalizedTarget: params.normalizedTarget, disposition: params.disposition },
		});
		return tx.select().from(abuseTargets).where(eq(abuseTargets.id, id)).get()!;
	}, { behavior: "immediate" });
}

export async function listRoutes(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db.select().from(abuseProviderRoutes).where(inArray(abuseProviderRoutes.reportId, idList(reportId))).orderBy(asc(abuseProviderRoutes.createdAt)).all();
}

/** Routes without `resolutionSnapshot` (150+ MB across routes, unused by report/provider summary views). */
export async function listRouteSummaries(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db
		.select({
			id: abuseProviderRoutes.id,
			reportId: abuseProviderRoutes.reportId,
			targetId: abuseProviderRoutes.targetId,
			routeKey: abuseProviderRoutes.routeKey,
			providerRegistryKey: abuseProviderRoutes.providerRegistryKey,
			providerDisplayName: abuseProviderRoutes.providerDisplayName,
			routeType: abuseProviderRoutes.routeType,
			verifiedEmail: abuseProviderRoutes.verifiedEmail,
			resolverProvenance: abuseProviderRoutes.resolverProvenance,
			status: abuseProviderRoutes.status,
			createdAt: abuseProviderRoutes.createdAt,
			updatedAt: abuseProviderRoutes.updatedAt,
		})
		.from(abuseProviderRoutes)
		.where(inArray(abuseProviderRoutes.reportId, idList(reportId)))
		.orderBy(asc(abuseProviderRoutes.createdAt))
		.all();
}

export async function getRoute(routeId: bigint): Promise<AbuseProviderRoute | undefined> {
	const db = await getDb();
	return db.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, routeId)).get();
}

export async function getTarget(targetId: bigint) {
	const db = await getDb();
	return db.select().from(abuseTargets).where(eq(abuseTargets.id, targetId)).get();
}

export async function getReportInput(reportId: bigint) {
	const report = await getReport(reportId);
	if (!report) return undefined;
	const targets = await listTargets(reportId);
	const artifacts = await listArtifacts(reportId, ["user_evidence_original"]);
	return { report, targets, evidenceArtifacts: artifacts };
}

/**
 * Compare-and-set only the report-level phases that exist before a route
 * transition can derive the aggregate.  Route outcomes use
 * `recomputeReportStatusInTransaction` instead, which makes a route's
 * durable state the single source of truth for public progress.
 */

export async function transitionReportStatus(params: {
	reportId: bigint;
	from: AbuseReportStatus | AbuseReportStatus[];
	to: AbuseReportStatus;
	data?: Record<string, unknown>;
}): Promise<boolean> {
	const db = await getDb();
	const expected = new Set(Array.isArray(params.from) ? params.from : [params.from]);
	return db.transaction(
		(tx) => {
			const report = tx.select({ status: abuseReports.status }).from(abuseReports).where(eq(abuseReports.id, params.reportId)).get();
			if (!report || !expected.has(report.status)) return false;
			if (report.status === params.to) return true;
			const updated = tx
				.update(abuseReports)
				.set({ status: params.to, updatedAt: now() })
				.where(and(eq(abuseReports.id, params.reportId), eq(abuseReports.status, report.status)))
				.returning({ id: abuseReports.id })
				.get();
			if (!updated) return false;
			recordEvent(tx, {
				reportId: params.reportId,
				eventType: "report.status_changed",
				data: { from: report.status, to: params.to, ...(params.data ?? {}) },
			});
			return true;
		},
		{ behavior: "immediate" }
	);
}

/** Submitted provider routes of the given providers, with the time their receipt was recorded. */
/** Provider runs whose submission may have reached the provider without an answer, with their routes. */
export async function listUnresolvedProviderRuns(providerRegistryKeys: string[]) {
	if (providerRegistryKeys.length === 0) return [];
	const db = await getDb();
	return db
		.select({ route: abuseProviderRoutes, run: abuseProviderRuns })
		.from(abuseProviderRoutes)
		.innerJoin(abuseProviderRuns, eq(abuseProviderRuns.routeId, abuseProviderRoutes.id))
		.where(and(
			eq(abuseProviderRoutes.status, "unknown_external_state"),
			eq(abuseProviderRuns.executionStatus, "unknown_external_state"),
			inArray(abuseProviderRoutes.providerRegistryKey, providerRegistryKeys),
		))
		.all();
}

export async function listSubmittedRoutesWithReceipt(providerRegistryKeys: string[]) {
	if (providerRegistryKeys.length === 0) return [];
	const db = await getDb();
	return db
		.select({ route: abuseProviderRoutes, submittedAt: abuseProviderRuns.createdAt })
		.from(abuseProviderRoutes)
		.innerJoin(abuseProviderRuns, eq(abuseProviderRuns.routeId, abuseProviderRoutes.id))
		.where(and(
			eq(abuseProviderRoutes.status, "submitted"),
			inArray(abuseProviderRoutes.providerRegistryKey, providerRegistryKeys),
			isNotNull(abuseProviderRuns.confirmationId),
		))
		.all();
}
