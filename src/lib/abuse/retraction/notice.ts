import { isSameOwnedSite } from "../../network/registered_domain";
import { SIGNATURE } from "../host_move/notice";

export type RetractionFacts = {
	/** The first URL the report named. */
	url: string;
	/** What the report named: the site itself, or its host, the address it runs on, a server it sends to. */
	target: string;
	/** The site the case reported. */
	site: string;
	/**
	 * The operator found the site to be the legitimate brand's. Otherwise the
	 * report was only wrong about what the site does (a page posing as a brand
	 * that collects nothing), and the notice vouches for no one.
	 */
	legitimate: boolean;
	/** The operator's reason: who the site belongs to and how that was established. */
	reason: string;
	/** The report's case tag (`abuseCaseTag`). */
	tag: string;
	caseUrl?: string;
};

/**
 * What the report was wrong about: the site belongs to the legitimate brand
 * (when the operator found it so), and a target other than the site itself
 * (its address, a server it uses, a link that leads to it, a service it uses)
 * is named as part of that site; another host of the site's own domain is
 * the site, never as the brand's own. The operator's reason says the rest.
 */
function wrongAbout(facts: Pick<RetractionFacts, "target" | "site" | "legitimate">): string {
	if (isSameOwnedSite(facts.target, facts.site)) return facts.legitimate ? `${facts.site} belongs to the legitimate brand. ` : "";
	return `${facts.target} was reported as part of ${facts.site}${facts.legitimate ? ", which belongs to the legitimate brand" : ""}. `;
}

/**
 * The message that withdraws a report a provider received: short and polite,
 * it says the report was a false positive, why (the operator's reason), and
 * asks the provider to take no action and to reinstate anything it already
 * suspended. `greeting` is the route's (`routeGreeting`); `reference` is the
 * provider's receipt.
 */
export function retractionNotice(params: { greeting: string; reference?: string; facts: RetractionFacts }): string {
	const { facts } = params;
	return [
		params.greeting,
		"",
		`Please disregard our earlier report about ${facts.url} (case ${facts.tag}${params.reference ? `, your reference ${params.reference}` : ""}): it was a false positive. ${wrongAbout(facts)}${facts.reason}`,
		"",
		`Please take no action on that report. If you have already suspended, blocked or flagged ${facts.target}, please reinstate it. We apologise for the trouble.`,
		"",
		...(facts.caseUrl ? [`Case: ${facts.caseUrl}`] : []),
		`[${facts.tag}]`,
		"",
		...SIGNATURE,
	].join("\n");
}

/** The subject of a retraction on a provider's own channel, which names the report by its receipt. */
export function retractionSubject(facts: Pick<RetractionFacts, "target" | "tag">, receipt: string): string {
	return `[${receipt}] [${facts.tag}] Retraction: false positive report for ${facts.target}, please take no action`;
}
