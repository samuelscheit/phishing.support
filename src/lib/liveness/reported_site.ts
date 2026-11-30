import { reportSubjectOf } from "../abuse/case_report_subject";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseReport, AbuseTarget } from "../abuse/schema";
import { checkSite, type SiteCheckDependencies, type SiteCheckResult } from "./check";
import { isUp, persistentlyUnreachable, takedownOf } from "./layer";
import { listSiteChecksForTargets } from "./repository";
import type { SiteCheck } from "./schema";

/** A reported site: its report, its target and the URL that is visited. */
export type ReportedSite = { reportId: bigint; targetId: bigint; url: string };

/**
 * The hosts that receive the case's stolen data, when every one of them is
 * down by its own checks (`takedownOf`: not answering counts only once it
 * lasts); undefined when one is still up, was never checked, or is a
 * service account (a Telegram bot or Discord webhook, which no check can
 * see), or when the case reported no backend. Only the case's own report
 * (no idempotency key) has backends: a linked report is one itself.
 */
async function deadBackends(report: Pick<AbuseReport, "idempotencyKey" | "submissionId">): Promise<string[] | undefined> {
	if (report.idempotencyKey !== null || report.submissionId === null) return undefined;
	const linked = (await AbuseRepository.listReportsForSubmission(report.submissionId))
		.filter((candidate) => candidate.status !== "canceled" && candidate.idempotencyKey !== null && reportSubjectOf(candidate.idempotencyKey, undefined) === "data_drop");
	const backends: Array<{ target: AbuseTarget; reportedAt: Date }> = [];
	for (const candidate of linked) {
		for (const target of await AbuseRepository.listTargets(candidate.id)) backends.push({ target, reportedAt: candidate.createdAt });
	}
	if (!backends.length || backends.some(({ target }) => target.targetType !== "domain" && target.targetType !== "ip")) return undefined;
	const checks = Map.groupBy(await listSiteChecksForTargets(backends.map(({ target }) => target.id)), (check) => check.targetId);
	const down = backends.every(({ target, reportedAt }) => {
		const takedown = takedownOf(checks.get(target.id) ?? [], reportedAt);
		return takedown.downAt !== undefined && !takedown.stillOnline;
	});
	return down ? [...new Set(backends.map(({ target }) => target.normalizedTarget))] : undefined;
}

/** `unreachable` that, after the target's earlier checks since its report, has lasted long enough to be a takedown. */
function lastingOutage(result: SiteCheckResult, earlier: readonly SiteCheck[], reportedAt: Date): SiteCheckResult {
	const run = [...earlier.filter((check) => check.checkedAt >= reportedAt), result];
	if (result.state !== "unreachable" || !persistentlyUnreachable(run)) return result;
	const since = run[run.findLastIndex((check) => check.state !== "unreachable" && check.state !== "persistently_unreachable") + 1]!.checkedAt;
	return { ...result, state: "persistently_unreachable", detail: [result.detail, `Not answering on every check since ${since.toISOString()}.`].filter(Boolean).join(" ") };
}

/**
 * Check a reported site (`checkSite`) and read the visit against what is
 * known of it: a site not answering for days on end is
 * `persistently_unreachable` (`persistentlyUnreachable`, from its own
 * earlier checks); a site that answers while every host it sends stolen
 * data to is down (`deadBackends`) is `backend_down`, the page left
 * harvesting nothing. Liveness records this, and escalation verifies with
 * it, so both agree on a takedown.
 */
export async function checkReportedSite(site: ReportedSite, dependencies: SiteCheckDependencies = {}): Promise<SiteCheckResult> {
	const [result, report, earlier] = await Promise.all([checkSite(site.url, dependencies), AbuseRepository.getReport(site.reportId), listSiteChecksForTargets([site.targetId])]);
	if (!report) return result;
	if (!isUp(result.state)) return lastingOutage(result, earlier, report.createdAt);
	const dead = await deadBackends(report);
	if (!dead) return result;
	return { ...result, state: "backend_down", detail: [result.detail, `Every host the site sends stolen data to is down: ${dead.join(", ")}.`].filter(Boolean).join(" ") };
}
