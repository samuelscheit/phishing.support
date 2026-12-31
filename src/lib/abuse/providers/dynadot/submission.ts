import { CHALLENGE_EGRESS } from "../../../browser/fabric";
import { asRecord } from "../../../util/values";
import { blockedAtEdge, type BrowserFormDependencies, type BrowserFormField, type BrowserFormFile, type BrowserFormResponse, type BrowserFormScripting, type BrowserFormSession } from "../kit/browser_form";
import { createDraft, type VerifiedOf, reportInputOf, type RouteDeps } from "../kit/draft";
import { evidenceReferenceOf, evidenceFileOf, type EvidenceDependencies } from "../kit/evidence";
import { formOpener, preparedState, withPreflight } from "../kit/session";
import { snippet } from "../../../util/text";
import { providerResponseId } from "../kit/report_reference";
import {
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionRejectedError,
	ProviderSubmissionRetryLaterError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { DYNADOT_PROVIDER as PROVIDER } from "./definition";
import {
	buildDynadotSubmissionPayload,
	DYNADOT_EVIDENCE_CONTRACT,
	storedDynadotSubmissionPayload,
	type DynadotSubmissionPayload,
} from "./payload";

export type DynadotSession = BrowserFormSession & BrowserFormScripting;

export type DynadotDependencies = RouteDeps & {
	/** The browser on the form page with the challenge passed; tests inject a fake. */
	openForm?: (signal: AbortSignal | undefined) => Promise<DynadotSession>;
	getArtifact?: EvidenceDependencies["getArtifact"];
};

/** What the preflight leaves for the one request after the marker. */
export type DynadotPreflightState = {
	session: DynadotSession;
	token: string;
	/** The screenshot, sent as the form's first upload. */
	files: BrowserFormFile[];
};

export const dynadotDraft = createDraft({
	definition: PROVIDER,
	reasonPrefix: "dynadot",
	targetTypes: ["domain"],
	targetReason: "dynadot_requires_a_domain_target",
	read: storedDynadotSubmissionPayload,
	input: (data, stored?: DynadotSubmissionPayload) => ({ ...reportInputOf(data), evidence: evidenceReferenceOf(DYNADOT_EVIDENCE_CONTRACT, data.evidenceArtifacts, stored) }),
	build: buildDynadotSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

/** The inputs the phishing form must render for this submission to mean what the draft says. */
const REQUIRED_INPUTS = [PROVIDER.fields.name, PROVIDER.fields.email, PROVIDER.fields.emailConfirmation, PROVIDER.fields.phone, PROVIDER.fields.domain, PROVIDER.fields.officialWebsite, PROVIDER.fields.proxyLocations, PROVIDER.fields.domainPath, PROVIDER.fields.comments];

/**
 * Open Dynadot's custom Vue dropdown (`dyna-selectV2`), click the matching
 * abuse-type option, and wait for the form to render. Runs inside the page:
 * no closures, one serializable argument.
 */
async function chooseAbuseTypeProbe(argument: {
	triggerSelector: string;
	optionSelector: string;
	label: string;
	formSelector: string;
	timeoutMs: number;
}): Promise<boolean> {
	const trigger = document.querySelector(argument.triggerSelector) as HTMLElement | null;
	if (!trigger) return false;
	trigger.click();
	const deadline = Date.now() + argument.timeoutMs;
	let option: HTMLElement | undefined;
	while (Date.now() < deadline) {
		option = (Array.from(document.querySelectorAll(argument.optionSelector)) as HTMLElement[])
			.find((element) => element.textContent?.trim() === argument.label);
		if (option) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	if (!option) return false;
	option.click();
	const formDeadline = Date.now() + argument.timeoutMs;
	while (Date.now() < formDeadline) {
		if (document.querySelector(argument.formSelector) !== null) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return false;
}

/** The form in a Fabric Chrome on the residential exit: Cloudflare's challenge on it refuses the server IP. */
export function dynadotFormOpener(dependencies: BrowserFormDependencies = {}) {
	return formOpener(PROVIDER, "dynadot-report", { url: PROVIDER.formUrl, formSelector: PROVIDER.abuseTypeSelector, egress: CHALLENGE_EGRESS }, dependencies);
}

/**
 * Before the marker: open the form past Cloudflare's challenge, choose the
 * phishing type, wait for the Turnstile token and check the rendered inputs.
 * None of it files a report, so every failure is a safe retry (the browser is
 * closed first).
 */
export async function prepareDynadotExternalSubmission(context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof dynadotDraft>, dependencies: DynadotDependencies = {}): Promise<ProviderSubmissionPreflight> {
	const files = payload.evidence
		? [(await evidenceFileOf(DYNADOT_EVIDENCE_CONTRACT, "Dynadot", payload.evidence, data, dependencies)).file]
		: [];
	return withPreflight(() => (dependencies.openForm ?? dynadotFormOpener())(context.signal), async (session): Promise<DynadotPreflightState> => {
		const selected = await session.evaluate(chooseAbuseTypeProbe, {
			triggerSelector: PROVIDER.abuseTypeSelector,
			optionSelector: PROVIDER.abuseTypeOptionSelector,
			label: PROVIDER.abuseTypeLabel,
			formSelector: PROVIDER.formSelector,
			timeoutMs: 5_000,
		});
		if (!selected) throw new Error(`Dynadot's abuse form no longer offers the phishing type ${PROVIDER.abuseTypeLabel}.`);
		const token = await session.waitForCaptchaToken("turnstile", { widgetSelector: PROVIDER.turnstileWidgetSelector });
		const rendered = await session.readFormFields(`^(${REQUIRED_INPUTS.join("|")})$`, PROVIDER.formSelector);
		const missing = REQUIRED_INPUTS.filter((name) => !rendered.some(([field]) => field === name));
		if (missing.length > 0) throw new Error(`Dynadot's phishing form no longer renders ${missing.join(", ")}.`);
		return { session, token, files };
	});
}

/** The request's parts, in the order the page's own form handler builds them. */
export function submissionFields(payload: DynadotSubmissionPayload, state: Pick<DynadotPreflightState, "token" | "files">): BrowserFormField[] {
	const { fields } = PROVIDER;
	return [
		[fields.name, PROVIDER.reporter.name],
		[fields.email, PROVIDER.reporter.email],
		[fields.emailConfirmation, PROVIDER.reporter.email],
		[fields.phone, ""],
		[fields.domain, payload.target.domain],
		[fields.officialWebsite, payload.report.officialWebsite],
		[fields.proxyLocations, PROVIDER.notApplicable],
		[fields.domainPath, payload.report.domainPath],
		[fields.comments, payload.report.comments],
		...state.files.map((file, index): BrowserFormField => [`${fields.uploadPrefix}${index}${fields.uploadSuffix}`, file]),
		[fields.turnstile, state.token],
		[fields.submit, PROVIDER.submitValue],
		[fields.abuseType, PROVIDER.abuseType],
	];
}

/** Default wait when Dynadot asks to retry later without naming a duration. */
const DEFAULT_RETRY_LATER_MS = 5 * 60_000;

/**
 * Dynadot returns temporary rate-limit messages as `validation_errors`, e.g.
 * `"Please try again 5 minutes later"` (production 2026-12-14). Nothing was
 * filed, so parse the requested backoff and wait it out.
 */
function temporaryRateLimitRetryAfterMs(message: string): number | undefined {
	if (!/\btry again\b.*\blater\b|\btoo many (?:requests|attempts|reports)\b|\brate limit/i.test(message)) {
		return undefined;
	}
	const duration = /\b(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i.exec(message);
	if (!duration) return DEFAULT_RETRY_LATER_MS;
	const amount = Number(duration[1]);
	if (!Number.isFinite(amount) || amount <= 0) return DEFAULT_RETRY_LATER_MS;
	const unit = duration[2]!.toLowerCase();
	if (unit.startsWith("h")) return amount * 60 * 60_000;
	if (unit.startsWith("s")) return amount * 1_000;
	return amount * 60_000;
}

function validationErrors(answer: BrowserFormResponse): string[] | undefined {
	const errors = asRecord(asRecord(answer.json)?.data)?.validation_errors;
	if (!Array.isArray(errors)) return undefined;
	return errors.map((error) => snippet(typeof error === "string" ? error : JSON.stringify(error) ?? ""));
}

/**
 * The one irreversible request: the form's own multipart POST with the pinned
 * draft and the preflight's Turnstile token. The page reports a failure as a
 * non-empty `data.validation_errors` (nothing filed); a failed Turnstile check
 * is a bot verdict on our session, which a person decides. Success is HTTP 200
 * with a `data` object and no validation errors (its exact shape was never
 * captured); a Cloudflare block never reached Dynadot; anything else leaves it open whether Dynadot kept the report.
 */
export async function submitDynadotSubmission(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight): Promise<ProviderSubmissionSuccess> {
	const payload = storedDynadotSubmissionPayload(context.payload);
	if (!payload) throw new Error("The persisted Dynadot submission payload is malformed.");
	const state = preparedState<DynadotPreflightState>(
		preflight,
		(prepared) => !!prepared.session && typeof prepared.token === "string" && !!prepared.token && Array.isArray(prepared.files),
		"Dynadot submission requires its prepared browser session and Turnstile token.",
	);
	const answer = await state.session.postForm(PROVIDER.submitUrl, submissionFields(payload, state), PROVIDER.timeoutMs, PROVIDER.headers);
	const blocked = blockedAtEdge("Dynadot", answer);
	if (blocked) throw blocked;
	const errors = validationErrors(answer);
	if (errors && errors.length > 0) {
		const listed = errors.join("; ");
		if (/captcha|turnstile/i.test(listed)) throw new ProviderSubmissionNeedsHumanError(`Dynadot's Turnstile check failed for the report: ${listed}`);
		const retryAfterMs = temporaryRateLimitRetryAfterMs(listed);
		if (retryAfterMs !== undefined) {
			throw new ProviderSubmissionRetryLaterError(`Dynadot asked to retry later; nothing was filed: ${listed}`, retryAfterMs);
		}
		throw new ProviderSubmissionRejectedError(`Dynadot refused the report: ${listed}`);
	}
	const data = asRecord(asRecord(answer.json)?.data);
	if (answer.status !== 200 || !data || (data.validation_errors !== undefined && !errors)) {
		throw new Error(`Dynadot answered the report with HTTP ${answer.status} and no recognizable result: ${snippet(answer.text)}`);
	}
	const caseId = providerResponseId(Object.fromEntries(Object.entries(data).filter(([key]) => key !== "validation_errors" && key !== "highlight_fields")));
	return {
		confirmationId: caseId ?? payload.report.trackingId,
		confirmationText: `Dynadot accepted the report (reference ${payload.report.trackingId})`,
		finalUrl: PROVIDER.formUrl,
		submittedTargets: [payload.target.host],
	};
}
