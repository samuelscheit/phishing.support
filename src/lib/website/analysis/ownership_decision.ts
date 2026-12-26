import { isSameOwnedSite } from "../../network/registered_domain";
import { thirdPartyServiceOf } from "../../network/third_party_services";
import { canonicalHost } from "../../network/url";
import type { VisitDataSent, WebsiteSiteClassification } from "../types";
import { type Brand, isNamedAfterBrand, isTenantEndpoint } from "./brand_affiliation";

/** Everything needed to release the original page after review. Its files stay in the artifact store. */
export type OwnershipEvidence = {
	urls: string[];
	route: number;
	step: number;
	assessment: WebsiteSiteClassification & {
		finding: "phishing";
		phishingBasis: "credential_theft";
		evidenceQuote: string;
		impersonatedBrand: Brand;
	};
	analysisText: string;
	userAgent?: string;
};

/**
 * A failed ownership check leaves an otherwise ordinary sign-in disputed.
 * The case can still stand on independently observed harm. An analytics
 * event, a post back to the same site, and the brand's own API do not count.
 */
export function disputedSignIn(
	assessment: WebsiteSiteClassification,
	pageUrl: string,
	dataSent: readonly VisitDataSent[],
): assessment is OwnershipEvidence["assessment"] {
	const brand = assessment.impersonatedBrand;
	if (assessment.finding !== "phishing" || assessment.phishingBasis !== "credential_theft" || !brand
		|| !assessment.evidenceQuote || assessment.ownershipCheck !== "unavailable" || assessment.lure) return false;
	const ownHost = new URL(pageUrl).hostname;
	const brandHost = new URL(brand.officialUrl).hostname;
	return !dataSent.some((sent) => {
		if (sent.sameSite || sent.brandOwned || !sent.fields.some((field) => field === "password" || field === "oneTimeCode" || field === "cardNumber")) return false;
		if (!URL.canParse(sent.url)) return false;
		const host = new URL(sent.url).hostname;
		if (isTenantEndpoint(canonicalHost(host))) return true;
		return !isSameOwnedSite(host, ownHost) && !isSameOwnedSite(host, brandHost) && !thirdPartyServiceOf(host) && !isNamedAfterBrand(host, brand.name);
	});
}
