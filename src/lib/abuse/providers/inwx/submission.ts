import { snippet } from "../../../util/text";
import { asRecord } from "../../../util/values";
import { blockedAtEdge, type BrowserFormField, type BrowserFormFile, type BrowserFormRequestSession, type BrowserFormScripting, type BrowserFormSession } from "../kit/browser_form";
import { createDraft, reportInputOf, type RouteDeps, type VerifiedOf } from "../kit/draft";
import { evidenceFileOf, evidenceReferenceOf, type EvidenceDependencies } from "../kit/evidence";
import { formOpener, preparedState, withPreflight } from "../kit/session";
import {
	ProviderSubmissionNotSentError,
	ProviderSubmissionRejectedError,
	ProviderSubmissionRetryLaterError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { INWX_PROVIDER as PROVIDER } from "./definition";
import { buildInwxSubmissionPayload, INWX_EVIDENCE_CONTRACT, storedInwxSubmissionPayload, type InwxSubmissionPayload } from "./payload";

export type InwxBrowserSession = Pick<BrowserFormSession, "waitForCaptchaToken" | "postForm" | "close">
	& Pick<BrowserFormRequestSession, "request">
	& Pick<BrowserFormScripting, "evaluate">;

export type InwxDependencies = RouteDeps & {
	/** The Fabric browser on INWX's abuse form; tests inject a fake. */
	openForm?: (signal: AbortSignal | undefined) => Promise<InwxBrowserSession>;
	getArtifact?: EvidenceDependencies["getArtifact"];
};

/** What preflight hands to the irreversible submit call after the durable marker. */
export type InwxPreflightState = {
	session: InwxBrowserSession;
	token: string;
	file: BrowserFormFile;
};

/** Server error codes INWX's `/api/v1/abuse` returns when it explicitly refuses a submission without filing. */
const REFUSAL_CODES = new Set([
	"FORM_INVALID",
	"REQUEST_TOO_LARGE",
	"REQUEST_TOO_LONG",
	"REQUIRED_FIELD",
	"EMAIL_INVALID",
	"PRIVACY_REQUIRED",
	"DOMAIN_INVALID",
	"DOMAIN_NOT_REGISTERED",
	"HOSTING_EXTERNAL",
	"HOSTING_EXPIRED",
	"HOSTING_CLIENT_HOLD",
	"SERVICES_REQUIRED",
	"URLS_REQUIRED",
	"TOO_SHORT",
	"EVIDENCE_REQUIRED",
	"FILE_FORMAT_NOT_ALLOWED",
	"FILE_SIZE_EXCEEDED",
	"FILE_COUNT_EXCEEDED",
]);

const RATE_LIMIT_CODES = new Set(["RATE_LIMIT_EMAIL", "RATE_LIMIT_CATEGORY"]);

type CaptchaMountConfig = {
	containerId: string;
	inputId: string;
	inputName: string;
	iframeId: string;
	widgetUrl: string;
	origin: string;
};

/**
 * Runs inside INWX's form page: mounts `@mcaptcha/react-glue`'s exact markup
 * (`div` 340x78 containing hidden `input#mcaptcha__token[name=mcaptcha__token]`
 * and `iframe#mcaptcha-widget__iframe`) and listens for the widget's `message`
 * event from `captcha.inwx.com` (`event.data.token`) to populate the input.
 * No closures: serialized into the page by `session.evaluate`.
 */
export function mountInwxCaptchaWidget(config: CaptchaMountConfig): void {
	const existing = document.getElementById(config.containerId);
	existing?.remove();

	const container = document.createElement("div");
	container.id = config.containerId;
	container.style.width = "340px";
	container.style.height = "78px";

	const input = document.createElement("input");
	input.id = config.inputId;
	input.name = config.inputName;
	input.type = "hidden";
	input.hidden = true;
	input.value = "";

	const iframe = document.createElement("iframe");
	iframe.id = config.iframeId;
	iframe.src = config.widgetUrl;
	iframe.setAttribute("sandbox", "allow-same-origin allow-scripts allow-popups");
	iframe.width = "340";
	iframe.height = "78";
	iframe.style.width = "340px";
	iframe.style.height = "78px";
	iframe.style.border = "0";

	container.appendChild(input);
	container.appendChild(iframe);
	(document.body ?? document.documentElement).appendChild(container);

	const scoped = window as unknown as { __inwxMcaptchaListener?: (event: MessageEvent) => void };
	if (scoped.__inwxMcaptchaListener) window.removeEventListener("message", scoped.__inwxMcaptchaListener);
	const listener = (event: MessageEvent) => {
		if (event.origin !== config.origin) return;
		const data = event.data as { token?: unknown } | null | undefined;
		if (typeof data?.token !== "string" || !data.token) return;
		const field = document.getElementById(config.inputId) as HTMLInputElement | null;
		if (!field) return;
		field.value = data.token;
		field.setAttribute("value", data.token);
	};
	scoped.__inwxMcaptchaListener = listener;
	window.addEventListener("message", listener);
}

function parseRetryAfterMs(headers: Record<string, string> | undefined): number | undefined {
	const raw = headers?.["retry-after"]?.trim();
	if (!raw) return undefined;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1_000);
	const timestamp = Date.parse(raw);
	if (Number.isFinite(timestamp) && timestamp > Date.now()) return timestamp - Date.now();
	return undefined;
}

