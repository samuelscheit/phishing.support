import type { SiteCheckResult } from "../../liveness/check";
import { checkReportedSite } from "../../liveness/reported_site";
import { TAKEN_DOWN_STATES } from "../../liveness/schema";
import type { DecisionToolDependencies } from "./tools";

const MAX_CHECKED_URLS = 5;

/**
 * Our own check of every URL the report names (the target's own address
 * when it names none), read as liveness reads it (`checkReportedSite`): with
 * the target's earlier checks and the case's data drops.
 */
export async function checkReportedSites(owner: { reportId: bigint; targetId: bigint }, target: { normalizedTarget: string; observedUrls: readonly string[] }, dependencies: DecisionToolDependencies): Promise<SiteCheckResult[]> {
	const observed = target.observedUrls.filter((url) => /^https?:\/\//i.test(url)).slice(0, MAX_CHECKED_URLS);
	const urls = observed.length ? observed : [`https://${target.normalizedTarget}/`];
	const results = await Promise.all(urls.map(async (url) => {
		try {
			return await checkReportedSite({ ...owner, url }, {
				...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
				...(dependencies.assertPublicHost ? { assertPublicHost: dependencies.assertPublicHost } : {}),
				...(dependencies.signal ? { signal: dependencies.signal } : {}),
				...dependencies.liveness,
			});
		} catch (error) {
			if (dependencies.signal?.aborted) throw dependencies.signal.reason;
			return undefined;
		}
	}));
	return results.filter((result): result is SiteCheckResult => result !== undefined);
}

/** Every reported site is taken down (`TAKEN_DOWN_STATES`): the provider's decision stands. */
export function takedownConfirmed(checks: readonly SiteCheckResult[]): boolean {
	return checks.length > 0 && checks.every((check) => TAKEN_DOWN_STATES.includes(check.state));
}
