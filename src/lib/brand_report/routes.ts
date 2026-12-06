import type { AbuseProviderRoute } from "../abuse/schema";
import type { BrandMailKind } from "./drafts";

/** The registry key of every mail to one brand owner, on any campaign's report. */
export const brandRegistryKey = (brandId: string) => `brand:${brandId}`;

export function isBrandRoute(route: Pick<AbuseProviderRoute, "providerRegistryKey">): boolean {
	return route.providerRegistryKey.startsWith("brand:");
}

export function brandIdOf(route: Pick<AbuseProviderRoute, "providerRegistryKey">): string | undefined {
	return isBrandRoute(route) ? route.providerRegistryKey.slice("brand:".length) : undefined;
}

/** Whether a brand mail is the first report of a campaign or a supplement with its new sites. */
export function brandMailKind(route: Pick<AbuseProviderRoute, "resolutionSnapshot">): BrandMailKind | undefined {
	const kind = route.resolutionSnapshot?.brandMailKind;
	return kind === "brand_report" || kind === "brand_supplement" ? kind : undefined;
}
