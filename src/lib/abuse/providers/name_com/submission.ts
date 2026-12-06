import { createDraft, type VerifiedOf, reportInputOf, type RouteData, type RouteDeps } from "../kit/draft";
import { cleanDnsFormUrl, fileCleanDnsReport, prepareCleanDnsFiling, type CleanDnsFiling, type CleanDnsReport, type CleanDnsSession } from "../kit/cleandns";
import { evidenceReferenceOf, evidenceFileOf, type EvidenceDependencies } from "../kit/evidence";
import { formOpener, preparedState, withPreflight } from "../kit/session";
import type { ProviderSubmissionContext, ProviderSubmissionPreflight, ProviderSubmissionSuccess } from "../submission_contracts";
import { NAME_COM_PROVIDER as PROVIDER } from "./definition";
import {
	buildNameComSubmissionPayload,
	nameComBrand,
	NAME_COM_EVIDENCE_CONTRACT,
	storedNameComSubmissionPayload,
	type NameComSubmissionPayload,
} from "./payload";

export type NameComSession = CleanDnsSession;

export type NameComDependencies = RouteDeps & {
	/** The browser on CleanDNS's form page `url`; tests inject a fake. */
	openForm?: (url: string, signal: AbortSignal | undefined) => Promise<NameComSession>;
	getArtifact?: EvidenceDependencies["getArtifact"];
	now?: () => number;
};

/** What the preflight leaves for the one request after the marker. */
export type NameComPreflightState = { session: NameComSession; filing: CleanDnsFiling };

export const nameComDraft = createDraft({
	definition: PROVIDER,
	reasonPrefix: "name_com",
	targetTypes: ["domain"],
	targetReason: "name_com_requires_a_domain_target",
	read: storedNameComSubmissionPayload,
	input: (data: RouteData, stored?: NameComSubmissionPayload) => ({
		...reportInputOf(data),
		evidence: evidenceReferenceOf(NAME_COM_EVIDENCE_CONTRACT, data.evidenceArtifacts, stored),
		foundAt: data.target.createdAt,
	}),
	admit: (data, input) => nameComBrand(input) === undefined ? "name_com_requires_a_brand"
		: !input.evidence ? "name_com_requires_a_screenshot"
		: undefined,
	build: buildNameComSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

/** The draft as CleanDNS's report. */
export function nameComReport(payload: NameComSubmissionPayload): CleanDnsReport {
	return {
		type: payload.report.type,
		actor: { url: payload.target.observedUrl, host: payload.target.host, domain: payload.target.domain },
		foundAt: payload.report.foundAt,
		description: payload.report.description,
		brand: payload.report.brand,
		reporter: PROVIDER.reporter,
	};
}

const openCleanDnsForm = (url: string, signal: AbortSignal | undefined) => formOpener(PROVIDER, "name-com-report", { url, formSelector: PROVIDER.form.formSelector })(signal);

/**
 * Before the marker: open CleanDNS's form page of the report's type, take a
 * fresh anonymous session, upload the screenshot, read the address and take
 * the reCAPTCHA Enterprise token. None of it files a report, so every
 * failure is a safe retry (the browser is closed first).
 */
export async function prepareNameComExternalSubmission(context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof nameComDraft>, dependencies: NameComDependencies = {}): Promise<ProviderSubmissionPreflight> {
	const { file } = await evidenceFileOf(NAME_COM_EVIDENCE_CONTRACT, "Name.com", payload.evidence, data, dependencies);
	const now = dependencies.now ?? Date.now;
	return withPreflight(
		() => (dependencies.openForm ?? openCleanDnsForm)(cleanDnsFormUrl(PROVIDER.form, payload.report.type), context.signal),
		async (session): Promise<NameComPreflightState> => ({ session, filing: await prepareCleanDnsFiling(session, PROVIDER.form, { host: payload.target.host, file, now: now() }) }),
	);
}

/**
 * The one irreversible request: the report with the pinned draft and the
 * preflight's session. Only CleanDNS's plain refusal proves nothing was
 * filed; anything else may have filed it.
 */
export async function submitNameComSubmission(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight, dependencies: Pick<NameComDependencies, "now"> = {}): Promise<ProviderSubmissionSuccess> {
	const payload = storedNameComSubmissionPayload(context.payload);
	if (!payload) throw new Error("The persisted Name.com submission payload is malformed.");
	const state = preparedState<NameComPreflightState>(
		preflight,
		(prepared) => !!prepared.session && typeof prepared.filing?.reportId === "string" && typeof prepared.filing.captcha === "string" && !!prepared.filing.captcha && prepared.filing.evidence?.length > 0,
		"Name.com submission requires its prepared browser session and CleanDNS filing.",
	);
	const { reportId } = await fileCleanDnsReport(state.session, PROVIDER.form, "Name.com", nameComReport(payload), state.filing, (dependencies.now ?? Date.now)());
	return {
		confirmationId: reportId,
		confirmationText: `Name.com's abuse form (CleanDNS) accepted the report as report ID ${reportId} (our reference ${payload.report.trackingId}).`,
		finalUrl: cleanDnsFormUrl(PROVIDER.form, payload.report.type),
		submittedTargets: [payload.target.host],
	};
}
