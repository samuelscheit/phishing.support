import { reportSubjectOf } from "../abuse/case_report_subject";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseReport, AbuseTarget } from "../abuse/schema";
import { checkSite, type SiteCheckDependencies, type SiteCheckResult } from "./check";
import { isUp, takedownOf } from "./layer";
import { listSiteChecksForTargets } from "./repository";

/** A site whose case reported where it sends stolen data: its report and the URL that is visited. */
export type ReportedSite = { reportId: bigint; url: string };

/**
 * The hosts that receive the case's stolen data, when every one of them is
 * down by its own checks (`takedownOf`: a single `unreachable` is not
 * enough); undefined when one is still up, was never checked, or is a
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

/**
 * Check a reported site (`checkSite`), and when it answers, whether the
 * hosts it sends stolen data to are all down (`deadBackends`): the page
 * left then harvests nothing, which is `backend_down`. Liveness records
 * this, and escalation verifies with it, so both agree on a takedown.
 */
export async function checkSiteAndBackends(site: ReportedSite, dependencies: SiteCheckDependencies = {}): Promise<SiteCheckResult> {
	const result = await checkSite(site.url, dependencies);
	if (!isUp(result.state)) return result;
	const report = await AbuseRepository.getReport(site.reportId);
	const dead = report ? await deadBackends(report) : undefined;
	if (!dead) return result;
	return { ...result, state: "backend_down", detail: [result.detail, `Every host the site sends stolen data to is down: ${dead.join(", ")}.`].filter(Boolean).join(" ") };
}
