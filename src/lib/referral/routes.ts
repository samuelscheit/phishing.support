import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute, AbuseRouteStatus } from "../abuse/schema";

/**
 * Route keys of a campaign's referral report. Every mail is its own route:
 * the complaint and each supplement to an authority, and each preservation
 * notice to a provider. Replies correlate to the route they answer.
 */
export function authorityRegistryKey(authorityId: string): string {
	return `authority:${authorityId}`;
}

export function preservationRegistryKey(recipient: string): string {
	return `preservation:${recipient.toLowerCase()}`;
}

export function isAuthorityRoute(route: Pick<AbuseProviderRoute, "providerRegistryKey">): boolean {
	return route.providerRegistryKey.startsWith("authority:");
}

export function isPreservationRoute(route: Pick<AbuseProviderRoute, "providerRegistryKey">): boolean {
	return route.providerRegistryKey.startsWith("preservation:");
}

export function authorityIdOf(route: Pick<AbuseProviderRoute, "providerRegistryKey">): string | undefined {
	return isAuthorityRoute(route) ? route.providerRegistryKey.slice("authority:".length) : undefined;
}

/** What a referral route's mail is: the first complaint, a supplement, or a preservation notice. */
export type ReferralMailKind = "complaint" | "supplement" | "preservation_notice";

export function referralMailKind(route: Pick<AbuseProviderRoute, "resolutionSnapshot">): ReferralMailKind | undefined {
	const kind = route.resolutionSnapshot?.referralMailKind;
	return kind === "complaint" || kind === "supplement" || kind === "preservation_notice" ? kind : undefined;
}

/** The campaign members a mail of a campaign report carried, by `memberKey`. */
export function reportedMemberKeys(route: Pick<AbuseProviderRoute, "resolutionSnapshot">): string[] {
	const keys = route.resolutionSnapshot?.memberKeys;
	return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [];
}

/** Route statuses of a campaign mail that reached, or is on its way to, its recipient. */
export const SENT_STATUSES: ReadonlySet<AbuseRouteStatus> = new Set<AbuseRouteStatus>(["verified", "queued", "running", "submitted", "awaiting_provider_reply", "acknowledged", "provider_rejected", "delivery_failed", "unknown_external_state"]);
/** A sent mail, or one drafted and waiting for approval. */
export const LIVE_STATUSES: ReadonlySet<AbuseRouteStatus> = new Set<AbuseRouteStatus>([...SENT_STATUSES, "awaiting_approval"]);

/**
 * The members one recipient (`registryKey`) was told about, on any
 * campaign's report: a member reported under a campaign that was merged
 * away or split off since still counts. A mail that never arrived
 * (`delivery_failed`) or was discarded reported nothing.
 */
export async function reportedMembers(registryKey: string, routes?: readonly AbuseProviderRoute[]): Promise<Set<string>> {
	const all = routes ?? await AbuseRepository.listCampaignRoutesByRegistryKey(registryKey);
	return new Set(all
		.filter((route) => route.providerRegistryKey === registryKey && LIVE_STATUSES.has(route.status) && route.status !== "delivery_failed")
		.flatMap(reportedMemberKeys));
}
