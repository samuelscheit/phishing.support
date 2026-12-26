import { getDb } from "@/lib/db";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { generateId } from "@/lib/db/ids";
import { seedTrylevoReports } from "@/lib/submissions/trylevo_reports.fixtures";
import { getProviderSubmissionProvider } from "../providers";
import type { DecisionAnswer } from "../providers/submission_contracts";
import { AbuseRepository } from "../repository";
import { abuseProviderRoutes, jobs, type AbuseRouteStatus, type JobType } from "../schema";

export const CASE = 382288122546756522n;
export const REASON = "trylevo.app is operated by Levo itself: levo.app links to trylevo.app/register, and both share the dedicated IP 100.25.19.69.";
export const AT = new Date("2026-12-01T09:00:00.000Z");

type Owner = { reportId: bigint; targetId: bigint };

/** A route straight into the store, as the resolver leaves one that never reached its provider. */
export async function insertRoute(owner: Owner, key: string, status: AbuseRouteStatus, job?: { type: JobType; running?: boolean }): Promise<bigint> {
	const db = await getDb();
	const id = generateId();
	db.insert(abuseProviderRoutes).values({
		id, reportId: owner.reportId, targetId: owner.targetId, routeKey: `${key}:${id}`, providerRegistryKey: key, providerDisplayName: `${key} abuse`,
		routeType: "email", verifiedEmail: `abuse@${key}.example`, resolverProvenance: {}, resolutionSnapshot: {}, status,
	}).run();
	if (job) {
		db.insert(jobs).values({
			id: generateId(), jobType: job.type, reportId: owner.reportId, routeId: id, payload: {},
			status: job.running ? "running" : "queued", leaseOwner: job.running ? "other-worker" : null,
			leaseExpiresAt: job.running ? new Date(Date.now() + 3_600_000) : null, nextAttemptAt: AT,
		}).run();
	}
	return id;
}

/**
 * Case 382288122546756522 with the trylevo reports: of the site's routes,
 * Cloudflare (its abusereply@ channel), the host (a mail thread), NameSilo
 * (no follow-up channel) and Netcraft (its issue report) were reached; of
 * the payload host's, Eranet (a form that needs a screenshot), Cloudflare
 * (an answer lost, no receipt) and Netcraft. Three of the site's routes
 * never reached anyone: a mail still queued, a drafted mail, and a mail
 * whose job is running right now.
 */
export async function seedCase() {
	await SubmissionsEntity.create({ id: CASE, kind: "website", data: { kind: "website", website: { url: "https://trylevo.app/" } }, dedupeKey: "website-trylevo.app", status: "reported", siteGroup: "trylevo.app" });
	const { site, payloadHost } = await seedTrylevoReports(CASE);
	const queued = await insertRoute(site, "queued-host", "queued", { type: "send_email" });
	const drafted = await insertRoute(site, "drafted-cert", "awaiting_approval");
	const busy = await insertRoute(site, "busy-host", "running", { type: "send_email", running: true });
	await AbuseRepository.enqueueJob({ jobType: "escalate_target", reportId: site.reportId, payload: { targetId: site.targetId.toString() }, dedupeKey: `escalation:${site.targetId}` });
	return { site, payloadHost, queued, drafted, busy };
}

/** Netcraft's issue report, one per submission, recorded instead of posted (or refused with `refuse`); every other provider as registered. */
export function providers(refuse?: () => Error) {
	const issues: DecisionAnswer[] = [];
	const providerFor = ((key: string) => {
		const provider = getProviderSubmissionProvider(key);
		if (key !== "netcraft" || !provider) return provider;
		return {
			...provider,
			noticeChannel: {
				kind: "form" as const,
				name: "Netcraft's issue report",
				onePerSubmission: true,
				submit: async (answer: DecisionAnswer, markSending: () => Promise<void>) => {
					await markSending();
					if (refuse) throw refuse();
					issues.push(answer);
				},
			},
		};
	}) as typeof getProviderSubmissionProvider;
	return { issues, providerFor };
}
