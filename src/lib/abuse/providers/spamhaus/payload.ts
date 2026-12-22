import { isIP } from "node:net";
import { z } from "zod";

import { namesPerson } from "../../../network/public_url";
import { hostRegistration } from "../../../network/registered_domain";
import { hasPathTenants } from "../../../website/info/site";
import { isOnionHost, isOnionUrl, normalizeDomain, normalizePublicHost, normalizePublicHttpUrl } from "../../security/security";
import { field, payloadEnvelope, storedReader } from "../kit/stored";
import { composeFreeText, reportUrls, urlBlock } from "../kit/text";
import { normalizeObservedUrlForTarget } from "../kit/report_payload";
import { sha256Hex } from "../../../util/hash";
import { SPAMHAUS_PROVIDER, spamhausThreatType } from "./definition";

const envelope = payloadEnvelope(SPAMHAUS_PROVIDER, "spamhaus_submission_v1");
const URL_MAXIMUM_LENGTH = 2_048;
/** Below this the narrative says too little to be worth a submission. */
const NARRATIVE_MINIMUM_LENGTH = 200;
/** The reason lists at most this many of the target's URLs, within this many characters: the narrative keeps its room. */
const REASON_URL_RULES = { maximumLength: URL_MAXIMUM_LENGTH, maximum: 20, budget: 1_500, rootFallback: false } as const;

const sha256Field = z.string().regex(/^[a-f0-9]{64}$/);

/** What one submission names: the attacker's registered domain, one observed URL, or the reported message pinned by digest. */
const sourceSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("domain"), object: field.domain }),
	z.object({ kind: z.literal("url"), object: field.url(URL_MAXIMUM_LENGTH) }),
	z.object({ kind: z.literal("email"), artifactId: z.string().regex(/^\d+$/), sha256: sha256Field, bytes: z.number().int().positive().max(SPAMHAUS_PROVIDER.maximumMessageBytes) }),
]);

/** Spamhaus's durable, secret-free payload: the API key is read at the request. */
const payloadSchema = z.object({
	...envelope.shape,
	target: z.object({ normalizedTarget: z.string().min(1) }),
	source: sourceSchema,
	/** Sanitized observed URL for a domain submission, used if Spamhaus refuses the apex domain as invalid (#72). */
	fallbackUrl: field.url(URL_MAXIMUM_LENGTH).optional(),
	report: z.object({ threatType: z.string().min(1), reason: field.text(SPAMHAUS_PROVIDER.maximumReasonLength) }),
}).refine(({ source, report }) => Object.values<string>(SPAMHAUS_PROVIDER.threatTypes[source.kind]).includes(report.threatType));

export type SpamhausSubmissionPayload = z.infer<typeof payloadSchema>;
export type SpamhausWebSource = Extract<SpamhausSubmissionPayload["source"], { kind: "domain" | "url" }>;

export const storedSpamhausSubmissionPayload = storedReader(payloadSchema);

/**
 * An observed URL as Spamhaus may publish it: scheme, host and path, never
 * the query or fragment, and the path only up to a segment that names
 * someone. Observed URLs include a kit's GET collector with our canaries
 * (`…/login/check?login=probe.…@probe-canary.invalid`) and personalised lures
 * with a victim's address (`?email=…%40gmail.com`, a base64 `hint=`); a feed
 * is read by far more parties than a provider's desk. Undefined when what is
 * left no longer names the site: a path tenant's (`sites.google.com/view/…`)
 * page cut to the platform.
 */
export function spamhausUrl(value: string): string | undefined {
	const url = normalizePublicHttpUrl(value);
	if (!url) return undefined;
	const parsed = new URL(url);
	const segments = parsed.pathname.split("/").slice(1);
	const kept = segments.findIndex(namesPerson);
	if (kept >= 0 && hasPathTenants(parsed.hostname)) return undefined;
	const path = kept < 0 ? parsed.pathname : `/${segments.slice(0, kept).join("/")}`;
	return normalizePublicHttpUrl(`${parsed.origin}${path}`);
}

/** The target's observed URLs, each as Spamhaus may see it, none twice. */
function spamhausUrls(host: string, observedUrls: readonly string[]): string[] {
	return [...new Set(observedUrls.flatMap((value) => {
		const url = normalizeObservedUrlForTarget(value, host);
		return (url && spamhausUrl(url)) ?? [];
	}))];
}

/** The first sanitized public observed URL for a web target within Spamhaus's length bound. */
export function spamhausObservedUrl(target: string, observedUrls: readonly string[]): string | undefined {
	const host = normalizePublicHost(target);
	if (!host || isOnionHost(host)) return undefined;
	return spamhausUrls(host, observedUrls).find((value) => !isOnionUrl(value) && value.length <= URL_MAXIMUM_LENGTH);
}

/**
 * What a web target is submitted as. A domain listing (DBL) blocks every
 * host under the domain, so only a domain the attacker registered goes as a
 * domain: never a platform's tenant (`kit.onrender.com`, `kit.pages.dev`, a
 * `sites.google.com` site), a platform itself, an IP, or a popular site
 * (Tranco top list), which go as the first observed URL instead. Spamhaus
 * has no batch endpoint and one run is one irreversible call, so a target
 * with several URLs sends its first; Netcraft's batch carries the rest.
 */
