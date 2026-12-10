import { SubmissionsEntity } from "../db/entities/submissions";
import type { WebsiteSubmissionData } from "../db/schema";
import { websiteSite } from "../website/info/site";
import type { WebsiteAccessStep } from "../website/types";

function safeWebsiteSite(url: string): string | undefined {
	try {
		return websiteSite(url);
	} catch {
		return undefined;
	}
}

/**
 * The access steps of the walk that reached a report's URLs: the route
 * whose pages include one of them, else the route the case's verdict rests
 * on. None when that walk did nothing in a page on or before the reported
 * site(s) — a redirector hop earlier in the chain does not inherit the
 * destination site's login or payment steps.
 */
export function websiteAccessSteps(website: WebsiteSubmissionData, observedUrls: readonly string[]): WebsiteAccessStep[] {
	const routes = website.routes ?? [];
	const urls = new Set(observedUrls);
	const matched = routes.find((candidate) => candidate.hops.some((hop) => urls.has(hop.url)));
	const route = matched ?? routes[website.analyzedRoute ?? 0];
	// A visit recorded before access steps were kept has none.
	const steps = route?.visit?.accessSteps ?? [];
	if (!matched || steps.length === 0) return steps;
	const sites = new Set(observedUrls.map(safeWebsiteSite).filter((site): site is string => Boolean(site)));
	if (sites.size === 0) return steps;
	const lastOnSite = steps.findLastIndex((step) => {
		const site = safeWebsiteSite(step.pageUrl);
		return site !== undefined && sites.has(site);
	});
	return lastOnSite >= 0 ? steps.slice(0, lastOnSite + 1) : [];
}

/** The access steps of a report's case, read from the case's stored walk. */
export async function reportAccessSteps(submissionId: bigint | null, observedUrls: readonly string[]): Promise<WebsiteAccessStep[]> {
	if (submissionId === null) return [];
	const submission = await SubmissionsEntity.get(submissionId);
	return submission?.data.kind === "website" ? websiteAccessSteps(submission.data.website, observedUrls) : [];
}
