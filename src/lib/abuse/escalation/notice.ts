import type { ContentMatch, ContentVerification } from "../../liveness/content";
import type { SiteHosting } from "../../liveness/hosting";
import { serviceIdentity } from "../../network/service_identity";
import { SIGNATURE, utc } from "../host_move/notice";
import { brandRecipient, type Recipient } from "./recipients";

/** Operational context for a redirector or doorway report: prior destination takedown and rotated hosts. */
export type RedirectorEscalationContext = {
	role: "redirector" | "doorway";
	destinationUrl?: string;
	destinationTakenDown?: { state: string; checkedAt: string };
	rotatedDestinations?: Array<{ host: string; caseUrl?: string }>;
};

/** What the escalation texts say about the reported site and our report of it. */
export type EscalationFacts = {
	domain: string;
	url: string;
	allegation: string;
	/** When the first report of the site reached a provider. */
	reportedAt: Date;
	verification: ContentVerification;
	caseUrl?: string;
	/** The site's hosting address and network, when known: "85.137.52.128 (AS43641 Sollutium-NL)". */
	hosting?: string;
	brand?: string;
	redirector?: RedirectorEscalationContext;
};

/** The facts before the check right before sending: what a planned message says. */
export type PlannedFacts = Omit<EscalationFacts, "verification"> & { verification?: ContentVerification };

/** The site's hosting address and network as a check found it, unless a CDN fronts it, with the network's AS when no CDN does. */
export function hostingOf(hosting: SiteHosting | null | undefined): { text: string; asn?: number } | undefined {
	const address = hosting?.addresses.find((candidate) => !candidate.cdn) ?? hosting?.addresses[0];
	if (!address) return undefined;
	const network = address.asn !== undefined ? ` (AS${address.asn}${address.holder ? ` ${address.holder}` : ""})` : "";
	return { text: `${address.ip}${network}${address.cdn ? `, behind ${address.cdn}` : ""}`, ...(address.asn !== undefined && !address.cdn ? { asn: address.asn } : {}) };
}

/** What every escalation text says about the site and our report of it, before the check that confirms it is still served. */
export function plannedFacts(params: {
	domain: string;
	url: string;
	allegation: string;
	reportedAt: Date;
	caseUrl?: string;
	hosting?: SiteHosting | null;
	brandUrl?: string | null;
	redirector?: RedirectorEscalationContext;
}): PlannedFacts {
	const hosting = hostingOf(params.hosting);
	const brand = brandRecipient(params.brandUrl);
	return {
		domain: params.domain,
		url: params.url,
		allegation: params.allegation,
		reportedAt: params.reportedAt,
		...(params.caseUrl ? { caseUrl: params.caseUrl } : {}),
		...(hosting ? { hosting: hosting.text } : {}),
		...(brand ? { brand: brand.name } : {}),
		...(params.redirector ? { redirector: params.redirector } : {}),
	};
}

/** The provider an oversight body is told did not act; `answer` when it answered that it would not. */
export type UnactedProvider = { role: string; name: string; email?: string; reportedAt: Date; reference?: string; answer?: "declined" | "no_threat" };

/** One match, as a sentence a reader can check with the hash. */
function matchLine(match: ContentMatch): string {
	switch (match.kind) {
		case "page_body":
			return `- ${match.url} serves the same page we captured when we reported it, byte for byte apart from its own address (SHA-256 ${match.sha256}).`;
		case "page_structure":
			return `- ${match.url} serves a page built from the same template as the one we captured when we reported it (structure SHA-256 ${match.sha256}).`;
		case "kit_file":
			return `- ${match.url} is the kit's own script, byte for byte as we captured it when we reported it (SHA-256 ${match.sha256}).`;
		case "payload":
			return `- ${match.url} hands out the same file we downloaded when we reported it (SHA-256 ${match.sha256}).`;
	}
}

/** "phishing page", "malware distribution site", or redirector/doorway equivalent. */
function siteKind(allegation: string, role?: RedirectorEscalationContext["role"]): string {
	if (role === "doorway") return allegation === "malware" ? "malware distribution doorway" : allegation === "phishing" ? "phishing doorway" : "reported doorway";
	if (role === "redirector") return allegation === "malware" ? "malware distribution redirector" : allegation === "phishing" ? "phishing redirector" : "reported redirector";
	return allegation === "malware" ? "malware distribution site" : allegation === "phishing" ? "phishing page" : "reported site";
}

