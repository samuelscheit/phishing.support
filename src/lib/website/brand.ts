import { registrableDomain } from "../abuse/security/security";
import { siteOf } from "../network/registered_domain";
import { routeSiteAssessments } from "./routes";
import type { WebsiteRoute } from "./types";

/** A brand a phishing verdict names: as visitors know it, and its own official website. */
export type ImpersonatedBrand = { name: string; officialUrl: string };

/** A brand name compared without case, accents, spacing or punctuation ("Coinbase Wallet" and "coinbase-wallet" are one). */
export function brandNameKey(name: string): string {
	return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The site a brand's official website is: its registrable domain, or a platform tenant of its own (a.vercel.app); none for a bare public suffix or an unparsable address. */
function officialSite(officialUrl: string): string | undefined {
	let host: string;
	try {
		host = new URL(officialUrl).hostname;
	} catch {
		return undefined;
	}
	return registrableDomain(host) ? siteOf(host).site : undefined;
}

/**
 * Two verdicts name one brand: their official websites are one site (AWS at
 * aws.amazon.com and Amazon at www.amazon.com; never two tenants of one
 * platform, a.vercel.app and b.vercel.app), or their names
 * are the same once spelling noise is gone.
 */
export function isSameBrand(a: ImpersonatedBrand, b: ImpersonatedBrand): boolean {
	const [domainA, domainB] = [officialSite(a.officialUrl), officialSite(b.officialUrl)];
	if (domainA && domainA === domainB) return true;
	const [nameA, nameB] = [brandNameKey(a.name), brandNameKey(b.name)];
	return nameA !== "" && nameA === nameB;
}

/** The brands a website case's phishing verdicts name, across every route; none for a brandless kit or a malware case. */
export function phishingBrands(website: { routes?: WebsiteRoute[] }): ImpersonatedBrand[] {
	return routeSiteAssessments(website).flatMap((assessment) => (assessment.finding === "phishing" && assessment.impersonatedBrand ? [assessment.impersonatedBrand] : []));
}
