import { campaignOwnDomains, officialBrandDomain } from "../campaign/brand_domain";
import type { Dossier, DossierSite } from "../referral/dossier";
import type { BrandOwner, Directory } from "./directory";

/** The sites of a campaign that imitate one brand owner of the directory. */
export type MatchedBrand = { owner: BrandOwner; sites: DossierSite[] };

/**
 * A brand the campaign's sites imitate that the directory has no channel
 * for: no entry, or only a group entry that publishes none (each member of
 * a group such as the Volksbanken may publish its own). Discovery looks for
 * one (`brand_report/discovery.ts`).
 */
export type UnmatchedBrand = { domain: string; name: string; officialUrl: string; sites: DossierSite[] };

export type CampaignBrands = { matched: MatchedBrand[]; unmatched: UnmatchedBrand[] };

/**
 * Which brand owners a campaign's sites imitate, by the registrable domain of
 * the official site each verdict names; never by the brand's name, which a
 * model wrote. A domain the campaign itself uses is never a brand
 * (`officialBrandDomain`). A domain a disabled entry names is neither
 * matched nor sent to discovery: the operator switched it off.
 */
export function campaignBrands(dossier: Pick<Dossier, "sites">, directory: Pick<Directory, "lookup" | "isDisabled">): CampaignBrands {
	const own = campaignOwnDomains(dossier);
	const matched = new Map<string, MatchedBrand>();
	const unmatched = new Map<string, UnmatchedBrand>();
	for (const site of dossier.sites) {
		const domain = officialBrandDomain(site, own);
		const impersonates = site.verdict?.impersonates;
		if (!domain || !impersonates || directory.isDisabled(domain)) continue;
		const match = directory.lookup(domain);
		if (match && !(match.via === "pattern" && match.owner.channel.kind === "none")) {
			const entry = matched.get(match.owner.id) ?? { owner: match.owner, sites: [] };
			entry.sites.push(site);
			matched.set(match.owner.id, entry);
			continue;
		}
		const entry = unmatched.get(domain) ?? { domain, name: impersonates.name, officialUrl: impersonates.officialUrl, sites: [] };
		entry.sites.push(site);
		unmatched.set(domain, entry);
	}
	return {
		matched: [...matched.values()].sort((a, b) => b.sites.length - a.sites.length || a.owner.id.localeCompare(b.owner.id)),
		unmatched: [...unmatched.values()].sort((a, b) => b.sites.length - a.sites.length || a.domain.localeCompare(b.domain)),
	};
}
