import { isSameWebsite, websiteSite } from "./site";
import { classifiedEvidenceSource, normalizedEvidence, QUOTE_GAP, verbatimEvidenceQuote, type WebsiteEvidenceArchive } from "../analysis/classification";
import { brandOwnSiteReason, type ReportableWebsiteFinding, type WebsiteNavigationHop, type WebsiteSiteAssessment, type WebsiteSiteClassification } from "../types";

/** A site's verdict: the classification of the page it rests on. */
export type SiteVerdict = { judgedHopIndex: number; classification: WebsiteSiteClassification };

/**
 * The verdict of every hop of a chain, by its site: a redirect or a page of a
 * site shares that site's verdict. A site that only redirected showed no page
 * of its own; it never inherits where it led and has insufficient evidence.
 */
export function chainSiteAssessments(hops: readonly WebsiteNavigationHop[], verdicts: ReadonlyMap<string, SiteVerdict>): WebsiteSiteAssessment[] {
	return hops.map((hop) => {
		const verdict = verdicts.get(websiteSite(hop.url));
		return verdict ? { ...verdict.classification, hopIndex: hop.index, judgedHopIndex: verdict.judgedHopIndex } : { hopIndex: hop.index, finding: "insufficient_evidence" };
	});
}

/**
 * Every URL of the captured site in the navigation, captured page first:
 * single-URL providers receive the page itself, while URL lists also cover
 * the same-site link a visitor actually received.
 */
export function websiteReportUrls(hops: readonly WebsiteNavigationHop[], capturedHop: WebsiteNavigationHop): string[] {
	return [...new Set([capturedHop.url, ...hops.filter((hop) => isSameWebsite(hop.url, capturedHop.url)).map((hop) => hop.url)])];
}


/** The case's verdict when the analyzed page shows nothing reportable. */
export function unreportedVerdict({ finding, rejectedClaim, brandOwnSite }: WebsiteSiteClassification, url: string): string {
	if (finding === "prank_or_troll") return `The captured destination ${url} was classified as a prank or troll page, not phishing or malware; no report was created.`;
	if (brandOwnSite) return `The classifier took ${url} for phishing that imitates ${brandOwnSite.brand}, but ${brandOwnSiteReason(brandOwnSite, new URL(url).hostname)}. A page of the brand's own sends what visitors enter where the brand chose: no host it sent data to is a data drop. No report was created.`;
	if (rejectedClaim) return `The classifier's finding for ${url} was not corroborated by the captured page: ${rejectedClaim}. No report was created.`;
	return `No reportable phishing or malware evidence was found at the captured destination ${url}; no report was created.`;
}

/** The reported finding of a corroborated classification. */
export function reportableFinding(classification: WebsiteSiteClassification): ReportableWebsiteFinding {
	if (classification.finding === "malware") return { finding: "malware" };
	if (classification.finding === "phishing" && classification.phishingBasis) return { finding: "phishing", phishingBasis: classification.phishingBasis };
	throw new Error("A reportable classification is missing its finding or phishing basis.");
}

/**
 * Canonical navigation hop an archive's captured document binds to:
 * 1. The last hop with `contentCaptured && hop.url === archiveUrl` (handles same-URL revisit/redirect chains with ≥2 matches).
 * 2. Else the last non-redirect hop at `archiveUrl` (when `contentCaptured` was left false on the matching destination hop).
 * 3. Else the last hop with `contentCaptured` (when minor URL normalization such as a fragment changed `archiveUrl`).
 * 4. Else the last hop at `archiveUrl`, else the last recorded hop.
 * Always returns the actual hop reference from `hops` (never a detached copy), so
 * `capturedArchiveHop`, `buildWebsiteClassificationInput`, and `reportableWebsiteHop`
 * agree on the exact same hop.
 */
export function canonicalCapturedHop(hops: readonly WebsiteNavigationHop[], archiveUrl: string): WebsiteNavigationHop | undefined {
	return hops.findLast((hop) => hop.contentCaptured && hop.url === archiveUrl)
		?? hops.findLast((hop) => hop.url === archiveUrl && !hop.redirectTo)
		?? hops.findLast((hop) => hop.contentCaptured)
		?? hops.findLast((hop) => hop.url === archiveUrl)
		?? hops.at(-1);
}

export function reportableWebsiteHop(
	hops: WebsiteNavigationHop[],
	assessments: WebsiteSiteAssessment[],
	archive: Pick<WebsiteEvidenceArchive, "url" | "text" | "hiddenFrames" | "offeredDownload" | "clipboardWrites">,
): WebsiteNavigationHop | undefined {
	const capturedHop = canonicalCapturedHop(hops, archive.url);
	if (!capturedHop) return undefined;
	const assessment = assessments.find((candidate) => candidate.hopIndex === capturedHop.index);
	if ((assessment?.finding !== "phishing" && assessment?.finding !== "malware") || !assessment.evidenceQuote) return undefined;
	const source = classifiedEvidenceSource(assessment, archive);
	if (source === undefined) return undefined;
	const stored = assessment.evidenceQuote.split(QUOTE_GAP).join("\n");
	return typeof verbatimEvidenceQuote(stored, normalizedEvidence(source)) === "string"
		? capturedHop
		: undefined;
}

/** Deterministically resolves the canonical navigation hop an archive binds to. */
export function capturedArchiveHop(archive: Pick<WebsiteEvidenceArchive, "url" | "navigationHops">): WebsiteNavigationHop {
	const hop = canonicalCapturedHop(archive.navigationHops, archive.url);
	if (hop) return hop;
	throw new Error("Website archive must bind its content to at least one navigation hop.");
}

export const isReportable = (classification: Pick<WebsiteSiteClassification, "finding">) => classification.finding === "phishing" || classification.finding === "malware";