function redirectorContextLines(redirector: RedirectorEscalationContext | undefined): string[] {
	if (!redirector) return [];
	const lines: string[] = [];
	if (redirector.destinationUrl && redirector.destinationTakenDown) {
		lines.push(`Confirmed destination ${redirector.destinationUrl} was already mitigated (${redirector.destinationTakenDown.state}, checked ${utc(redirector.destinationTakenDown.checkedAt)}), while this ${redirector.role} stays live.`);
	} else if (redirector.destinationUrl) {
		lines.push(`Confirmed destination reached through this ${redirector.role}: ${redirector.destinationUrl}`);
	}
	if (redirector.rotatedDestinations?.length) {
		const formatted = redirector.rotatedDestinations.map((entry) => (entry.caseUrl ? `${entry.host} (${entry.caseUrl})` : entry.host)).join(", ");
		lines.push(`Active rotation observed: this ${redirector.role} now forwards visitors to replacement host(s): ${formatted}.`);
	}
	return lines;
}

/** What our check found, in lines a reader can repeat; before it ran, where they will be. */
function verificationLines(verification: ContentVerification | undefined): string[] {
	if (!verification) return ["[Our check of the site right before sending: what it still serves, with the SHA-256 of the page or files as we captured them when we reported it.]"];
	const how = verification.tier === "fetch" ? "a plain request" : verification.tier === "browser" ? "a browser like the visitors'" : "a browser like the visitors' and our page analysis";
	const head = `Checked ${utc(verification.checkedAt)} with ${how}:`;
	if (verification.verdict === "served") {
		return [head, ...verification.matches.map(matchLine)];
	}
	if (verification.verdict === "changed_malicious") return [head, `- ${verification.url} has changed since our report and is still a ${verification.finding} page.`];
	return [head, `- ${verification.url}: ${verification.detail ?? verification.state}`];
}

function caseLines(facts: PlannedFacts): string[] {
	return [
		`Reported URL: ${facts.url}`,
		...(facts.hosting ? [`Hosting: ${facts.hosting}`] : []),
		...(facts.brand ? [`Impersonated brand: ${facts.brand}`] : []),
		...redirectorContextLines(facts.redirector),
		...(facts.caseUrl ? [`Case with screenshots, captures and timestamps: ${facts.caseUrl}`] : []),
	];
}

/**
 * To a provider that has not acted on our report: the same ticket, with
 * proof the site still serves it, under the route's `greeting` (`routeGreeting`).
 */
export function followUpNotice(params: { greeting: string; facts: PlannedFacts; reference?: string }): string {
	const { facts } = params;
	return [
		params.greeting,
		"",
		`On ${utc(facts.reportedAt.toISOString())} we reported the ${siteKind(facts.allegation, facts.redirector?.role)} at ${facts.url}${params.reference ? ` (your reference ${params.reference})` : ""}. We have not seen any action on it, and it is still online and still serving what we reported.`,
		"",
		...verificationLines(facts.verification),
		"",
		...caseLines(facts),
		"",
		"Please take it down, or tell us what you need from us to act on it.",
		"",
		...SIGNATURE,
	].join("\n");
}

const ANSWER: Record<NonNullable<UnactedProvider["answer"]>, string> = {
	declined: "it declined to act",
	no_threat: "it answered that it found no threat",
};

function unactedLines(providers: readonly UnactedProvider[]): string[] {
	return providers.map((provider) => `- ${provider.name} (${provider.role}${provider.email ? `, ${provider.email}` : ""}): reported ${utc(provider.reportedAt.toISOString())}${provider.reference ? `, reference ${provider.reference}` : ""}; ${provider.answer ? ANSWER[provider.answer] : "we have received no confirmation of action"}.`);
}

export type Draft = { subject: string; body: string };

/** To a national CERT of the country the site is hosted in: the providers there do not act. */
export function certDraft(params: { cert: Recipient; country: string; facts: EscalationFacts; unacted: readonly UnactedProvider[] }): Draft {
	const { facts } = params;
	return {
		subject: `Unmitigated ${siteKind(facts.allegation, facts.redirector?.role)} on a network registered in ${params.country}: ${facts.domain}`,
		body: [
			`Hello ${params.cert.name},`,
			"",
			`We are ${serviceIdentity.name}, a service that reports phishing and malware sites to the providers who can take them down. The ${siteKind(facts.allegation, facts.redirector?.role)} below is served from a network registered in ${params.country}, and the providers we reported it to have not taken it down:`,
			"",
			...unactedLines(params.unacted),
			"",
			...verificationLines(facts.verification),
			"",
			...caseLines(facts),
			"",
			"We would be grateful if you could pass it to the responsible network or help get it mitigated.",
			"",
			...SIGNATURE,
		].join("\n"),
	};
}