export const inwxDraft = createDraft({
	definition: PROVIDER,
	reasonPrefix: "inwx",
	targetTypes: ["domain"],
	targetReason: "inwx_requires_a_domain_target",
	read: storedInwxSubmissionPayload,
	input: (data, stored?: InwxSubmissionPayload) => ({
		...reportInputOf(data),
		evidence: evidenceReferenceOf(INWX_EVIDENCE_CONTRACT, data.evidenceArtifacts, stored),
	}),
	admit: (_data, input) => {
		if (!input.evidence) return "inwx_requires_a_screenshot";
		return undefined;
	},
	build: buildInwxSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

/**
 * Before the durable marker: open INWX's form page in a Fabric browser
 * (reporting egress), verify via `/api/v1/domain/check` that INWX holds the
 * domain (`status === "internal"`), mount the mCaptcha widget, and wait for
 * Fabric's `mcaptcha` adapter to populate `#mcaptcha__token`. Every failure
 * closes the browser first and files nothing.
 */
export async function prepareInwxExternalSubmission(
	context: ProviderSubmissionContext,
	{ payload, data }: VerifiedOf<typeof inwxDraft>,
	dependencies: InwxDependencies = {},
): Promise<ProviderSubmissionPreflight> {
	const { file } = await evidenceFileOf(INWX_EVIDENCE_CONTRACT, "INWX", payload.evidence, data, dependencies);
	return withPreflight(
		() => (dependencies.openForm ?? formOpener(PROVIDER, "inwx-report", { url: PROVIDER.formUrl, formSelector: PROVIDER.formSelector }))(context.signal),
		async (session): Promise<InwxPreflightState> => {
			const check = await session.request({
				method: "POST",
				url: PROVIDER.domainCheckUrl,
				json: { domains: payload.target.domain, nocheck: false },
				timeoutMs: PROVIDER.timeoutMs,
			});
			if (check.status < 200 || check.status >= 300) {
				throw new Error(`INWX domain check failed with HTTP ${check.status}: ${snippet(check.text)}`);
			}
			const checkJson = asRecord(check.json);
			const domains = Array.isArray(checkJson?.domains) ? checkJson.domains : [];
			const first = asRecord(domains[0]);
			const domainStatus = typeof first?.status === "string" ? first.status.trim() : "";
			if (!domainStatus) {
				throw new Error(`INWX domain check returned no status for ${payload.target.domain}: ${snippet(check.text)}`);
			}
			if (domainStatus !== "internal") {
				throw new ProviderSubmissionRejectedError(`INWX does not hold ${payload.target.domain} (domain check status "${domainStatus}").`);
			}

			await session.evaluate(mountInwxCaptchaWidget, {
				containerId: PROVIDER.captcha.containerId,
				inputId: PROVIDER.captcha.inputId,
				inputName: PROVIDER.captcha.inputName,
				iframeId: PROVIDER.captcha.iframeId,
				widgetUrl: PROVIDER.captcha.widgetUrl,
				origin: PROVIDER.captcha.origin,
			});
			const token = await session.waitForCaptchaToken("mcaptcha", { widgetSelector: PROVIDER.captcha.widgetSelector });
			return { session, token, file };
		},
	);
}

/** The multipart parts, in the order INWX's form handler appends them. */
export function inwxSubmissionFields(
	payload: InwxSubmissionPayload,
	state: Pick<InwxPreflightState, "token" | "file">,
): BrowserFormField[] {
	return [
		["domain", payload.target.domain],
		["services", JSON.stringify(PROVIDER.services)],
		["urls", payload.report.urls.join("\n")],
		["description", payload.report.description],
		["emailHeader", ""],
		["whoisInfo", ""],
		["name", PROVIDER.reporter.name],
		["email", PROVIDER.reporter.email],
		["organization", PROVIDER.reporter.name],
		["categorySlug", payload.report.categorySlug],
		["privacy", "true"],
		["captchaToken", state.token],
		["locale", PROVIDER.locale],
		["files", state.file],
	];
}

function formatErrorDetail(json: Record<string, unknown> | undefined, fallbackText: string): string {
	const code = typeof json?.code === "string" ? json.code.trim() : "";
	const field = typeof json?.field === "string" ? json.field.trim() : "";
	const min = typeof json?.min === "number" ? json.min : undefined;
	if (!code) return snippet(fallbackText) || "no error detail";
	const parts = [code];
	if (field) parts.push(`field ${field}`);
	if (min !== undefined) parts.push(`min ${min}`);
	return parts.join(", ");
}

/**
 * The one irreversible call: multipart POST to `/api/v1/abuse` from inside the
 * prepared browser page. HTTP 2xx with `{ ticketNumber }` confirms filing;
 * rate-limit codes wait and retry, captcha refusals retry with a fresh token,
 * and named form refusal codes settle as rejected.
 */
export async function submitInwxSubmission(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
): Promise<ProviderSubmissionSuccess> {
	const payload = storedInwxSubmissionPayload(context.payload);
	if (!payload) throw new Error("The persisted INWX submission payload is malformed.");
	const state = preparedState<InwxPreflightState>(
		preflight,
		(prepared) => !!prepared.session && typeof prepared.token === "string" && !!prepared.token && !!prepared.file,
		"INWX submission requires its prepared browser session, mCaptcha token, and evidence file.",
	);

	const answer = await state.session.postForm(PROVIDER.submitUrl, inwxSubmissionFields(payload, state), PROVIDER.timeoutMs);
	const blocked = blockedAtEdge("INWX", answer);
	if (blocked) throw blocked;
	const json = asRecord(answer.json);

	if (answer.status < 200 || answer.status >= 300) {
		const code = typeof json?.code === "string" ? json.code.trim() : "";
		const detail = formatErrorDetail(json, answer.text);
		if (RATE_LIMIT_CODES.has(code) || answer.status === 429) {
			throw new ProviderSubmissionRetryLaterError(
				`INWX rate-limited the abuse report (HTTP ${answer.status}: ${detail}).`,
				parseRetryAfterMs(answer.headers) ?? PROVIDER.rateLimitRetryAfterMs,
			);
		}
		if (code && /captcha/i.test(code)) {
			throw new ProviderSubmissionNotSentError(`INWX refused the mCaptcha token, so nothing was filed (${detail}).`);
		}
		if (REFUSAL_CODES.has(code)) {
			throw new ProviderSubmissionRejectedError(`INWX rejected the abuse report (${detail}).`);
		}
		throw new Error(`INWX answered the abuse report with HTTP ${answer.status} and no recognizable result: ${snippet(answer.text)}`);
	}

	const rawTicket = json?.ticketNumber;
	const ticketNumber = typeof rawTicket === "string" || typeof rawTicket === "number" ? String(rawTicket).trim() : "";
	if (!ticketNumber) {
		throw new Error(`INWX answered HTTP ${answer.status} without a ticketNumber: ${snippet(answer.text)}`);
	}

	return {
		confirmationId: ticketNumber,
		confirmationText: `INWX accepted the abuse report (ticket IX#${ticketNumber}, reference ${payload.report.trackingId}).`,
		finalUrl: PROVIDER.formUrl,
		submittedTargets: [payload.target.host],
	};
}
