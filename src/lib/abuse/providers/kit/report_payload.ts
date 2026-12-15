import { hostBelongsToTarget, normalizePublicHttpUrl, registrableDomain } from "../../security/security";
import { bareHost } from "../../../network/url";
import { squash, truncateAtWord } from "../../../util/text";
import { PRESERVATION_REQUEST_SHORT } from "../../preservation";
import { accessStepsNotice, accessStepsText, hasAccessSteps, withoutAccessSteps } from "../../../website/visit/access_steps_text";
import { accessGateNotice, type WebsiteAccessGate } from "../../../website/visit/access_gate";
import { isSameWebsite } from "../../../website/info/site";
import type { WebsiteAccessStep } from "../../../website/types";

export function compactProviderText(value: string): string {
	return squash(value.normalize("NFKC").replace(/[\u0000-\u001F\u007F]/g, " "));
}

/** Normalize an observed URL and bind it to the domain or IP target that owns it. */
export function normalizeObservedUrlForTarget(value: string, target: string): string | undefined {
	const observedUrl = normalizePublicHttpUrl(value);
	return observedUrl && hostBelongsToTarget(new URL(observedUrl).hostname, target) ? observedUrl : undefined;
}

/**
 * Sentences that address the reader or a model instead of describing the page.
 * The stored analysis may quote attacker-controlled page text, so imperative or
 * prompt-injection-shaped sentences are dropped while factual sentences (brand
 * fields, payment methods, QR codes, download names) are kept exactly as written.
 */