export function spamhausWebSource(target: string, observedUrls: readonly string[], popular: boolean): SpamhausWebSource | undefined {
	const host = normalizePublicHost(target);
	if (!host || isOnionHost(host)) return undefined;
	const url = spamhausObservedUrl(target, observedUrls);
	if (!url) return undefined;
	// `hostRegistration` names a domain only for an operator's registration: never a platform or its tenant.
	const registration = isIP(host) || popular ? undefined : hostRegistration(host);
	return registration && "domain" in registration ? { kind: "domain", object: registration.domain } : { kind: "url", object: url };
}

export type SpamhausReasonInput = {
	target: string;
	observedUrls: readonly string[];
	description: string;
	allegationCategory?: string;
	legalBrandUrl?: string | null;
	caseUrl?: string;
	source: "page" | "email";
};

/**
 * The submission's reason: the target's URLs (bounded), the code-owned
 * narrative of detected indicators (`kit/report_payload`) and our case
 * page. It never carries the access
 * steps: their typed values are the synthetic canaries our visits entered,
 * and a blocklist feed is read by far more parties than a provider's desk.
 */
export function spamhausReason(input: SpamhausReasonInput): string | undefined {
	const host = input.source === "page" ? normalizePublicHost(input.target) : undefined;
	const urls = host ? reportUrls(host, spamhausUrls(host, input.observedUrls), REASON_URL_RULES) : [];
	return composeFreeText({
		provider: "spamhaus",
		input: {
			target: input.target,
			observedUrls: urls,
			description: input.description,
			...(input.allegationCategory ? { allegationCategory: input.allegationCategory } : {}),
			...(input.legalBrandUrl ? { legalBrandUrl: input.legalBrandUrl } : {}),
			...(input.caseUrl ? { caseUrl: input.caseUrl } : {}),
			source: input.source,
		},
		urls,
		limit: SPAMHAUS_PROVIDER.maximumReasonLength,
		before: urls.length ? [urlBlock(urls)] : [],
		hostingLimit: 0,
		narrative: { minimum: NARRATIVE_MINIMUM_LENGTH },
	});
}

/** The reported message as it is sent: its text, which the payload pins by digest and size. */
export function spamhausMessageText(blob: Buffer): { text: string; sha256: string; bytes: number } {
	const text = blob.toString("utf-8");
	return { text, sha256: sha256Hex(text), bytes: Buffer.byteLength(text, "utf-8") };
}

export type SpamhausBuildInput = Omit<SpamhausReasonInput, "source"> & (
	| { source: "page"; popular: boolean }
	| { source: "email"; message: { artifactId: string; sha256: string; bytes: number } | undefined }
);

/** Create Spamhaus's durable payload before the network boundary. */
export function buildSpamhausSubmissionPayload(input: SpamhausBuildInput): SpamhausSubmissionPayload | undefined {
	const source = input.source === "page"
		? spamhausWebSource(input.target, input.observedUrls, input.popular)
		: input.message && input.message.bytes <= SPAMHAUS_PROVIDER.maximumMessageBytes ? { kind: "email" as const, ...input.message } : undefined;
	const threatType = source && spamhausThreatType(source.kind, input.allegationCategory);
	const reason = spamhausReason(input);
	if (!source || !threatType || !reason) return undefined;
	const fallbackUrl = source.kind === "domain" && spamhausThreatType("url", input.allegationCategory)
		? spamhausObservedUrl(input.target, input.observedUrls)
		: undefined;
	return { ...envelope.stamp, target: { normalizedTarget: input.target }, source, ...(fallbackUrl ? { fallbackUrl } : {}), report: { threatType, reason } };
}

/** Why a report's allegation is not submitted: Spamhaus has no code for it as this kind of submission. */
export function spamhausAllegationRefusal(source: "page" | "email", allegationCategory: string | undefined): string | undefined {
	return spamhausThreatType(source === "email" ? "email" : "url", allegationCategory) ? undefined : `spamhaus_has_no_threat_type_for_${allegationCategory ?? "unknown"}`;
}

/**
 * What a payload reported, for duplicate adoption: the submitted domain or
 * URL, or the message's digest. An earlier run that reported the same
 * object holds the receipt a 208 adopts; it is found by this value as its
 * stored payload spells it.
 */
export function spamhausSourceKey(source: SpamhausSubmissionPayload["source"]): string {
	return source.kind === "email" ? source.sha256 : source.object;
}

/** How a confirmation names what was submitted; a message is never quoted. */
export function spamhausSourceLabel(source: SpamhausSubmissionPayload["source"]): string {
	return source.kind === "email" ? "the reported email" : `${source.kind} ${source.object}`;
}

/** Whether `submissions/list`'s object is what this payload sent (Spamhaus may store a URL without its scheme, a message with other line ends). */
export function spamhausSameObject(source: SpamhausSubmissionPayload["source"], listed: string): boolean {
	if (source.kind === "email") {
		return [listed, listed.replace(/\r\n/g, "\n"), listed.replace(/\r?\n/g, "\r\n")].some((text) => sha256Hex(text) === source.sha256);
	}
	if (source.kind === "domain") return normalizeDomain(listed.trim()) === source.object;
	const schemeless = (url: string) => url.trim().replace(/^https?:\/\//i, "").replace(/\/$/, "").toLowerCase();
	return schemeless(listed) === schemeless(source.object);
}
