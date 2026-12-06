import { abuseEmailCaseUrl } from "../../mail/draft";
import { isPopularSite, loadPopularDomains, type PopularDomains } from "../../origin/popular_domains";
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
import { findSpamhausListedSubmission, postSpamhausSubmission, requireSpamhausApiKey, spamhausApiKey } from "./api";
import { SPAMHAUS_PROVIDER } from "./definition";
import {
	buildSpamhausSubmissionPayload,
	spamhausAllegationRefusal,
	spamhausMessageText,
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
		// The ranking is read only where it decides (a domain submission otherwise), and once, when the draft is made:
		// a later Tranco list must not turn a prepared domain submission into a URL one.
		const popular = stored ? stored.source.kind !== "domain"
			: spamhausWebSource(target.normalizedTarget, target.observedUrls, false)?.kind === "domain"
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

type SpamhausPreflight = { apiKey: string; object: string };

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
	if (payload.source.kind !== "email") return { state: { apiKey, object: payload.source.object } satisfies SpamhausPreflight };
	const artifact = reportedMessageArtifact(data.evidenceArtifacts, payload.source);
	const message = artifact && spamhausMessageText(artifact.blob);
	if (!message || message.sha256 !== payload.source.sha256) throw new Error("The reported message no longer matches the Spamhaus draft.");
	return { state: { apiKey, object: message.text } satisfies SpamhausPreflight };
}

function spamhausDuplicate(payload: SpamhausSubmissionPayload): ProviderSubmissionDuplicateError {
	return new ProviderSubmissionDuplicateError([spamhausSourceKey(payload.source)], {
		confirmationText: `Spamhaus already had a submission of ${spamhausSourceLabel(payload.source)} ("submission already reported").`,
		submittedTargets: [payload.target.normalizedTarget],
	});
}

const accepted = (payload: SpamhausSubmissionPayload, id: string): ProviderSubmissionSuccess => ({
	confirmationId: id,
	confirmationText: `Spamhaus accepted the submission of ${spamhausSourceLabel(payload.source)} as "${payload.report.threatType}".`,
	submittedTargets: [payload.target.normalizedTarget],
});

/** The one irreversible request. */
export async function submitSpamhausSubmission(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
	dependencies: SpamhausDependencies = {},
): Promise<ProviderSubmissionSuccess> {
	const payload = spamhausDraft.stored(context);
	const { apiKey, object } = preparedState<SpamhausPreflight>(preflight, (state) => typeof state.apiKey === "string" && typeof state.object === "string", "Spamhaus submission requires its prepared key and object.");
	const { id } = await postSpamhausSubmission(
		{ kind: payload.source.kind, threatType: payload.report.threatType, reason: payload.report.reason, object },
		{ apiKey, ...(context.signal ? { signal: context.signal } : {}), ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}), duplicate: () => spamhausDuplicate(payload) },
	);
	return accepted(payload, id);
}

/**
 * After an answer was lost: the submission of the same object since the run
 * began, from the account's own list. Read-only; undefined while it is not
 * listed (or the key is gone), so the worker looks again and never submits twice.
 */
export async function findSpamhausSubmission(
	context: ProviderSubmissionContext & { sentAt: Date },
	dependencies: SpamhausDependencies = {},
): Promise<ProviderSubmissionSuccess | undefined> {
	const payload = storedSpamhausSubmissionPayload(context.payload);
	const apiKey = spamhausApiKey(dependencies.environment);
	if (!payload || !apiKey) return undefined;
	const since = context.sentAt.getTime() - LIST_CLOCK_SKEW_MS;
	const match = await findSpamhausListedSubmission(
		(entry) => entry.kind === payload.source.kind && entry.submittedAt !== undefined && entry.submittedAt.getTime() >= since && spamhausSameObject(payload.source, entry.object),
		{ apiKey, ...(context.signal ? { signal: context.signal } : {}), ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}) },
	);
	return match ? accepted(payload, match.id) : undefined;
}

/** The submission's reported object, for duplicate adoption. */
export function spamhausReportedObjects(payload: Record<string, unknown>): string[] {
	const stored = storedSpamhausSubmissionPayload(payload);
	return stored ? [spamhausSourceKey(stored.source)] : [];
}