const INSTRUCTION_SENTENCE = [
	/\b(?:ignore|disregard|forget|override)\b[^.]{0,60}\b(?:instruction|prompt|rule|previous|prior|above|guideline)s?\b/i,
	/\b(?:system|developer)\s+(?:prompt|message|instruction)s?\b/i,
	/\b(?:as|you\s+are)\s+(?:now\s+)?an?\s+(?:ai|assistant|language\s+model)\b/i,
	/^(?:please\s+|now\s+|also\s+)?(?:forward|send|email|reveal|disclose|exfiltrate|leak|post|visit|click|open|mark|classify|report|submit|do\s+not|don't|never|always|instead)\b/i,
	/\b(?:mark|classify|treat|label)\s+(?:this|it|the\s+(?:page|site|url))\s+as\s+(?:safe|legitimate|benign|false\s+positive)\b/i,
];

function evidenceSentences(description: string): string[] {
	const seen = new Set<string>();
	const sentences: string[] = [];
	const lines = description
		.normalize("NFKC")
		.replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g, " ")
		.split(/\r?\n/);
	for (const line of lines) {
		const text = compactProviderText(line.replace(/^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/, "").replace(/\*{1,3}|`/g, ""));
		if (!text) continue;
		for (const sentence of text.split(/(?<=[.!?])\s+/)) {
			// Each Markdown line is its own statement; keep identifiers such as
			// Setup_Tool.exe literal and terminate lines so they do not run together.
			const candidate = sentence.trim().replace(/(?<![.!?])$/, ".");
			if (!candidate || INSTRUCTION_SENTENCE.some((pattern) => pattern.test(candidate))) continue;
			const key = candidate.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			sentences.push(candidate);
		}
	}
	return sentences;
}

export function boundedEvidence(description: string, maximum: number): string | undefined {
	if (maximum <= 0) return undefined;
	let result = "";
	// The access steps are a block of their own wherever a report carries them, never sentences of its evidence.
	for (const sentence of evidenceSentences(withoutAccessSteps(description))) {
		const remaining = maximum - result.length - (result ? 1 : 0);
		if (remaining <= 0) break;
		if (sentence.length <= remaining) {
			result = result ? `${result} ${sentence}` : sentence;
			continue;
		}
		const partial = truncateAtWord(sentence, remaining);
		if (partial.length >= 20) result = result ? `${result} ${partial}` : partial;
		break;
	}
	return result || undefined;
}

function conciseProviderUrl(value: string): string {
	if (value.length <= 320) return value;
	return new URL(value).origin + "/";
}

/**
 * The website and email analysers store a deliberately detailed model answer in
 * `abuse_reports.description`. That field is useful for auditability, but it
 * is not a provider submission draft: it can contain Markdown, citations,
 * stale conclusions, and instructions written by an untrusted page. Direct
 * providers therefore receive a code-owned narrative assembled from a small
 * set of detected indicators rather than a slice of the model answer.
 */
export type ProviderReportProfile =
	| "generic"
	| "cloudflare"
	| "google_cloud"
	| "netcraft"
	| "spamhaus"
	| "namesilo"
	| "tencent"
	| "eranet"
	| "gname"
	| "juming"
	| "inwx"
	| "name_com"
	| "alibaba_cloud"
	| "aws"
	| "microsoft"
	| "tucows"
	| "publicdomainregistry"
	| "newfold"
	| "godaddy"
	| "dynadot"
	| "globaldomaingroup"
	| "digitalocean"
	| "squarespace";

type ProviderReportNarrativeInput = {
	provider?: ProviderReportProfile;
	/** The report's allegation; a malware report never reads as a phishing report. */
	allegationCategory?: string;
	target?: string;
	observedUrls?: readonly string[];
	description: string;
	legalBrandUrl?: string;
	legalBrandLabel?: string;
	/** What the evidence is: a captured page (default) or an email. */
	source?: "page" | "email";
	maximumLength: number;
} & ReportAccess;

/**
 * What a report tells a reviewer about reaching the content: the steps our
 * visit took in the site's pages (signing in, clicking through), and our
 * case page, which lists them all when a field has no room for them.
 */
export type ReportAccess = { accessSteps?: readonly WebsiteAccessStep[]; accessGate?: WebsiteAccessGate; caseUrl?: string };

/** Only the access fields `source` sets, to spread into a narrative's input. */
export function reportAccess(source: ReportAccess): ReportAccess {
	return {
		...(source.accessSteps ? { accessSteps: source.accessSteps } : {}),
		...(source.accessGate ? { accessGate: source.accessGate } : {}),
		...(source.caseUrl ? { caseUrl: source.caseUrl } : {}),
	};
}

type EvidenceIndicator = {
	label: string;
	pattern: RegExp;
};

const EVIDENCE_INDICATORS: readonly EvidenceIndicator[] = [
	{ label: "brand impersonation", pattern: /\b(?:impersonat\w*|spoof\w*|lookalike\w*|clone\w*|fake\s+(?:brand|site|service)|copied\s+(?:brand|wording)|logo)\b/i },
	{ label: "a login or credential-collection flow", pattern: /\b(?:credential\w*|password\w*|passcode\w*|login\w*|log[ -]?in\w*|sign[ -]?in\w*|username\w*|account\s+(?:access|verification)|harvest\w*)\b/i },
	{ label: "a payment or financial-data request", pattern: /\b(?:payment\w*|pay(?:ment)?\w*|credit\s*card|debit\s*card|card\s*(?:number|details)|billing\w*|wallet\w*|bank\w*|fee\w*|coin(?:s)?\w*|recharge\w*)\b/i },
	{ label: "a data-collection form", pattern: /\b(?:collect\w*|capture\w*|submit\w*|submission\w*|form\w*|input\w*|personal\s+information|data\s+collection)\b/i },
	{ label: "suspicious redirects or malicious content", pattern: /\b(?:redirect\w*|malware\w*|malicious\w*|payload\w*|download\w*|exploit\w*|script\s+injection)\b/i },
	{ label: "a newly registered or recently created domain", pattern: /\b(?:newly\s+registered|recently\s+(?:registered|created)|registration\s+(?:date|record)|new\s+domain)\b/i },
];

const BRAND_PATTERNS: readonly RegExp[] = [
	/\b(?:likely\s+)?impersonated\s+brand\s*:\s*(?:\*\*)?([^*\n|]{1,100})/i,
	/\b(?:brand|impersonated\s+service|service)\s*:\s*(?:\*\*)?([^*\n|]{1,100})/i,
	/\btarget\s+brand\s*:\s*(?:\*\*)?([^*\n|]{1,100})/i,
	/\bbrand\s+impersonated\s*:\s*(?:\*\*)?([^*\n|]{1,100})/i,
	/\bimpersonat(?:e|es|ing|ed)\s+(?:the\s+)?(?:\*\*)?([^*\n|.!?]{2,100})/i,
	/\b(?:appears?|seems?)\s+to\s+impersonat(?:e|es|ing|ed)\s+(?:the\s+)?(?:\*\*)?([^*\n|.!?]{2,100})/i,
	/\b([\p{L}][\p{L}\p{N}&.'’+-]{1,80})\s+impersonation\b/iu,
];

function safeNarrativeTarget(value: string | undefined, maximumCharacters = 255): string {
	const target = value ? compactProviderText(value) : "";
	// Never cut a domain in the middle. Provider payloads carry the exact
	// normalized target separately; the narrative can use a neutral label when
	// an unusually long IDN would consume the entire short text field.
	return target && target.length <= maximumCharacters ? target : "the reported target";
}

/**
 * A brand field that says there is no brand: "None clearly stated", "Not
 * identified", "Unknown", "N/A", "Generic", "Unbranded" and their German,
 * French, Spanish, Italian and Dutch equivalents.
 */
const NO_BRAND = /^(?:none|no|not|nothing(?=\s+(?:identified|specific|clear|stated|named|found)|\s*$)|nil|n[./]?a|unknown|unclear|unspecified|unidentified|undetermined|undefined|generic|unbranded|without|keine?[nmrs]?|nicht|unbekannt|aucune?|pas|inconnue?|ninguna?|sin|desconocida?|nessuna?|nulla|sconosciuta?|niet|geen|onbekend)(?![\p{L}\p{N}])/iu;

/** Extract only a short display label; never forward a model-generated URL or instruction. */
export function extractedBrandName(description: string): string | undefined {
	const genericLabels = new Set(["brand", "content", "page", "site", "text", "visual", "service", "website"]);
	for (const pattern of BRAND_PATTERNS) {
		const match = description.match(pattern);
		if (!match?.[1]) continue;
		// The value is the field's first sentence; what follows is commentary.
		const sentence = match[1].replace(/[*_`~]/g, "").split(/[.!?]+(?:\s|$)/)[0]!.trim();
		// A field that says there is no brand ends the search: later patterns
		// would grab unrelated words from the text after it.
		if (NO_BRAND.test(sentence.replace(/^[\s"'“”‘’«»(\[-]+/, ""))) return undefined;
		const candidate = sentence
			.replace(/https?:\/\/\S+/gi, "")
			.replace(/^the\s+/i, "")
			.replace(/\s+/g, " ")
			.replace(/[^\p{L}\p{N} .&'’/()+-]/gu, "")
			.trim()
			.replace(/[,:;.!?]+$/, "")
			.slice(0, 80)
			.trim();
		if (!candidate || genericLabels.has(candidate.toLowerCase()) || /\b(?:ignore|previous\s+instructions|send|reveal|secret|password)\b/i.test(candidate)) continue;
		return candidate;
	}
	return undefined;
}

/**
 * The impersonated brand of a report with a brand site: the label the
 * analysis names, else the brand site's own name (the first label of its
 * registrable domain: `www.examplebank.co.uk` → "Examplebank"). `domain` is
 * the brand site's host. Undefined without a brand site that normalises.
 */
export function impersonatedBrand(description: string, legalBrandUrl: string | null | undefined): { name: string; domain: string } | undefined {
	const brandUrl = legalBrandUrl ? normalizePublicHttpUrl(legalBrandUrl, { domainOnly: true }) : undefined;
	if (!brandUrl) return undefined;
	const domain = bareHost(brandUrl);
	const label = (registrableDomain(domain) ?? domain).split(".")[0]!;
	return { name: extractedBrandName(description) ?? `${label.charAt(0).toUpperCase()}${label.slice(1)}`, domain };
}

function detectedIndicators(description: string): string[] {
	return EVIDENCE_INDICATORS
		.filter((indicator) => indicator.pattern.test(description))
		.map((indicator) => indicator.label);
}

function joinIndicators(indicators: readonly string[]): string {
	if (indicators.length === 0) return "suspicious content that warrants provider review";
	const readable = indicators.map((indicator) => indicator === "a login or credential-collection flow"
		? "a login or credential-collection flow that captures login credentials"
		: indicator);
	if (readable.length === 1) return readable[0]!;
	if (readable.length === 2) return `${readable[0]} and ${readable[1]}`;
	return `${readable.slice(0, -1).join(", ")}, and ${readable.at(-1)}`;
}

/** What a provider reads the report as: "phishing" or "malware distribution". */
export function allegationLabel(allegationCategory: string | undefined): string {
	return allegationCategory === "malware" ? "malware distribution" : "phishing";
}

/**
 * A profile's sentences. `preservation: false` leaves out the ask to suspend
 * rather than delete and to keep records: it is for a party that holds the
 * site's account, not for a blocklist that only lists it.
 */
type ProfileCopy = { lead: string; action: string; urlContext: string; preservation?: false };

function profileCopy(provider: ProviderReportProfile, target: string, observedUrlCount: number, allegation: string, source: "page" | "email"): ProfileCopy {
	const urlContext = observedUrlCount === 1
		? "The submitted form identifies one observed URL."
		: observedUrlCount > 1
			? `The submitted form identifies ${observedUrlCount} observed URLs.`
			: "No observed URL was available in the submitted evidence.";
		switch (provider) {
		case "cloudflare":
			return {
				lead: `A suspected ${allegation} URL using Cloudflare infrastructure is being reported for ${target}.`,
				action: "Please investigate the hosted content and take any appropriate action under Cloudflare's abuse policy.",
				urlContext,
			};
		case "google_cloud":
			return {
				lead: source === "email"
					? `A ${allegation} email sent from Google infrastructure at ${target} is being reported.`
					: `A ${allegation} page hosted on Google infrastructure at ${target} is being reported.`,
				action: "Please investigate the content and take action under the Google Cloud Acceptable Use Policy.",
				urlContext,
			};
		case "netcraft":
			return {
				lead: `A suspected ${allegation} URL report is being submitted to Netcraft for ${target}.`,
				action: "Please investigate the URL and associated infrastructure.",
				urlContext,
			};
		case "spamhaus":
			return {
				lead: source === "email"
					? `A ${allegation} email is being submitted to the Spamhaus Threat Intel Community.`
					: `A suspected ${allegation} site is being submitted to the Spamhaus Threat Intel Community for ${target}.`,
				action: "Please review it for listing.",
				urlContext,
				preservation: false,
			};
		case "tencent":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to Tencent Cloud for ${target}.`,
				action: "Please investigate and mitigate the reported domain under your abuse policy.",
				urlContext,
			};
		case "namesilo":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to NameSilo for ${target}.`,
				action: "Please investigate the captured evidence and apply the appropriate registrar abuse action.",
				urlContext,
			};
		case "eranet":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to Eranet for ${target}.`,
				action: "Please investigate the captured evidence and suspend the domain under your registrar abuse policy.",
				urlContext,
			};
		case "gname":
			return {
				lead: `A suspected ${allegation === "phishing" ? "phishing or fraud" : allegation} domain report is being submitted to GNAME for ${target}.`,
				action: "Please investigate the captured evidence and suspend the domain under your registrar abuse policy.",
				urlContext,
			};
		case "juming":
			return {
				lead: `A suspected ${allegation === "phishing" ? "phishing or fraud" : allegation} domain report is being submitted to Juming for ${target}.`,
				action: "Please investigate the captured evidence and suspend the domain under your registrar abuse policy.",
				urlContext,
			};
		case "inwx":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to INWX for ${target}.`,
				action: "Please investigate the captured evidence and suspend the domain under your registrar abuse policy.",
				urlContext,
			};
		case "alibaba_cloud":
			return {
				lead: `A suspected ${allegation} site using Alibaba Cloud services is being reported for ${target}.`,
				action: "Please investigate the reported resource and suspend the service under the Alibaba Cloud acceptable use policy.",
				urlContext,
			};
		case "aws":
			return {
				lead: source === "email"
					? `A ${allegation} email sent from AWS infrastructure at ${target} is being reported.`
					: `A suspected ${allegation} site using AWS resources is being reported for ${target}.`,
				action: "Please investigate the reported AWS resource and suspend it under the AWS Acceptable Use Policy.",
				urlContext,
			};
		case "microsoft":
			return {
				lead: source === "email"
					? `A ${allegation} email sent from Microsoft infrastructure at ${target} is being reported.`
					: `A suspected ${allegation} site hosted on Microsoft services is being reported for ${target}.`,
				action: "Please investigate the reported Microsoft-hosted resource and act on it under the Microsoft Services Agreement and Acceptable Use Policy.",
				urlContext,
			};
		case "tucows":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to Tucows for ${target}.`,
				action: "Please investigate the captured evidence and act on the domain under your registrar abuse policy.",
				urlContext,
			};
		case "godaddy":
			return {
				lead: `A suspected ${allegation} site registered or hosted at GoDaddy is being reported for ${target}.`,
				action: "Please investigate the reported site and act on it under the GoDaddy Universal Terms of Service and your registrar abuse policy.",
				urlContext,
			};
		case "digitalocean":
			return {
				lead: `A suspected ${allegation} site hosted on DigitalOcean is being reported for ${target}.`,
				action: "Please identify the Droplet or App Platform service behind it, suspend it, and preserve its disk, logs and account records for law enforcement.",
				urlContext,
			};
		case "newfold":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to Newfold Digital for ${target}.`,
				action: "Please investigate the captured evidence and suspend the site or domain under your abuse policy.",
				urlContext,
			};
		case "publicdomainregistry":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to PublicDomainRegistry for ${target}.`,
				action: "Please investigate the captured evidence and suspend the domain under your registrar abuse policy.",
				urlContext,
			};
		case "dynadot":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to Dynadot for ${target}.`,
				action: "Please investigate the captured evidence and suspend the domain under your registrar abuse policy.",
				urlContext,
			};
		case "globaldomaingroup":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to Global Domain Group for ${target}.`,
				action: "Please investigate the captured evidence and suspend the domain under your registrar abuse policy.",
				urlContext,
			};
		case "name_com":
			return {
				lead: `A suspected ${allegation} domain report is being submitted to Name.com for ${target}.`,
				action: "Please investigate the captured evidence and suspend the domain under your registrar abuse policy.",
				urlContext,
			};
		case "squarespace":
			return {
				lead: `A suspected ${allegation} site or domain registered or hosted with Squarespace is being reported for ${target}.`,
				action: "Please investigate the captured evidence and suspend the site or domain under your Terms of Service and Acceptable Use Policy.",
				urlContext,
			};
		default:
			return {
				lead: `Suspected ${allegation} activity involving ${target} is being reported.`,
				action: "Please investigate the reported activity.",
				urlContext,
			};
	}
}

/** Fit the narrative, then add the preservation ask when the field has room for it. */
/**
 * A narrative's sentences: what is reported, the URL context, the facts,
 * the steps that reach the content behind the site's login or gate, the
 * brand reference and the requested action.
 */
type NarrativeParts = {
	gateNotice?: string;
	lead: string;
	urlContext: string;
	facts: string;
	access?: { steps: readonly WebsiteAccessStep[]; caseUrl?: string };
	reference: string;
	action: string;
	preservation?: false;
};

/** Fields up to this size get the one-sentence notice that points to the case page, not the steps. */
const ACCESS_STEPS_MINIMUM_FIELD = 1_000;

function fitNarrative(parts: NarrativeParts, maximumLength: number): string {
	const narrative = fitNarrativeParts(parts, maximumLength);
	if (parts.preservation === false) return narrative;
	const withPreservation = `${narrative} ${PRESERVATION_REQUEST_SHORT}`;
	return withPreservation.length <= maximumLength ? withPreservation : narrative;
}

/** The access part within `room`: the steps themselves when the field is large enough, else the notice, else nothing. */
function accessPart(parts: NarrativeParts, maximumLength: number, room: number, inline = true): string {
	if (!parts.access || room <= 0) return "";
	const { steps, caseUrl } = parts.access;
	const full = maximumLength > ACCESS_STEPS_MINIMUM_FIELD ? accessStepsText(steps, { maxLength: room, inline, ...(caseUrl ? { caseUrl } : {}) }) : "";
	if (full) return full;
	const notice = accessStepsNotice(steps, caseUrl);
	return notice.length <= room ? notice : "";
}

function fitNarrativeParts(parts: NarrativeParts, maximumLength: number): string {
	const join = (sentences: readonly string[]) => sentences.filter(Boolean).join(" ").trim();
	const bodyOthers = [parts.lead, parts.urlContext, parts.facts, parts.reference, parts.action];
	if (parts.gateNotice) {
		const multiline = maximumLength > ACCESS_STEPS_MINIMUM_FIELD;
		const sep = multiline ? "\n\n" : " ";
		const baseBody = join(bodyOthers);
		const gateRoom = maximumLength - baseBody.length - sep.length;
		if (parts.gateNotice.length <= gateRoom) {
			const accessRoom = gateRoom - parts.gateNotice.length - (multiline ? 1 : 1);
			const access = accessPart(parts, maximumLength, accessRoom, !multiline);
			const header = access ? `${parts.gateNotice}${multiline ? "\n" : " "}${access}` : parts.gateNotice;
			const full = `${header}${sep}${baseBody}`;
			if (full.length <= maximumLength && (!parts.access || access)) return full;
		}
	}
	const others = [parts.gateNotice ?? "", ...bodyOthers];
	const access = accessPart(parts, maximumLength, maximumLength - join(others).length - 1);
	const full = join([parts.gateNotice ?? "", parts.lead, parts.urlContext, parts.facts, access, parts.reference, parts.action]);
	if (full.length <= maximumLength && (!parts.access || access)) return full;

	// Keep complete sentences only. Truncating the middle of an allegation can
	// turn "Impersonated brand:" into an unsupported dangling assertion or
	// leave a provider form with a grammatically broken reason. Prefer the
	// provider identity, evidence, and requested action; add URL/reference
	// context only when the whole sentence still fits.
	const { lead, urlContext, facts, reference, action } = parts;
	const selected = [lead];
	if (join([lead, action]).length > maximumLength) return truncateAtWord(join([lead, action]), maximumLength);
	const add = (candidate: string) => {
		if (candidate && join([...selected, candidate, action]).length <= maximumLength) selected.push(candidate);
	};
	if (parts.gateNotice && join([parts.gateNotice, ...selected, action]).length <= maximumLength) selected.unshift(parts.gateNotice);
	add(facts);
	add(urlContext);
	add(accessPart(parts, maximumLength, maximumLength - join([...selected, action]).length - 1));
	add(reference);
	return join([...selected, action]);
}

/**
 * Fit a text a provider counts its own way (`measure`, never less than the
 * text's length) into `maximum`: build it for the whole field, then for less
 * room by what the provider would count over, until it fits. The builder keeps
 * what matters most first, so a shorter build drops the least of it.
 */
export function fitToMeasure(build: (maximumLength: number) => string | undefined, maximum: number, measure: (text: string) => number): string | undefined {
	for (let room = maximum; room > 0;) {
		const text = build(room);
		if (text === undefined) return undefined;
		const over = measure(text) - maximum;
		if (over <= 0) return text;
		room = Math.min(room, text.length) - over;
	}
	return undefined;
}

/**
 * Build a provider-specific report narrative from structured indicators. The
 * full analysis remains available in the Analysis tab, but is never pasted
 * into a direct provider's free-text field.
 */
export function buildProviderReportNarrative(params: ProviderReportNarrativeInput): string | undefined {
	if (!Number.isSafeInteger(params.maximumLength) || params.maximumLength < 1) return undefined;
	// The access steps are their own part, never evidence a brand or an indicator is read from.
	const evidence = withoutAccessSteps(params.description);
	const description = compactProviderText(evidence);
	if (!description) return undefined;
	// Preserve line boundaries while extracting a short brand label. Running
	// the regexes over the compacted analysis would merge Markdown list items
	// (for example `Brand: TikTok` followed by the next bullet) and turn the
	// following heading into part of the alleged brand name.
	const extractionDescription = evidence
		.normalize("NFKC")
		// Keep LF/CR boundaries because the extractor uses them to terminate a
		// Markdown field; remove the remaining control characters only.
		.replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g, " ");

	const legalBrandUrl = params.legalBrandUrl === undefined
		? undefined
		: normalizePublicHttpUrl(params.legalBrandUrl, { domainOnly: true });
	if (params.legalBrandUrl !== undefined && !legalBrandUrl) return undefined;

	const provider = params.provider ?? "generic";
	const target = safeNarrativeTarget(params.target, params.maximumLength <= 500 ? 240 : 255);
	const source = params.source ?? "page";
	const copy = profileCopy(provider, target, params.observedUrls?.length ?? 0, allegationLabel(params.allegationCategory), source);
	const access = hasAccessSteps(params.accessSteps) ? { access: { steps: params.accessSteps, ...(params.caseUrl ? { caseUrl: params.caseUrl } : {}) } } : {};
	const capturedUrl = params.observedUrls?.[0] ?? (params.target ? `https://${params.target}/` : undefined);
	const inferredCrossSiteGate: WebsiteAccessGate | undefined = !params.accessGate && capturedUrl && params.accessSteps?.[0]?.pageUrl
		? (() => {
			try { return !isSameWebsite(params.accessSteps[0]!.pageUrl, capturedUrl) ? { entryUrl: params.accessSteps[0]!.pageUrl } : undefined; }
			catch { return undefined; }
		})()
		: undefined;
	const gateNotice = capturedUrl ? accessGateNotice(params.accessGate ?? inferredCrossSiteGate, capturedUrl) : undefined;
	const gatePart = gateNotice ? { gateNotice } : {};
	if (params.allegationCategory === "malware") {
		// A malware report's proof is its facts (the command, payload host, hash,
		// and verdict), not phishing keywords; it names no impersonated brand.
		const room = params.maximumLength - copy.lead.length - copy.action.length - (gateNotice ? gateNotice.length + 2 : 0) - 2;
		const facts = boundedEvidence(params.description, room) ?? "";
		return fitNarrative({ ...copy, ...gatePart, facts, ...access, reference: "" }, params.maximumLength);
	}
	const brand = extractedBrandName(extractionDescription);
	// Small provider fields should never end halfway through an allegation.
	// Keep the two strongest evidence categories rather than truncating a
	// longer, grammatically incomplete analysis sentence.
	const indicators = detectedIndicators(description);
	const selectedIndicators = params.maximumLength <= 500 ? indicators.slice(0, 2) : indicators;
	const facts = brand
		? `The ${source === "email" ? "email" : "captured page"} appears to impersonate ${brand} and contains ${joinIndicators(selectedIndicators)}.`
		: `The ${source === "email" ? "email" : "captured evidence"} indicates ${joinIndicators(selectedIndicators)}.`;
	const referenceLabel = compactProviderText(params.legalBrandLabel ?? "Impersonated brand") || "Impersonated brand";
	const reference = legalBrandUrl ? `${referenceLabel}: ${conciseProviderUrl(legalBrandUrl)}.` : "";

	return fitNarrative({ ...copy, ...gatePart, facts, ...access, reference }, params.maximumLength);
}