/** To an EU host that has not acted: a notice under Article 16 DSA, which gives it actual knowledge. */
export function dsaNoticeDraft(params: { host: UnactedProvider; facts: EscalationFacts }): Draft {
	const { facts, host } = params;
	return {
		subject: `Notice under Article 16 Regulation (EU) 2022/2065: ${siteKind(facts.allegation, facts.redirector?.role)} at ${facts.url} (please confirm receipt)`,
		body: [
			`Hello ${host.name},`,
			"",
			"This is a notice under Article 16 of Regulation (EU) 2022/2065 (Digital Services Act) about content you host.",
			"",
			`1. Reasons (Art. 16(2)(a)): the URL below hosts a ${siteKind(facts.allegation, facts.redirector?.role)}${facts.brand ? ` impersonating ${facts.brand}` : ""} that deceives visitors into handing over their credentials or payment data, or into running malware. We consider this illegal content: fraud${facts.brand ? " and an infringement of the brand's trademark" : ""}. ${facts.caseUrl ? `The evidence (screenshots, captures, timestamps) is at ${facts.caseUrl}.` : ""}`.trim(),
			...redirectorContextLines(facts.redirector).map((line) => `   ${line}`),
			...verificationLines(facts.verification).map((line) => `   ${line}`),
			`2. Exact location (Art. 16(2)(b)): ${facts.url}${facts.hosting ? `, served from ${facts.hosting}` : ""}.`,
			`3. Notifier (Art. 16(2)(c)): ${serviceIdentity.name}, ${serviceIdentity.mailbox}.`,
			"4. Statement (Art. 16(2)(d)): we confirm our bona fide belief that the information and allegations in this notice are accurate and complete.",
			"",
			`We first reported this to you on ${utc(host.reportedAt.toISOString())}${host.reference ? ` (reference ${host.reference})` : ""}. We consider this notice sufficiently substantiated to give rise to actual knowledge of the illegal content under Article 16(3). Please confirm receipt (Art. 16(4)), disable access to it expeditiously, and tell us your decision (Art. 16(5)).`,
			"",
			...SIGNATURE,
		].join("\n"),
	};
}

/** To the brand the site impersonates: its own abuse team often gets it down faster. */
export function brandDraft(params: { brand: Recipient; facts: EscalationFacts; unacted: readonly UnactedProvider[] }): Draft {
	const { facts } = params;
	return {
		subject: `Phishing site impersonating ${params.brand.name} still online: ${facts.domain}`,
		body: [
			`Hello ${params.brand.name} anti-phishing team,`,
			"",
			`The ${siteKind(facts.allegation, facts.redirector?.role)} below impersonates ${params.brand.name}. We reported it to the providers responsible for it, and they have not taken it down:`,
			"",
			...unactedLines(params.unacted),
			"",
			...verificationLines(facts.verification),
			"",
			...caseLines({ ...facts, brand: undefined }),
			"",
			"We are passing it on in case your own takedown process can get it removed sooner.",
			"",
			...SIGNATURE,
		].join("\n"),
	};
}

/**
 * The text of an ICANN complaint against a gTLD registrar that has not acted
 * on our report (RAA §3.18.1-2). ICANN takes it through its web form only,
 * so the operator files it there.
 */
export function icannComplaintText(params: { registrar: UnactedProvider; facts: EscalationFacts }): string {
	const { facts, registrar } = params;
	return [
		`Domain: ${facts.domain}`,
		`Registrar: ${registrar.name}${registrar.email ? ` (abuse contact ${registrar.email})` : ""}`,
		"",
		`On ${utc(registrar.reportedAt.toISOString())} we reported ${facts.domain} to the registrar's abuse contact as a ${siteKind(facts.allegation, facts.redirector?.role)}${registrar.reference ? ` (reference ${registrar.reference})` : ""}. ${facts.allegation === "malware" ? "Malware distribution" : "Phishing"} is DNS Abuse under RAA §3.18.1 (SAC115). ${registrar.answer ? `The registrar answered that ${registrar.answer === "declined" ? "it would not act" : "it found no threat"}` : "We have received no confirmation that the registrar acted"}, and our own check finds the domain still serving it:`,
		...redirectorContextLines(facts.redirector),
		...verificationLines(facts.verification),
		"",
		"Under RAA §3.18.1 the registrar must take reasonable and prompt steps to investigate and respond appropriately, and under §3.18.2, with actionable evidence of DNS Abuse, promptly take appropriate mitigation action. We ask ICANN to look into whether that happened here.",
		...(facts.caseUrl ? ["", `Evidence (screenshots, captures, timestamps, our correspondence): ${facts.caseUrl}`] : []),
	].join("\n");
}
