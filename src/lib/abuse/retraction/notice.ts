import { SIGNATURE } from "../host_move/notice";
import { recipientGreeting } from "../mail/shared";

export type RetractionFacts = {
	/** The first URL the report named. */
	url: string;
	/** What the report named: the site itself, or its host, the address it runs on, a server it sends to. */
	target: string;
	/** The site the case reported, which the operator found to be the legitimate brand's. */
	site: string;
	/** The operator's reason: who the site belongs to and how that was established. */
	reason: string;
	/** The report's case tag (`abuseCaseTag`). */
	tag: string;
	caseUrl?: string;
};

/**
 * What the report was wrong about: the site belongs to the legitimate brand,
 * and a target other than the site itself (its address, a server it uses) is
 * named as what serves or hosts that site, never as the brand's own.
 */
function wrongAbout(facts: Pick<RetractionFacts, "target" | "site">): string {
	return facts.target === facts.site
		? `${facts.site} belongs to the legitimate brand.`
		: `${facts.target} was reported as part of ${facts.site}, which it hosts or serves; ${facts.site} belongs to the legitimate brand.`;
}

/**
 * The message that withdraws a report a provider received: short and polite,
 * it says the report was a false positive, why (the operator's reason), and
 * asks the provider to take no action and to reinstate anything it already
 * suspended. `addressee` greets a provider by its trust team's name, else
 * `organisation` its abuse team; `reference` is the provider's receipt.
 */
export function retractionNotice(params: { organisation: string; addressee?: string; reference?: string; facts: RetractionFacts }): string {
	const { facts } = params;
	return [
		params.addressee ? `Hello ${params.addressee} Trust & Safety,` : recipientGreeting(params.organisation),
		"",
		`Please disregard our earlier report about ${facts.url} (case ${facts.tag}${params.reference ? `, your reference ${params.reference}` : ""}): it was a false positive. ${wrongAbout(facts)} ${facts.reason}`,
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
