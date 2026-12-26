import { websiteSite } from "../info/site";
import { disputedSignIn } from "../analysis/ownership_decision";
import type { VisitDataSent, WebsiteSiteClassification } from "../types";

/** Why a navigation lure that nothing proved is not reported. */
export const UNPROVEN_LURE_CLAIM = "it only links to a sign-in, registration, or payment step, as any site does, and no page the visit reached asked for that data or sent it off";

/** A phishing verdict that rests only on the page's ordinary links to a step that asks for data, which the page does not collect itself. */
export function isNavigationLure(classification: WebsiteSiteClassification): boolean {
	return classification.finding === "phishing" && classification.lure === "navigation" && !classification.collectionFields?.length;
}

type JudgedSite = { position: number; classification: WebsiteSiteClassification };

/**
 * The walk's site verdicts, each navigation lure that nothing proved made
 * insufficient evidence. A page posing as a brand whose sign-in and
 * registration buttons only lead elsewhere is phishing when that elsewhere
 * collects the data: the lure stands when its own pages sent the visit's
 * synthetic values, or when a site the walk reached after it collects them
 * (a page with collection fields, or pages that sent values). Otherwise it
 * is a page that links out, as affiliate and review doorways posing as a
 * casino's official site do (ec-bet365.com, whose "Registrarse" went
 * through a tracker to a blank page, was reported as bet365 credential
 * theft on 2026-12-03). A deceptive notice is not touched: its lie stands
 * on its own.
 */
export function provenLures<Site extends JudgedSite>(verdicts: ReadonlyMap<string, Site>, pages: ReadonlyArray<{ url: string; dataSent?: readonly VisitDataSent[] }>): Map<string, Site> {
	const bySite = Map.groupBy(pages, (page) => websiteSite(page.url));
	const sent = (site: string) => bySite.get(site)?.some((page) => page.dataSent?.length);
	const collects = (site: string, { classification }: Site) => {
		if (classification.finding !== "phishing" || (!classification.collectionFields?.length && !sent(site))) return false;
		// A sign-in under review cannot be the sole evidence against the page that linked to it.
		const observed = bySite.get(site);
		return !classification.ownershipCheck || Boolean(observed?.length && !disputedSignIn(classification, observed[0]!.url, observed.flatMap((page) => page.dataSent ?? [])));
	};
	const proven = (site: string, lure: Site) => sent(site) || [...verdicts].some(([other, later]) => later.position > lure.position && collects(other, later));
	return new Map([...verdicts].map(([site, verdict]) => [site, isNavigationLure(verdict.classification) && !proven(site, verdict)
		? { ...verdict, classification: { finding: "insufficient_evidence", rejectedClaim: UNPROVEN_LURE_CLAIM } }
		: verdict]));
}
