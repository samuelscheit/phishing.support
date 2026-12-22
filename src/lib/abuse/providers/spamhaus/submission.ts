import { abuseEmailCaseUrl } from "../../mail/draft";
import { isPopularSite, loadPopularDomains, type PopularDomains } from "../../origin/popular_domains";
import { recordSubmittedFallbackPayload } from "../../persistence/provider_runs";
import { createDraft, type RouteDeps, type VerifiedOf } from "../kit/draft";
import { reportedMessageArtifact } from "../kit/reported_message";
import { preparedState } from "../kit/session";
import {
	ProviderSubmissionDuplicateError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { type FetchLike } from "../../../http/fetch";
import { postSpamhausSubmission, requireSpamhausApiKey, scanSpamhausListedSubmissions, spamhausApiKey, SpamhausInvalidDomainError, type SpamhausListedSubmission } from "./api";
import { SPAMHAUS_PROVIDER } from "./definition";
import {
	buildSpamhausSubmissionPayload,
	spamhausAllegationRefusal,
	spamhausMessageText,
	spamhausObservedUrl,
	spamhausSameObject,
	spamhausSourceKey,
	spamhausSourceLabel,
	spamhausWebSource,
	storedSpamhausSubmissionPayload,
	type SpamhausBuildInput,
	type SpamhausSubmissionPayload,
} from "./payload";

type Environment = Readonly<Record<string, string | undefined>>;

export type SpamhausDraftDependencies = RouteDeps & { popularDomains?: () => Promise<PopularDomains> };
export type SpamhausDependencies = { fetch?: FetchLike; environment?: Environment };

/** A submission Spamhaus lists can be stamped a little before the run that sent it, by clock skew. */
const LIST_CLOCK_SKEW_MS = 10 * 60_000;

export const spamhausDraft = createDraft({
	definition: SPAMHAUS_PROVIDER,
	reasonPrefix: "spamhaus",
	targetTypes: ["domain", "ip", "email"],
	targetReason: "spamhaus_requires_a_web_or_email_target",
	read: storedSpamhausSubmissionPayload,
	input: async ({ report, target, evidenceArtifacts }, stored: SpamhausSubmissionPayload | undefined, dependencies: SpamhausDraftDependencies): Promise<SpamhausBuildInput> => {
		const caseUrl = abuseEmailCaseUrl(report.submissionId);
		const common = {
			target: target.normalizedTarget,
			observedUrls: target.observedUrls,
			description: report.description,
			allegationCategory: report.allegationCategory,
			legalBrandUrl: report.legalBrandUrl,
			...(caseUrl ? { caseUrl } : {}),
		};
		if (target.targetType === "email") {
			const artifact = reportedMessageArtifact(evidenceArtifacts, stored?.source.kind === "email" ? stored.source : undefined);
			const message = artifact && spamhausMessageText(artifact.blob);
			return { ...common, source: "email", message: artifact && message ? { artifactId: artifact.id.toString(), sha256: message.sha256, bytes: message.bytes } : undefined };
		}
		// The ranking is read only where it decides (a domain submission otherwise), at every build: a site that
		// became popular since the draft was made is rebuilt as a URL submission before the marker, never listed whole.
		const popular = spamhausWebSource(target.normalizedTarget, target.observedUrls, false)?.kind === "domain"
			&& isPopularSite(target.normalizedTarget, await (dependencies.popularDomains ?? loadPopularDomains)());
		return { ...common, source: "page", popular };
	},
	admit: (_data, input) => spamhausAllegationRefusal(input.source, input.allegationCategory) ?? (input.source === "email"
		? !input.message ? "spamhaus_requires_the_reported_message"
			: input.message.bytes > SPAMHAUS_PROVIDER.maximumMessageBytes ? "spamhaus_message_exceeds_150_kb"
			: undefined
		: undefined),
	build: buildSpamhausSubmissionPayload,
	targetOf: (payload) => payload.target.normalizedTarget,
});

type SpamhausPreflight = { apiKey: string; object: string; fallbackUrl?: string };

/**
 * Before the marker: the API key (a route pinned while it was set outlives
 * its removal, and goes to a person) and the object as it is sent; for an
 * email, the pinned message, proven to be the one the draft names.
 */
export async function prepareSpamhausExternalSubmission(
	_context: ProviderSubmissionContext,
	{ payload, data }: VerifiedOf<typeof spamhausDraft>,
	dependencies: SpamhausDependencies = {},
): Promise<ProviderSubmissionPreflight> {
	const apiKey = requireSpamhausApiKey(dependencies.environment);
	if (payload.source.kind !== "email") {
		const fallbackUrl = payload.source.kind === "domain"
			? (payload.fallbackUrl ?? spamhausObservedUrl(payload.target.normalizedTarget, data.target.observedUrls))
			: undefined;
		return { state: { apiKey, object: payload.source.object, ...(fallbackUrl ? { fallbackUrl } : {}) } satisfies SpamhausPreflight };
	}
	const artifact = reportedMessageArtifact(data.evidenceArtifacts, payload.source);
	const message = artifact && spamhausMessageText(artifact.blob);
	if (!message || message.sha256 !== payload.source.sha256) throw new Error("The reported message no longer matches the Spamhaus draft.");
	return { state: { apiKey, object: message.text } satisfies SpamhausPreflight };
}

function spamhausDuplicate(source: SpamhausSubmissionPayload["source"], normalizedTarget: string): ProviderSubmissionDuplicateError {
	return new ProviderSubmissionDuplicateError([spamhausSourceKey(source)], {
		confirmationText: `Spamhaus already had a submission of ${spamhausSourceLabel(source)} ("submission already reported").`,
		submittedTargets: [normalizedTarget],
	});
}

const accepted = (source: SpamhausSubmissionPayload["source"], threatType: string, normalizedTarget: string, id: string): ProviderSubmissionSuccess => ({
	confirmationId: id,
	confirmationText: `Spamhaus accepted the submission of ${spamhausSourceLabel(source)} as "${threatType}".`,
	submittedTargets: [normalizedTarget],
});

/**
 * The irreversible submission call. When `submissions/add/domain` is explicitly
 * refused with HTTP 400 "invalid domain" (e.g. a subdomain whose apex has no
 * DNS A/AAAA/MX records, #72) and a sanitized observed URL is available, fall
 * back once to `submissions/add/url`: the domain POST provably filed nothing.
 */
export async function submitSpamhausSubmission(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
	dependencies: SpamhausDependencies = {},
): Promise<ProviderSubmissionSuccess> {
	const payload = spamhausDraft.stored(context);
	const { apiKey, object, fallbackUrl } = preparedState<SpamhausPreflight>(
		preflight,
		(state) => typeof state.apiKey === "string" && typeof state.object === "string" && (state.fallbackUrl === undefined || typeof state.fallbackUrl === "string"),
		"Spamhaus submission requires its prepared key and object.",
	);
	const requestOptions = {
		apiKey,
		...(context.signal ? { signal: context.signal } : {}),
		...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
	};
	try {
		const { id } = await postSpamhausSubmission(
			{ kind: payload.source.kind, threatType: payload.report.threatType, reason: payload.report.reason, object },
			{ ...requestOptions, duplicate: () => spamhausDuplicate(payload.source, payload.target.normalizedTarget) },
		);
		return accepted(payload.source, payload.report.threatType, payload.target.normalizedTarget, id);
	} catch (error) {
		const url = fallbackUrl ?? payload.fallbackUrl;
		const canFallbackToUrl = error instanceof SpamhausInvalidDomainError
			&& payload.source.kind === "domain"
			&& typeof url === "string"
			&& Object.values<string>(SPAMHAUS_PROVIDER.threatTypes.url).includes(payload.report.threatType);
		if (!canFallbackToUrl) throw error;
		const urlSource = { kind: "url" as const, object: url };
		// Persist the exact URL identity before sending the fallback POST so completed runs
		// and lost-response recovery never conflate domain vs URL receipts.
		if (context.runId !== undefined) {
			const { fallbackUrl: _dropped, ...basePayload } = payload;
			const urlPayload: SpamhausSubmissionPayload = { ...basePayload, source: urlSource };
			const recorded = await recordSubmittedFallbackPayload(context.runId, urlPayload as unknown as Record<string, unknown>, "spamhaus_invalid_domain_url_fallback");
			if (!recorded) throw new Error("Spamhaus submission run left submission_started before recording the URL fallback payload.");
		}
		const { id } = await postSpamhausSubmission(
			{ kind: "url", threatType: payload.report.threatType, reason: payload.report.reason, object: url },
			{ ...requestOptions, duplicate: () => spamhausDuplicate(urlSource, payload.target.normalizedTarget) },
		);
		return accepted(urlSource, payload.report.threatType, payload.target.normalizedTarget, id);
	}
}

/**
 * After an answer was lost: the submission of the same object since the run
 * began, from the account's own list. Read-only; undefined while it is not
 * listed (or the key is gone), or when conflicting candidates match, so the
 * worker never adopts the wrong receipt or submits twice.
 */
export async function findSpamhausSubmission(
	context: ProviderSubmissionContext & { sentAt: Date },
	dependencies: SpamhausDependencies = {},
): Promise<ProviderSubmissionSuccess | undefined> {
	const payload = storedSpamhausSubmissionPayload(context.payload);
	const apiKey = spamhausApiKey(dependencies.environment);
	if (!payload || !apiKey) return undefined;
	const since = context.sentAt.getTime() - LIST_CLOCK_SKEW_MS;
	// `submitSpamhausSubmission` persists the exact submitted `source` before any
	// fallback URL POST leaves, so match ONLY `payload.source` (never cross-adopting
	// a URL entry for a domain run that never fell back, or vice versa) and leave
	// multiple matching candidates unresolved.
	const matches: SpamhausListedSubmission[] = [];
	const { complete } = await scanSpamhausListedSubmissions(
		(entry) => {
			if (entry.submittedAt === undefined || entry.submittedAt.getTime() < since) return false;
			if (entry.kind !== payload.source.kind || !spamhausSameObject(payload.source, entry.object)) return false;
			if (!matches.some((existing) => existing.id === entry.id)) matches.push(entry);
			// Stop walking once two conflicting candidates exist: leave unresolved rather than picking arbitrarily.
			return matches.length > 1;
		},
		{ apiKey, fresh: true, ...(context.signal ? { signal: context.signal } : {}), ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}) },
	);
	// Only adopt a single candidate if the scan reached the end of the listing exhaustively;
	// an incomplete scan (50-page cap or undefined/404 page) could hide a conflicting entry on an unread page.
	if (!complete || matches.length !== 1) return undefined;
	return accepted(payload.source, payload.report.threatType, payload.target.normalizedTarget, matches[0]!.id);
}

/** The submission's exact submitted object, for duplicate adoption. */
export function spamhausReportedObjects(payload: Record<string, unknown>): string[] {
	const stored = storedSpamhausSubmissionPayload(payload);
	return stored ? [spamhausSourceKey(stored.source)] : [];
}
