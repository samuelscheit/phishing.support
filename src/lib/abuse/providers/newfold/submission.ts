import { CHALLENGE_EGRESS } from "../../../browser/fabric";
import { BrowserFormError, isCloudflareChallengeResponse, type BrowserFormDependencies, type BrowserFormField, type BrowserFormFile, type BrowserFormNavigationSession, type BrowserFormResponse, type BrowserFormScripting, type BrowserFormSession } from "../kit/browser_form";
import { createDraft, type VerifiedOf, reportInputOf, type RouteDeps } from "../kit/draft";
import { evidenceReferenceOf, evidenceFileOf, type EvidenceDependencies } from "../kit/evidence";
import { formOpener, preparedState, withPreflight } from "../kit/session";
import { snippet } from "../../../util/text";
import {
	ProviderSubmissionNotSentError,
	ProviderSubmissionRejectedError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { NEWFOLD_PROVIDER as PROVIDER } from "./definition";
import {
	buildNewfoldSubmissionPayload,
	newfoldBrandForRoute,
	NEWFOLD_EVIDENCE_CONTRACT,
	storedNewfoldSubmissionPayload,
	type NewfoldSubmissionPayload,
} from "./payload";

type FormSession = BrowserFormSession & BrowserFormScripting & BrowserFormNavigationSession;

export type NewfoldDependencies = RouteDeps & {
	/** The browser on the form with Cloudflare's check passed; tests inject a fake. */
	openForm?: (signal: AbortSignal | undefined) => Promise<FormSession>;
	getArtifact?: EvidenceDependencies["getArtifact"];
};

/** What the preflight leaves for the one request after the marker. */
export type NewfoldPreflightState = {
	session: FormSession;
	/** The reCAPTCHA v2 token the browser's solver passed, read from the page's `g-recaptcha-response` field. */
	token: string;
	file: BrowserFormFile | undefined;
};

export const newfoldDraft = createDraft({
	definition: PROVIDER,
	reasonPrefix: "newfold",
	targetTypes: ["domain"],
	targetReason: "newfold_requires_a_domain_target",
	read: storedNewfoldSubmissionPayload,
	input: (data, stored?: NewfoldSubmissionPayload) => ({ ...reportInputOf(data), brand: newfoldBrandForRoute(data.route), evidence: evidenceReferenceOf(NEWFOLD_EVIDENCE_CONTRACT, data.evidenceArtifacts, stored) }),
	build: buildNewfoldSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

/**
 * Runs in the page: remove OneTrust's cookie banner container and hide it for
 * good (it can re-mount late) without clicking its accept button (which fires a
 * background OneTrust consent-receipt XHR). Returns whether the container was
 * present when removed.
 */
export function dismissCookieBanner(banner: { accept: string; container: string }): boolean {
	const container = document.querySelector(banner.container);
	container?.remove();
	const style = document.createElement("style");
	style.textContent = `${banner.container} { display: none !important; }`;
	(document.head ?? document.documentElement)?.append(style);
	return container !== null;
}

/**
 * Newfold's form in a Fabric Chrome on the residential egress. From the server
 * IP (`reporting`), Cloudflare intermittently answers `POST /bin/newfold/lead`
 * with a `403 Just a moment...` managed challenge (3 of 6 production runs,
 * including issue #45) and reCAPTCHA v2 always serves image grids.
 */
export function newfoldFormOpener(dependencies: BrowserFormDependencies = {}) {
	return formOpener(PROVIDER, "newfold-report", { url: PROVIDER.formUrl, formSelector: PROVIDER.formSelector, egress: CHALLENGE_EGRESS }, dependencies);
}

/**
 * Before the marker: open the form past Cloudflare's check, check the page
 * still renders the pinned hidden fields, and wait for the browser's solver
 * to pass the reCAPTCHA and read its token. None of it files a report, so
 * every failure is a safe retry (the browser is closed first).
 */
export async function prepareNewfoldExternalSubmission(context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof newfoldDraft>, dependencies: NewfoldDependencies = {}): Promise<ProviderSubmissionPreflight> {
	const file = payload.evidence
		? (await evidenceFileOf(NEWFOLD_EVIDENCE_CONTRACT, "Newfold", payload.evidence, data, dependencies)).file
		: undefined;
	return withPreflight(() => (dependencies.openForm ?? newfoldFormOpener())(context.signal), async (session): Promise<NewfoldPreflightState> => {
		const rendered = await session.readFormFields(PROVIDER.hiddenFieldPattern);
		for (const [name, value] of PROVIDER.hiddenFields) {
			if (rendered.find(([field]) => field === name)?.[1] !== value) throw new Error(`Newfold's form no longer renders ${name}=${value}.`);
		}
		await session.evaluate(dismissCookieBanner, PROVIDER.cookieBanner);
		// Last, and read the moment the solver says solved: the token lives about two minutes, and the request follows the marker at once.
		const token = await session.waitForCaptchaToken(PROVIDER.captcha.kind);
		return { session, token, file };
	});
}

/** The servlet's multipart parts in the order the form's native submit sends them (docs/providers/newfold.md); the attachment is left out when there is none. */
export function leadFields(payload: NewfoldSubmissionPayload, state: Pick<NewfoldPreflightState, "token" | "file">): BrowserFormField[] {
	const { fields } = PROVIDER;
	return [
		[fields.firstName, PROVIDER.reporter.firstName],
		[fields.lastName, PROVIDER.reporter.lastName],
		[fields.email, PROVIDER.reporter.email],
		[fields.url, payload.report.url],
		[fields.inquiryType, PROVIDER.inquiryType],
		[fields.brand, payload.report.brand],
		[fields.comments, payload.report.comments],
		...(state.file ? [[fields.attachment, state.file] as BrowserFormField] : []),
		[fields.agreement, PROVIDER.agreement],
		[fields.recaptcha, state.token],
		...PROVIDER.hiddenFields.map(([name, value]): BrowserFormField => [name, value]),
	];
}

/** Whether the in-page fetch ended on the thank-you page the servlet redirects to after creating the case. */
function endedOnThankYou(finalUrl: string | undefined): boolean {
	if (!finalUrl) return false;
	const thankYou = new URL(PROVIDER.hiddenFields.find(([name]) => name === "thankyou")![1]);
	try {
		const url = new URL(finalUrl);
		return url.origin === thankYou.origin && url.pathname.replace(/\/$/, "") === PROVIDER.thankYouPath;
	} catch {
		return false;
	}
}

/**
 * The one irreversible request: the multipart POST as a native browser `<form>`
 * navigation inside the Fabric browser (`submitForm`). If Cloudflare answers
 * the POST with a 403 managed challenge, the Fabric browser renders and
 * proceeds through it (`cf_clearance`) and re-submits once. The servlet answers
 * 302 to the form's `thankyou` page, which names no case; success is decided on
 * the final URL. Only a Cloudflare 403 challenge (or challenge timeout) and a
 * 413 prove nothing reached the servlet.
 */
export async function submitNewfoldSubmission(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight): Promise<ProviderSubmissionSuccess> {
	const payload = storedNewfoldSubmissionPayload(context.payload);
	if (!payload) throw new Error("The persisted Newfold submission payload is malformed.");
	const state = preparedState<NewfoldPreflightState>(
		preflight,
		(prepared) => !!prepared.session && typeof prepared.token === "string" && !!prepared.token,
		"Newfold submission requires its prepared browser session and reCAPTCHA token.",
	);
	let answer: BrowserFormResponse;
	try {
		answer = await state.session.submitForm(PROVIDER.leadUrl, leadFields(payload, state), PROVIDER.timeoutMs);
	} catch (error) {
		if (error instanceof BrowserFormError && error.stage === "challenge") {
			throw new ProviderSubmissionNotSentError(`Newfold's Cloudflare challenge was not passed before the report reached the form: ${error.message}`);
		}
		throw error;
	}
	if (answer.status >= 200 && answer.status < 300 && endedOnThankYou(answer.url)) {
		return {
			confirmationId: payload.report.trackingId,
			confirmationText: `Newfold accepted the report (redirected to ${answer.url}); it names no case ID, our reference is ${payload.report.trackingId}.`,
			finalUrl: answer.url!,
			submittedTargets: [payload.target.host],
		};
	}
	if (isCloudflareChallengeResponse(answer)) {
		throw new ProviderSubmissionNotSentError("Newfold's Cloudflare protection blocked the report before it reached the form (HTTP 403 challenge); nothing was filed.");
	}
	if (answer.status === 413) throw new ProviderSubmissionRejectedError("Newfold refused the report as too large (HTTP 413).");
	throw new Error(`Newfold answered the report with HTTP ${answer.status} at ${answer.url ?? "an unknown URL"}: ${snippet(answer.text)}`);
}
