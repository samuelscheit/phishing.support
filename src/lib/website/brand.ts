import { registrableDomain } from "../abuse/security/security";
import { routeSiteAssessments } from "./routes";
import type { WebsiteRoute } from "./types";

/** A brand a phishing verdict names: as visitors know it, and its own official website. */
export type ImpersonatedBrand = { name: string; officialUrl: string };

/** A brand name compared without case, accents, spacing or punctuation ("Coinbase Wallet" and "coinbase-wallet" are one). */
export function brandNameKey(name: string): string {
	return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function officialDomain(officialUrl: string): string | undefined {
	try {
		return registrableDomain(new URL(officialUrl).hostname);
	} catch {
		return undefined;
	}
}

/**
 * Two verdicts name one brand: their official websites share a registrable
 * domain (AWS at aws.amazon.com and Amazon at www.amazon.com), or their names
 * are the same once spelling noise is gone.
 */
export function isSameBrand(a: ImpersonatedBrand, b: ImpersonatedBrand): boolean {
	const [domainA, domainB] = [officialDomain(a.officialUrl), officialDomain(b.officialUrl)];
	if (domainA && domainA === domainB) return true;
	const [nameA, nameB] = [brandNameKey(a.name), brandNameKey(b.name)];
	return nameA !== "" && nameA === nameB;
}

/** The brands a website case's phishing verdicts name, across every route; none for a brandless kit or a malware case. */
export function phishingBrands(website: { routes?: WebsiteRoute[] }): ImpersonatedBrand[] {
	return routeSiteAssessments(website).flatMap((assessment) => (assessment.finding === "phishing" && assessment.impersonatedBrand ? [assessment.impersonatedBrand] : []));
}
