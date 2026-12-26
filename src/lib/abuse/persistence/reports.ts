import { and, asc, eq, exists, inArray, isNotNull, isNull, like, ne, or, sql } from "drizzle-orm";

import { getDb, type DbExecutor, type Transaction } from "../../db";
import { generateId } from "../../db/ids";
import { submissions } from "../../db/schema";
import { siteChecks, type SiteCheckState } from "../../liveness/schema";
import { siteGroupOf } from "../../network/registered_domain";
import { DAY_MS } from "../../util/date_time";
import { asRecord } from "../../util/values";
import { hasPathTenants, websiteSite } from "../../website/info/site";
import type { ValidatedAbuseReportRequest } from "../contracts";
import {
	abuseEvents,
	abuseProviderRuns,
	abuseReportCases,
	abuseReports,
	abuseTargets,
	type AbuseReport,
	type AbuseReportCaseRole,
	type AbuseReportStatus,
	type AbuseTargetType,
} from "../schema";
import { targetSiteGroup } from "./retraction";
import { now, recordEvent } from "./shared";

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
export async function siteGroupReport(group: string, at = new Date()) {
	return siteGroupReportIn(await getDb(), group, at);
}

export function siteGroupReportIn(tx: DbExecutor, group: string, at = new Date()): { reportId: bigint; submissionId: bigint; takenDown: boolean } | undefined {
	const candidates = siteGroupReports(tx, group).filter((candidate) => candidate.status !== "canceled");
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
export function existingCaseReport(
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
	selfIdempotencyKey: string | null,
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
			if (submissionId !== null && candidate.submissionId === submissionId) {
				if (selfIdempotencyKey === null && candidate.idempotencyKey !== null) return false;
				return candidate.site === selfSite;
			}
			return true;
		});
	}
	if (primaryTarget.targetType === "service_account") {
		return targetReports(tx, primaryTarget.normalizedTarget).find((candidate) => {
			if (candidate.id === selfReportId) return false;
			if (!standing(candidate, at, REPORT_JOIN_WINDOW_MS, RELEASE_DUPLICATE_EXCLUDED_STATUSES)) return false;
			if (submissionId !== null && candidate.submissionId === submissionId && selfIdempotencyKey === null && candidate.idempotencyKey !== null) return false;
			return true;
		});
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
 * A newer ready report may already cover the decision. Retire the duplicate's key so another
 * attempt can reuse it if the survivor later fails. Move the owner and each joined case together
 * with their roles and observed URLs, leaving the old report and its audit trail intact.
 */
export function supersedeCoveredReport(
	tx: Transaction,
	report: Pick<AbuseReport, "id" | "submissionId" | "idempotencyKey" | "status">,
	timestamp: Date,
	decision: {
		mode: "verified" | "bypassed" | "retry_upgrade" | "investigation_released";
		request?: Pick<ValidatedAbuseReportRequest, "targets">;
		eventData?: Record<string, unknown>;
	},
): { reportId: bigint; submissionId: bigint | null } | undefined {
	const { mode, request: retry } = decision;
	const primary = retry?.targets[0] ?? tx
		.select({ targetType: abuseTargets.targetType, normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls })
		.from(abuseTargets)
		.where(and(eq(abuseTargets.reportId, report.id), eq(abuseTargets.ordinal, 0)))
		.get();
	const survivor = findStandingReadyDuplicate(tx, report.id, report.submissionId, report.idempotencyKey, primary, timestamp);
	if (!survivor) return undefined;

	tx.update(abuseReports)
		.set({ status: "canceled", idempotencyKey: `superseded:${report.id}`, updatedAt: timestamp })
		.where(and(eq(abuseReports.id, report.id), eq(abuseReports.status, report.status)))
		.run();

	// The survivor already owns its own case. Its additional URLs belong directly on the target.
	const ownerUrls = new Set<string>();
	const transfer = (submissionId: bigint, role: AbuseReportCaseRole, urls: readonly string[]) => {
		if (submissionId === survivor.submissionId) {
			for (const url of urls) ownerUrls.add(url);
		} else {
			joinCase(tx, survivor.id, submissionId, urls, { supersededReportId: report.id.toString() }, role);
		}
	};
	if (report.submissionId !== null) {
		const urls = retry ? retry.targets.flatMap((target) => target.observedUrls) : primary?.observedUrls ?? [];
		transfer(report.submissionId, report.idempotencyKey ? "derived" : "primary", urls);
	}
	const joined = tx.select({ submissionId: abuseReportCases.submissionId, role: abuseReportCases.role })
		.from(abuseReportCases)
		.where(eq(abuseReportCases.reportId, report.id))
		.orderBy(asc(abuseReportCases.createdAt), asc(abuseReportCases.id))
		.all();
	if (joined.length) {
		const urls = joinedUrlsBySubmission(tx, report.id);
		for (const row of joined) transfer(row.submissionId, row.role, urls.get(row.submissionId.toString()) ?? []);
	}
	if (ownerUrls.size) {
		const target = tx.select({ id: abuseTargets.id, observedUrls: abuseTargets.observedUrls })
			.from(abuseTargets)
			.where(and(eq(abuseTargets.reportId, survivor.id), eq(abuseTargets.ordinal, 0)))
			.get();
		if (target) {
			for (const url of target.observedUrls) ownerUrls.delete(url);
			if (ownerUrls.size) {
				tx.update(abuseTargets)
					.set({ observedUrls: [...target.observedUrls, ...ownerUrls], updatedAt: timestamp })
					.where(eq(abuseTargets.id, target.id))
					.run();
			}
		}
	}

	recordEvent(tx, {
		reportId: report.id,
		eventType: report.status === "investigating" ? "report.investigation_superseded" : "report.malware_proof_superseded",
		data: { ...decision.eventData, from: report.status, to: "canceled", supersededByReportId: survivor.id.toString(), mode },
	});
	return { reportId: survivor.id, submissionId: survivor.submissionId };
}

/** Link a case to another case's report of the same subject, recording any newly observed URLs or role upgrade. */
export function joinCase(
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
export function releaseCollectedCaseIn(tx: DbExecutor, reportId: bigint, submissionId: bigint): void {
	const left = tx.delete(abuseReportCases)
		.where(and(eq(abuseReportCases.reportId, reportId), eq(abuseReportCases.submissionId, submissionId)))
		.returning({ id: abuseReportCases.id })
		.get();
	if (left) recordEvent(tx, { reportId, eventType: "report.case_released", data: { submissionId: submissionId.toString() } });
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
