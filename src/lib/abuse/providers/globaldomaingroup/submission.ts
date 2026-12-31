import { CHALLENGE_EGRESS } from "../../../browser/fabric";
import { asRecord } from "../../../util/values";
import { snippet } from "../../../util/text";
import { blockedAtEdge, type BrowserFormDependencies, type BrowserFormChoiceSession, type BrowserFormField, type BrowserFormFile, type BrowserFormScripting } from "../kit/browser_form";
import { createDraft, type VerifiedOf, reportInputOf, type RouteDeps } from "../kit/draft";
import { evidenceReferenceOf, evidenceFileOf, type EvidenceDependencies } from "../kit/evidence";
import { formOpener, preparedState, withPreflight } from "../kit/session";
import { providerResponseId } from "../kit/report_reference";
import {
	ProviderSubmissionDuplicateError,
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionRejectedError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { GLOBAL_DOMAIN_GROUP_PROVIDER as PROVIDER } from "./definition";
import {
	buildGlobalDomainGroupSubmissionPayload,
	GLOBAL_DOMAIN_GROUP_EVIDENCE_CONTRACT,
	storedGlobalDomainGroupSubmissionPayload,
	type GlobalDomainGroupSubmissionPayload,
} from "./payload";

export type GlobalDomainGroupDependencies = RouteDeps & {
	/** The browser on the form page with the challenge passed; tests inject a fake. */
	openForm?: (signal: AbortSignal | undefined) => Promise<BrowserFormChoiceSession & BrowserFormScripting>;
	getArtifact?: EvidenceDependencies["getArtifact"];
};

/** What the preflight leaves for the one request after the marker. */
export type GlobalDomainGroupPreflightState = {
	session: BrowserFormChoiceSession;
	token: string;
	/** The screenshot, sent as the form's `files` upload. */
	files: BrowserFormFile[];
};

export const globalDomainGroupDraft = createDraft({
	definition: PROVIDER,
	reasonPrefix: "globaldomaingroup",
	targetTypes: ["domain"],
	targetReason: "globaldomaingroup_requires_a_domain_target",
	read: storedGlobalDomainGroupSubmissionPayload,
	input: (data, stored?: GlobalDomainGroupSubmissionPayload) => ({
		...reportInputOf(data),
		observedAt: data.report.createdAt,
		evidence: evidenceReferenceOf(GLOBAL_DOMAIN_GROUP_EVIDENCE_CONTRACT, data.evidenceArtifacts, stored),
	}),
	build: buildGlobalDomainGroupSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

const SHARED_REQUIRED_INPUTS = [
	PROVIDER.fields.name,
	PROVIDER.fields.email,
	PROVIDER.fields.emailConfirmation,
	PROVIDER.fields.phone,
	PROVIDER.fields.domain,
	PROVIDER.fields.officialWebsite,
	PROVIDER.fields.proxyLocations,
	PROVIDER.fields.domainPath,
	PROVIDER.fields.comments,
];

const MALWARE_REQUIRED_INPUTS = [
	...SHARED_REQUIRED_INPUTS,
	PROVIDER.fields.dateOfMaliciousEncounter,
	PROVIDER.fields.nameOfMaliciousFile,
	PROVIDER.fields.briefDescriptionOfTheIssue,
];

function requiredInputsFor(abuseKind: GlobalDomainGroupSubmissionPayload["report"]["abuseKind"]): readonly string[] {
	return abuseKind === "malware" ? MALWARE_REQUIRED_INPUTS : SHARED_REQUIRED_INPUTS;
}

/** The form in a Fabric Chrome on the residential exit: Cloudflare's challenge on it refuses the server IP. */
export function globalDomainGroupFormOpener(dependencies: BrowserFormDependencies = {}) {
	return formOpener(PROVIDER, "globaldomaingroup-report", { url: PROVIDER.formUrl, formSelector: PROVIDER.abuseTypeSelector, egress: CHALLENGE_EGRESS }, dependencies);
}

/**
 * Render the Turnstile widget the page itself missed. Its `api.js` and the
 * script that defines api.js's `onload` callback both load async: when api.js
 * comes first, Turnstile finds no callback, never calls it again, and the
 * container stays empty (two of three opens on 2026-12-23). Once both are
 * there and the container is still empty after `graceMs`, this runs the page's
 * own callback. Returns whether the widget is rendered. Runs inside the page:
 * no closures, one serializable argument.
 */
export async function renderMissedTurnstileProbe(argument: { widgetSelector: string; callback: string; graceMs: number; timeoutMs: number }): Promise<boolean> {
	const page = window as unknown as Record<string, unknown>;
	const rendered = () => (document.querySelector(argument.widgetSelector)?.childElementCount ?? 0) > 0;
	const deadline = Date.now() + argument.timeoutMs;
	let readySince: number | undefined;
	while (!rendered()) {
		const callback = page[argument.callback];
		if (page.turnstile && typeof callback === "function") {
			readySince ??= Date.now();
			if (Date.now() - readySince >= argument.graceMs) {
				callback();
				return rendered();
			}
		}
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return true;
}

/**
 * Before the marker: open the form past any Cloudflare challenge, select the
 * abuse type on the native `<select>`, wait for the Turnstile token and check
 * the rendered inputs. None of it files a report, so every failure is a safe
 * retry (the browser is closed first).
 */
export async function prepareGlobalDomainGroupExternalSubmission(
	context: ProviderSubmissionContext,
	{ payload, data }: VerifiedOf<typeof globalDomainGroupDraft>,
	dependencies: GlobalDomainGroupDependencies = {},
): Promise<ProviderSubmissionPreflight> {
	const files = payload.evidence
		? [(await evidenceFileOf(GLOBAL_DOMAIN_GROUP_EVIDENCE_CONTRACT, "Global Domain Group", payload.evidence, data, dependencies)).file]
		: [];
	return withPreflight(
		() => (dependencies.openForm ?? globalDomainGroupFormOpener())(context.signal),
		async (session): Promise<GlobalDomainGroupPreflightState> => {
			if (!await session.selectOption(PROVIDER.abuseTypeSelector, payload.report.abuseType)) {
				throw new Error(`Global Domain Group's abuse form no longer offers the ${payload.report.abuseKind} type ${payload.report.abuseType}.`);
			}
			await session.evaluate(renderMissedTurnstileProbe, { widgetSelector: PROVIDER.turnstileWidgetSelector, callback: "onloadTurnstileCallback", graceMs: 1_000, timeoutMs: 20_000 });
			const token = await session.waitForCaptchaToken("turnstile", { widgetSelector: PROVIDER.turnstileWidgetSelector });
			const required = requiredInputsFor(payload.report.abuseKind);
			const rendered = await session.readFormFields(`^(${required.join("|")})$`, PROVIDER.formSelectors[payload.report.abuseKind]);
			const missing = required.filter((name) => !rendered.some(([field]) => field === name));
			if (missing.length > 0) throw new Error(`Global Domain Group's ${payload.report.abuseKind} form no longer renders ${missing.join(", ")}.`);
			return { session, token, files };
		},
	);
}

/** The request's parts, in the order the page's own `submitAbuse()` builds them. */
export function submissionFields(
	payload: GlobalDomainGroupSubmissionPayload,
	state: Pick<GlobalDomainGroupPreflightState, "token" | "files">,
): BrowserFormField[] {
	const { fields } = PROVIDER;
	const base: BrowserFormField[] = [
		[fields.name, PROVIDER.reporter.name],
		[fields.email, PROVIDER.reporter.email],
		[fields.emailConfirmation, PROVIDER.reporter.email],
		[fields.phone, ""],
		[fields.domain, payload.target.domain],
		[fields.officialWebsite, payload.report.officialWebsite],
		[fields.proxyLocations, PROVIDER.notApplicable],
		[fields.domainPath, payload.report.domainPath],
	];
	if (payload.report.abuseKind === "malware") {
		base.push(
			[fields.dateOfMaliciousEncounter, payload.report.dateOfMaliciousEncounter!],
			[fields.nameOfMaliciousFile, payload.report.nameOfMaliciousFile!],
			[fields.briefDescriptionOfTheIssue, payload.report.briefDescriptionOfTheIssue!],
		);
	}
	base.push([fields.comments, payload.report.comments]);
	if (state.files.length > 0) {
		for (const file of state.files) base.push([fields.files, file]);
	} else {
		base.push([fields.files, ""]);
	}
	base.push(
		[fields.abuseType, payload.report.abuseType],
		[fields.turnstile, state.token],
	);
	return base;
}

/**
 * The one irreversible request: the form's own multipart POST to
 * `/controller/report/abuse` with the pinned draft and Turnstile token.
 * The endpoint answers JSON `{ status: "success" | "error", message: string }`:
 * `status === "success"` on HTTP 200 confirms filing; `status === "error"` or
 * `"failed"` with a message proves nothing was filed (Turnstile failures go to
 * a person); anything else is ambiguous.
 */
export async function submitGlobalDomainGroupSubmission(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
): Promise<ProviderSubmissionSuccess> {
	const payload = storedGlobalDomainGroupSubmissionPayload(context.payload);
	if (!payload) throw new Error("The persisted Global Domain Group submission payload is malformed.");
	const state = preparedState<GlobalDomainGroupPreflightState>(
		preflight,
		(prepared) => !!prepared.session && typeof prepared.token === "string" && !!prepared.token && Array.isArray(prepared.files),
		"Global Domain Group submission requires its prepared browser session and Turnstile token.",
	);
	const answer = await state.session.postForm(PROVIDER.submitUrl, submissionFields(payload, state), PROVIDER.timeoutMs);
	const blocked = blockedAtEdge("Global Domain Group", answer);
	if (blocked) throw blocked;
	const json = asRecord(answer.json);
	const status = typeof json?.status === "string" ? json.status.trim().toLowerCase() : undefined;
	const message = typeof json?.message === "string" ? snippet(json.message) : "";
	if (status === "error" || status === "failed") {
		if (/captcha|turnstile/i.test(message)) {
			throw new ProviderSubmissionNeedsHumanError(`Global Domain Group's Turnstile check failed for the report: ${message}`);
		}
		if (/a dispute of this type already exists for this domain/i.test(message)) {
			throw new ProviderSubmissionDuplicateError([payload.target.domain], {
				confirmationText: `Global Domain Group already has an open dispute of this type for ${payload.target.domain}: ${message}`,
				finalUrl: PROVIDER.formUrl,
				submittedTargets: [payload.target.host],
			});
		}
		throw new ProviderSubmissionRejectedError(`Global Domain Group refused the report: ${message || "no error detail"}`);
	}
	if (answer.status !== 200 || status !== "success") {
		throw new Error(`Global Domain Group answered the report with HTTP ${answer.status} and no recognizable result: ${snippet(answer.text)}`);
	}
	const caseId = providerResponseId(json ?? {});
	return {
		confirmationId: caseId ?? payload.report.trackingId,
		confirmationText: message || `Global Domain Group accepted the report (reference ${payload.report.trackingId})`,
		finalUrl: PROVIDER.formUrl,
		submittedTargets: [payload.target.host],
	};
}
