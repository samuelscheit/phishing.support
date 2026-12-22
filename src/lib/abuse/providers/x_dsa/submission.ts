import { createDraft, type VerifiedOf, type RouteDeps } from "../kit/draft";
import { dsaReporter } from "../kit/dsa_reporter";
import { snippet } from "../../../util/text";
import { preparedState, withPreflight } from "../kit/session";
import { databaseLeases, withExclusive, type Leases } from "../kit/exclusive";
import { codeMailbox, mailedCodeReader, type MailedCodeReader } from "../kit/mailed_code";
import {
	ProviderSubmissionRejectedError,
	ProviderSubmissionRetryLaterError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { X_DSA_PROVIDER } from "./definition";
import { buildXDsaPayload, storedXDsaPayload, xDsaRefusal, xPostEvidence } from "./payload";
import { openXDsaSession, type XDsaSession, type XDsaSubmitOutcome } from "./session";

/** Cooldown when X's DSA form answers Submit with a transient rate-limit/try-again toast. */
const SUBMIT_RETRY_AFTER_MS = 30 * 60_000;
const TRANSIENT_SUBMIT_TOAST = /too many requests|rate[\s-]?limit|try again later|something went wrong|temporarily unavailable|service unavailable|please wait|timed? ?out|network error/i;

function formatSubmitOutcome(outcome: XDsaSubmitOutcome): string {
	const parts: string[] = [];
	if (outcome.toasts.length > 0) parts.push(`toasts: ${outcome.toasts.join("; ")}`);
	if (outcome.refusedFields.length > 0) parts.push(`refused fields: ${outcome.refusedFields.join("; ")}`);
	const main = snippet(outcome.mainText, 240);
	if (main) parts.push(`page: ${main}`);
	return parts.length > 0 ? snippet(parts.join(" | "), 500) : "no response shown on page";
}

export type XDsaDependencies = RouteDeps & {
	openSession?: (signal?: AbortSignal) => Promise<XDsaSession>;
	readCode?: MailedCodeReader;
	now?: () => Date;
	/** Who holds the code mailbox (`codeMailbox`). */
	leases?: Leases;
	environment?: Readonly<Record<string, string | undefined>>;
};

export const xDsaDraft = createDraft({
	definition: X_DSA_PROVIDER,
	reasonPrefix: "x_dsa",
	targetTypes: ["service_account"],
	targetReason: "x_dsa_requires_an_x_account_target",
	read: storedXDsaPayload,
	input: ({ report, target, evidenceArtifacts }, _stored, dependencies: XDsaDependencies) => ({
		evidence: xPostEvidence(evidenceArtifacts),
		target: target.normalizedTarget,
		observedUrls: target.observedUrls,
		allegationCategory: report.allegationCategory,
		// The notice the case wrote for X's details field (x_ads/reporting.ts).
		details: report.description,
		reporter: dsaReporter(dependencies.environment ?? process.env),
	}),
	admit: (_data, input) => xDsaRefusal(input),
	build: buildXDsaPayload,
	targetOf: (payload) => payload.target.normalizedTarget,
});

/**
 * Before the marker: have X mail its code, read it, verify it and fill every
 * field. Nothing is filed until "Submit", so every failure here is a safe
 * retry.
 */
export async function prepareXDsaExternalSubmission(context: ProviderSubmissionContext, { payload }: VerifiedOf<typeof xDsaDraft>, dependencies: XDsaDependencies = {}): Promise<ProviderSubmissionPreflight> {
	return withExclusive(codeMailbox(X_DSA_PROVIDER.codeMail, payload.report.reporter.email), context, () => withPreflight(() => (dependencies.openSession ?? openXDsaSession)(context.signal), async (session) => {
		const requestedAt = (dependencies.now ?? (() => new Date()))();
		await session.requestCode(payload.report.reporter.email);
		const code = await (dependencies.readCode ?? mailedCodeReader(X_DSA_PROVIDER.codeMail))(requestedAt, context.signal);
		await session.fill(code, payload.report);
		return session;
	}), dependencies.leases ?? databaseLeases);
}

/** The one irreversible step: "Submit" on the filled form. */
export async function submitXDsaSubmission(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight): Promise<ProviderSubmissionSuccess> {
	const payload = xDsaDraft.stored(context);
	const session = preparedState<XDsaSession>(preflight, (candidate) => !!candidate.submit, "X DSA submission requires the filled form from its preflight.");
	const outcome = await session.submit();
	if (outcome.confirmed) {
		return {
			confirmationText: `X accepted the DSA notice about @${payload.report.handle} (${payload.report.postUrls.join(", ")}): "${X_DSA_PROVIDER.form.success}"`,
			finalUrl: X_DSA_PROVIDER.reportUrl,
			submittedTargets: payload.report.postUrls,
		};
	}
	const detail = formatSubmitOutcome(outcome);
	if (outcome.refusedFields.length > 0) {
		throw new ProviderSubmissionRejectedError(`X did not confirm the notice: ${detail}`);
	}
	if (outcome.toasts.length > 0) {
		if (outcome.toasts.some((toast) => TRANSIENT_SUBMIT_TOAST.test(toast))) {
			throw new ProviderSubmissionRetryLaterError(`X temporarily refused the notice (nothing was filed): ${detail}`, SUBMIT_RETRY_AFTER_MS);
		}
		throw new ProviderSubmissionRejectedError(`X did not confirm the notice: ${detail}`);
	}
	// No confirmation, no refused field, and no toast (e.g. submit timed out): leave ambiguous rather than marking permanently rejected.
	throw new Error(`X did not confirm the notice (ambiguous/timed out): ${detail}`);
}
