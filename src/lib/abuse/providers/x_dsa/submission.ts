import { createDraft, type VerifiedOf, type RouteDeps } from "../kit/draft";
import { dsaReporter } from "../kit/dsa_reporter";
import { snippet } from "../../../util/text";
import { preparedState, withPreflight } from "../kit/session";
import { databaseLeases, withExclusive, type Leases } from "../kit/exclusive";
import { codeMailbox, mailedCodeReader, type MailedCodeReader } from "../kit/mailed_code";
import {
	ProviderSubmissionRejectedError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { X_DSA_PROVIDER } from "./definition";
import { buildXDsaPayload, storedXDsaPayload, xDsaRefusal, xPostEvidence } from "./payload";
import { openXDsaSession, type XDsaSession } from "./session";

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
	const answer = await session.submit();
	if (!answer.includes(X_DSA_PROVIDER.form.success)) throw new ProviderSubmissionRejectedError(`X did not confirm the notice: ${snippet(answer)}`);
	return {
		confirmationText: `X accepted the DSA notice about @${payload.report.handle} (${payload.report.postUrls.join(", ")}): "${X_DSA_PROVIDER.form.success}"`,
		finalUrl: X_DSA_PROVIDER.reportUrl,
		submittedTargets: payload.report.postUrls,
	};
}
