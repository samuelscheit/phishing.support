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

/** Cooldown when X's DSA form explicitly refuses Submit due to a rate limit. */
const SUBMIT_RETRY_AFTER_MS = 30 * 60_000;
/** Uncertain/network/server post-submit errors stay ambiguous (`unknown_external_state`) and must NEVER release the submission marker. */
const AMBIGUOUS_SUBMIT_TOAST = /\b(?:something went wrong|network error|failed to fetch|fetch failed|timed? ?out|timeout|temporarily unavailable|service unavailable|internal server error|server error|bad gateway|gateway timeout|connection (?:lost|reset|failed|refused)|(?:internet|network) connection|offline|unexpected error|unknown error)\b/i;
/** Only explicit submission/request rate-limit refusals (with no ambiguous/network terms) prove X declined to file. */
const RATE_LIMIT_SUBMIT_TOAST = /\b(?:too many (?:requests|attempts|submissions)|rate[- ]?limit(?:ed| exceeded)?|request limit exceeded|submission limit exceeded)\b/i;
/** Explicit form/validation/policy rejection phrases that prove X rejected the notice rather than failing ambiguously. */
const EXPLICIT_REJECTION_TOAST = /\b(?:invalid|required|must be|must not|cannot be (?:reported|submitted|empty|blank)|can['’]?t be (?:reported|submitted)|already (?:suspended|reported|removed|deleted|submitted)|not found|does not exist|doesn['’]t exist|unsupported|not supported|not eligible|not valid|please (?:enter|provide|select|fix|correct|complete)|missing required|too (?:long|short)|character limit|file size|exceeds? (?:the )?(?:max(?:imum)?|allowed) (?:size|length)|not allowed|prohibited|policy violation|cannot submit|unable to report)\b/i;
/** Progress/loading indicator text is never a rejection or rate-limit verdict. */
const PROGRESS_SUBMIT_TOAST = /^(?:please wait|submitting|sending|processing|loading|verifying|working|one moment)\b/i;
const NON_PROGRESS_HINT = /\b(?:error|fail(?:ed)?|wrong|invalid|limit|unable|cannot|couldn['’]t|denied|refused|rejected|try again|too many|blocked|suspended)\b/i;

function isProgressToast(toast: string): boolean {
	return PROGRESS_SUBMIT_TOAST.test(toast.trim()) && !NON_PROGRESS_HINT.test(toast);
}

function formatSubmitOutcome(outcome: XDsaSubmitOutcome, toasts: readonly string[] = outcome.toasts): string {
	const parts: string[] = [];
	if (toasts.length > 0) parts.push(`toasts: ${toasts.join("; ")}`);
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
	const actionableToasts = outcome.toasts.filter((toast) => !isProgressToast(toast));
	const detail = formatSubmitOutcome(outcome, actionableToasts);
	if (outcome.refusedFields.length > 0) {
		throw new ProviderSubmissionRejectedError(`X did not confirm the notice: ${detail}`);
	}
	if (actionableToasts.length > 0) {
		// Check ambiguous/network errors FIRST so messages like "Network error while checking rate limit" never trigger replay.
		if (actionableToasts.some((toast) => AMBIGUOUS_SUBMIT_TOAST.test(toast))) {
			throw new Error(`X did not confirm the notice (ambiguous post-submit error): ${detail}`);
		}
		if (actionableToasts.some((toast) => RATE_LIMIT_SUBMIT_TOAST.test(toast))) {
			throw new ProviderSubmissionRetryLaterError(`X refused the notice at its rate limit (nothing was filed): ${detail}`, SUBMIT_RETRY_AFTER_MS);
		}
		if (actionableToasts.some((toast) => EXPLICIT_REJECTION_TOAST.test(toast))) {
			throw new ProviderSubmissionRejectedError(`X did not confirm the notice: ${detail}`);
		}
		// Unrecognized or generic post-submit toasts stay ambiguous (`unknown_external_state`) rather than falsely settling rejected or replaying.
		throw new Error(`X did not confirm the notice (unrecognized post-submit toast): ${detail}`);
	}
	// No confirmation, no refused field, and no actionable toast (e.g. submit timed out or stuck in progress): leave ambiguous rather than marking permanently rejected or replaying.
	throw new Error(`X did not confirm the notice (ambiguous/timed out): ${detail}`);
}
